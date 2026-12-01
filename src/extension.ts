import * as vscode from 'vscode';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

class ShellRunContentProvider implements vscode.TextDocumentContentProvider {
    private _onDidChange = new vscode.EventEmitter<vscode.Uri>();
    readonly onDidChange = this._onDidChange.event;
    private _content = '';

    update(uri: vscode.Uri, content: string) {
        this._content = content;
        this._onDidChange.fire(uri);
    }

    provideTextDocumentContent(_uri: vscode.Uri): string {
        return this._content;
    }
}

const shellRunProvider = new ShellRunContentProvider();
const SHELL_RUN_TAB_URI = vscode.Uri.parse('shell-run:shell-run');
let outputChannel: vscode.OutputChannel | undefined;

/**
 * An output sink for one script run. `outputChannel` and `tab` modes update
 * live as chunks arrive; `newTab` and `notification` are one-shot and render
 * the full buffer in `end()`.
 */
interface OutputSink {
    write(chunk: string): void;
    end(): Promise<void>;
}

function getOutputChannel(): vscode.OutputChannel {
    if (!outputChannel) {
        outputChannel = vscode.window.createOutputChannel('Shell Run');
    }
    return outputChannel;
}

async function createOutputSink(outputType: string | undefined, header: string): Promise<OutputSink> {
    if (outputType === 'outputChannel') {
        const channel = getOutputChannel();
        channel.clear();
        channel.show(true);
        channel.append(header);
        return {
            write: (chunk) => channel.append(chunk),
            end: async () => { /* nothing to flush */ },
        };
    }

    if (outputType === 'tab') {
        let buffer = header;
        shellRunProvider.update(SHELL_RUN_TAB_URI, buffer);
        const document = await vscode.workspace.openTextDocument(SHELL_RUN_TAB_URI);
        await vscode.window.showTextDocument(document, { preview: false });
        return {
            write: (chunk) => {
                buffer += chunk;
                shellRunProvider.update(SHELL_RUN_TAB_URI, buffer);
            },
            end: async () => { /* document tracks the buffer live */ },
        };
    }

    // newTab and notification can't stream — buffer and render once at the end.
    let buffer = header;
    return {
        write: (chunk) => { buffer += chunk; },
        end: async () => {
            if (outputType === 'notification') {
                const MAX = 500;
                const text = buffer.length > MAX ? buffer.slice(0, MAX) + '…' : buffer;
                vscode.window.showInformationMessage(text);
            } else {
                const document = await vscode.workspace.openTextDocument({ content: buffer, language: 'plaintext' });
                await vscode.window.showTextDocument(document);
            }
        },
    };
}

const OUTPUT_TYPE_INFO: Record<string, string> = {
    tab: 'Reuse a single output tab, streaming output live',
    newTab: 'Open a new tab for each run (shown when the script exits)',
    outputChannel: 'Append to the Shell Run Output panel, streaming output live',
    notification: 'Show output as a VS Code notification (truncated)',
    terminal: 'Run in the integrated terminal (process stays alive)',
};
const OUTPUT_TYPES = Object.keys(OUTPUT_TYPE_INFO);

const INTERPRETER_SUGGESTIONS = ['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh'];

/** Directives are only read from (and autocompleted in) this many leading lines. */
const DIRECTIVE_LINES = 3;

const DIRECTIVE_KEY_INFO: Record<string, string> = {
    output: 'Where to display this script\'s output',
    interpreter: 'Interpreter to run this .sh script with',
    cwd: 'Working directory (relative to the script\'s folder, or absolute)',
    args: 'Default arguments always passed to the script',
};

/**
 * Per-script overrides read from `shell-run:<key>:<value>` directives placed
 * anywhere in the first 3 lines of the file. `output` is validated against the
 * known set; the rest are free-form (the value is the rest of the line, trimmed).
 */
interface Directives {
    output?: string;
    interpreter?: string;
    cwd?: string;
    args?: string;
    shebang?: string;
}

function parseDirectives(filePath: string): Directives {
    const result: Directives = {};
    try {
        const allLines = fs.readFileSync(filePath, 'utf8').split('\n');
        if (allLines[0]?.startsWith('#!')) {
            result.shebang = allLines[0].slice(2).trim();
        }
        for (const line of allLines.slice(0, DIRECTIVE_LINES)) {
            // `key` is a word; `value` is the rest of the line (so args/cwd may contain spaces).
            const match = line.match(/shell-run:(\w+):(.+)$/);
            if (!match) {
                continue;
            }
            const [, key, rawValue] = match;
            const value = rawValue.trim();
            if (key === 'output') {
                if (OUTPUT_TYPES.includes(value)) {
                    result.output = value;
                }
            } else if (key === 'interpreter' || key === 'cwd' || key === 'args') {
                result[key] = value;
            }
        }
    } catch {
        // unreadable — leave directives empty
    }
    return result;
}

function resolveShInterpreter(directives: Directives): string {
    if (directives.interpreter) {
        return directives.interpreter;
    }
    const setting = vscode.workspace.getConfiguration('shell-run').get<string>('interpreter', 'auto');
    if (setting !== 'auto') {
        return setting;
    }
    if (directives.shebang) {
        // #!/usr/bin/env bash  →  bash
        // #!/bin/bash          →  bash
        const parts = directives.shebang.split(/\s+/);
        const bin = parts[0].endsWith('env') && parts[1] ? parts[1] : path.basename(parts[0]);
        if (bin) {
            return bin;
        }
    }
    return 'sh';
}

function resolveOutputType(directives: Directives): string {
    return directives.output
        ?? vscode.workspace.getConfiguration('shell-run').get<string>('outputType', 'notification');
}

function quote(s: string): string {
    return /^[\w.-]+$/.test(s) ? s : `"${s}"`;
}

function buildCommand(filePath: string, directives: Directives, args?: string, useBasename = false): string {
    const target = useBasename ? path.basename(filePath) : filePath;
    const ext = path.extname(filePath).toLowerCase();
    // args are passed through verbatim so the shell parses them (quotes,
    // flags, etc.) the way the user typed them / wrote them in the directive.
    const argsStr = args ? ` ${args}` : '';
    if (ext === '.bat' || ext === '.cmd') {
        return `cmd /c ${quote(target)}${argsStr}`;
    }
    if (ext === '.ps1') {
        return `powershell -ExecutionPolicy Bypass -File ${quote(target)}${argsStr}`;
    }
    return `${resolveShInterpreter(directives)} ${quote(target)}${argsStr}`;
}

function runScript(uri: vscode.Uri | undefined, args?: string) {
    const filePath = uri?.fsPath ?? vscode.window.activeTextEditor?.document.uri.fsPath;
    if (!filePath) {
        vscode.window.showErrorMessage('Shell Run: no file selected.');
        return;
    }

    const directives = parseDirectives(filePath);

    // A `cwd` directive is resolved relative to the script's own folder, so
    // `..` or `build` behave intuitively; an absolute path is used as-is.
    const scriptDir = path.dirname(filePath);
    const dir = directives.cwd ? path.resolve(scriptDir, directives.cwd) : scriptDir;

    if (directives.cwd && !fs.existsSync(dir)) {
        vscode.window.showErrorMessage(`Shell Run: cwd directory does not exist: ${dir}`);
        return;
    }

    // Directive args run after any user-supplied args (user args take precedence
    // by appearing first), so plain "Run" still picks up the script's defaults.
    const combinedArgs = [args, directives.args].filter(Boolean).join(' ') || undefined;
    const command = buildCommand(filePath, directives, combinedArgs);

    const outputType = resolveOutputType(directives);

    if (outputType === 'terminal') {
        const terminal = vscode.window.createTerminal({ name: path.basename(filePath), cwd: dir });
        terminal.show();
        terminal.sendText(buildCommand(filePath, directives, combinedArgs, true));
        return;
    }

    const showInfo = vscode.workspace.getConfiguration('shell-run').get<boolean>('showScriptInfo', false);
    const header = (showInfo && outputType !== 'notification') ? `# ${command}\n# cwd: ${dir}\n\n` : '';

    void streamRun(command, dir, outputType, header);
}

/**
 * Strips any line containing a `shell-run:<key>:` directive from a stream of
 * chunks, holding back the trailing partial line until the next chunk (or
 * flush) completes it.
 */
function makeDirectiveStripper() {
    let tail = '';
    const keep = (line: string) => !/shell-run:(output|interpreter|cwd|args):/.test(line);
    return {
        push(chunk: string): string {
            tail += chunk;
            const nl = tail.lastIndexOf('\n');
            if (nl === -1) {
                return '';
            }
            const complete = tail.slice(0, nl); // lines without the trailing newline
            tail = tail.slice(nl + 1);
            const kept = complete.split('\n').filter(keep);
            return kept.length ? kept.join('\n') + '\n' : '';
        },
        flush(): string {
            const rest = tail;
            tail = '';
            return keep(rest) ? rest : '';
        },
    };
}

async function streamRun(command: string, dir: string, outputType: string, header: string) {
    const sink = await createOutputSink(outputType, header);
    const stripper = makeDirectiveStripper();
    let wroteAnything = false;
    let finished = false;

    const child = spawn(command, { cwd: dir, shell: true });

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    child.stdout.on('data', (chunk: string) => {
        const out = stripper.push(chunk);
        if (out) {
            wroteAnything = true;
            sink.write(out);
        }
    });
    child.stderr.on('data', (chunk: string) => {
        wroteAnything = true;
        sink.write(chunk);
    });

    child.on('error', async (err) => {
        if (finished) {
            return;
        }
        finished = true;
        sink.write(`Error: ${err.message}\n`);
        await sink.end();
        if (outputType !== 'outputChannel') {
            vscode.window.showErrorMessage(`Shell Run failed (${err.message})`);
        }
    });

    child.on('close', async (code, signal) => {
        if (finished) {
            return;
        }
        finished = true;
        const rest = stripper.flush();
        if (rest) {
            wroteAnything = true;
            sink.write(rest);
        }
        if (!wroteAnything) {
            sink.write('(no output)');
        }
        await sink.end();

        if (code !== 0 && outputType !== 'outputChannel') {
            const reason = code !== null ? `exit ${code}` : signal ? `signal ${signal}` : 'unknown error';
            vscode.window.showErrorMessage(`Shell Run failed (${reason})`);
        }
    });
}

const SUPPORTED_LANGUAGES = ['shellscript', 'bat', 'powershell'];
const SUPPORTED_EXTENSIONS = ['.sh', '.bat', '.cmd', '.ps1'];

function isSupportedFile(document: vscode.TextDocument | undefined): boolean {
    if (!document || document.uri.scheme !== 'file') {
        return false;
    }
    return SUPPORTED_EXTENSIONS.includes(path.extname(document.fileName).toLowerCase());
}

class ShellRunCodeLensProvider implements vscode.CodeLensProvider {
    provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
        const topLine = new vscode.Range(0, 0, 0, 0);
        return [
            new vscode.CodeLens(topLine, {
                title: '▶ Run',
                command: 'shell-run.execute',
                arguments: [document.uri]
            }),
            new vscode.CodeLens(topLine, {
                title: '▶ Run with Args',
                command: 'shell-run.executeWithArgs',
                arguments: [document.uri]
            }),
        ];
    }
}

class ShellRunCompletionProvider implements vscode.CompletionItemProvider {
    async provideCompletionItems(
        document: vscode.TextDocument,
        position: vscode.Position,
    ): Promise<vscode.CompletionItem[] | undefined> {
        if (position.line >= DIRECTIVE_LINES || !isSupportedFile(document)) {
            return undefined;
        }
        const linePrefix = document.lineAt(position.line).text.slice(0, position.character);

        // `# shell-run:<key>:<partial-value>` — capture the key and the value typed so far.
        const valueMatch = linePrefix.match(/shell-run:(output|interpreter|cwd):(\S*)$/);
        if (valueMatch) {
            const [, key, typed] = valueMatch;
            if (key === 'output') {
                return Object.entries(OUTPUT_TYPE_INFO).map(([name, detail]) => {
                    const item = new vscode.CompletionItem(name, vscode.CompletionItemKind.EnumMember);
                    item.detail = detail;
                    return item;
                });
            }
            if (key === 'interpreter') {
                // The interpreter directive only affects .sh scripts.
                if (document.languageId !== 'shellscript') {
                    return undefined;
                }
                return INTERPRETER_SUGGESTIONS.map(name => {
                    const item = new vscode.CompletionItem(name, vscode.CompletionItemKind.Value);
                    item.detail = `Run with ${name}`;
                    return item;
                });
            }
            // cwd — offer sibling directories of the script, plus `..`.
            return this.directoryCompletions(document, typed);
        }

        // `# shell-run:` with the key not yet finished — suggest the directive keys.
        if (/shell-run:\w*$/.test(linePrefix)) {
            return Object.entries(DIRECTIVE_KEY_INFO).map(([name, detail]) => {
                const item = new vscode.CompletionItem(name, vscode.CompletionItemKind.Keyword);
                item.detail = detail;
                item.insertText = `${name}:`;
                // Re-trigger suggestions so the value list pops up after the `:`.
                item.command = { command: 'editor.action.triggerSuggest', title: 'Suggest values' };
                return item;
            });
        }

        return undefined;
    }

    private async directoryCompletions(document: vscode.TextDocument, typed: string): Promise<vscode.CompletionItem[]> {
        const scriptDir = path.dirname(document.uri.fsPath);
        // Complete within the directory the user has typed so far (e.g. `../` lists the parent).
        const slash = Math.max(typed.lastIndexOf('/'), typed.lastIndexOf('\\'));
        const base = slash === -1 ? '' : typed.slice(0, slash + 1);
        const searchDir = path.resolve(scriptDir, base || '.');
        const items: vscode.CompletionItem[] = [];
        try {
            const entries = await fs.promises.readdir(searchDir, { withFileTypes: true });
            for (const entry of entries) {
                if (entry.isDirectory()) {
                    const item = new vscode.CompletionItem(entry.name, vscode.CompletionItemKind.Folder);
                    item.insertText = entry.name + '/';
                    items.push(item);
                }
            }
        } catch {
            // unreadable directory — no suggestions
        }
        if (base === '') {
            const parent = new vscode.CompletionItem('..', vscode.CompletionItemKind.Folder);
            parent.insertText = '../';
            items.push(parent);
        }
        return items;
    }
}

export function activate(context: vscode.ExtensionContext) {
    const codeLensProvider = new ShellRunCodeLensProvider();
    const completionProvider = new ShellRunCompletionProvider();
    const disposables = [
        vscode.workspace.registerTextDocumentContentProvider('shell-run', shellRunProvider),
        ...SUPPORTED_LANGUAGES.map(lang =>
            vscode.languages.registerCodeLensProvider({ language: lang }, codeLensProvider)
        ),
        ...SUPPORTED_LANGUAGES.map(lang =>
            vscode.languages.registerCompletionItemProvider({ language: lang }, completionProvider, ':', '/', '\\')
        ),

        vscode.commands.registerCommand('shell-run.execute', (uri: vscode.Uri) => {
            runScript(uri);
        }),

        vscode.commands.registerCommand('shell-run.executeWithArgs', async (uri: vscode.Uri) => {
            const args = await vscode.window.showInputBox({
                prompt: 'Arguments to pass to the script',
                placeHolder: 'e.g. --env prod --dry-run'
            });
            if (args === undefined) {
                return; // user cancelled
            }
            runScript(uri, args);
        }),
    ];

    // Status bar "Run" button — visible only when a supported file is active.
    const statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    statusBarItem.text = '$(play) Run';
    statusBarItem.tooltip = 'Shell Run: execute this script';
    statusBarItem.command = 'shell-run.execute';

    const updateStatusBar = () => {
        if (isSupportedFile(vscode.window.activeTextEditor?.document)) {
            statusBarItem.show();
        } else {
            statusBarItem.hide();
        }
    };
    updateStatusBar();

    disposables.push(
        statusBarItem,
        vscode.window.onDidChangeActiveTextEditor(updateStatusBar),
    );

    context.subscriptions.push(...disposables);
}

export function deactivate() {}
