import * as vscode from 'vscode';
import * as path from 'path';
import * as cp from 'child_process';
import { Project, ProcessOptions, registerTesting } from './testing';

const framework = 'github.com/gblgo/gbl';
const cliPackage = `${framework}/cmd/gbl`;
const missingCLIError = `no required module provides package ${cliPackage}; to add it:\n\tgo get ${cliPackage}`;
const missingCLIErrors = [missingCLIError, missingCLIError.replace('\n', '\r\n')];
const frameworkDependencyHint = `WARN GBL framework dependency is missing or does not include the CLI.\nTo add it: go get ${framework}`;
const routeTypes = ['Get', 'Post', 'Put', 'Patch', 'Delete', 'Head', 'Options'];
const goCommentsAndLiterals = /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*(?:"|$)|'(?:\\[\s\S]|[^'\\])*(?:'|$)|`[^`]*(?:`|$)/g;
let output: vscode.OutputChannel;
let statusBar: vscode.StatusBarItem;
let disposed = false;
let detection = 0;
let projectGeneration = 0;
let suggestionTimer: ReturnType<typeof setTimeout> | undefined;
let pendingSuggestion: { document: vscode.TextDocument; version: number; offset: number; text: string } | undefined;
const initializations = new Map<string, Promise<void>>();
const discoveries = new Map<string, Promise<Project[]>>();
const checks = new Map<string, vscode.CancellationTokenSource>();
const checkTimers = new Map<string, ReturnType<typeof setTimeout>>();
const routeDiagnostics = new Map<string, Map<string, vscode.Diagnostic[]>>();
let diagnostics: vscode.DiagnosticCollection;

export function activate(context: vscode.ExtensionContext) {
    disposed = false;
    output = vscode.window.createOutputChannel('GBL', 'log');
    statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    diagnostics = vscode.languages.createDiagnosticCollection('gbl');
    context.subscriptions.push(output, statusBar, diagnostics);
    statusBar.show();
    registerAnnotationHighlighting(context);
    registerWarningHighlighting(context);

    for (const [command, action] of [
        ['gbl.install', undefined], ['gbl.run', 'run'], ['gbl.debug', 'debug'],
        ['gbl.test', 'test'], ['gbl.build', 'build'], ['gbl.checkRoutes', 'check']
    ] as const) {
        context.subscriptions.push(vscode.commands.registerCommand(command, async () => {
            try {
                if (!trusted() || !(await vscode.workspace.saveAll(false))) { return; }
                const project = await selectProject();
                if (action === 'check') {
                    await checkRoutes(project, true);
                    return;
                }
                await ensureLauncher(project);
                if (action === 'debug') {
                    await startDebug(project, project.cwd);
                } else if (action) {
                    const args = action === 'run' ? ['run', ...project.buildFlags, '.'] :
                        action === 'test' ? ['test', ...project.buildFlags, './...'] :
                            ['build', ...project.buildFlags, '-o', process.platform === 'win32' ? 'app.exe' : 'app', '.'];
                    const task = new vscode.Task(
                        { type: 'gbl', action }, project.folder, `GBL ${action}`, 'GBL',
                        new vscode.ProcessExecution('go', ['run', cliPackage, ...args], { cwd: project.cwd }), '$go'
                    );
                    task.presentationOptions = { reveal: vscode.TaskRevealKind.Always, panel: vscode.TaskPanelKind.Dedicated, clear: true };
                    await vscode.tasks.executeTask(task);
                }
                await detectProject();
            } catch (error) { report(error); }
        }));
    }

    context.subscriptions.push(vscode.languages.registerCompletionItemProvider(
        { language: 'go', scheme: 'file' }, { provideCompletionItems: annotationItems }, '@'
    ));
    context.subscriptions.push(vscode.workspace.onDidChangeTextDocument(event => {
        suggestAnnotation(event);
        if (event.document.languageId === 'go') {
            for (const [cwd, source] of checks) {
                if (inside(cwd, event.document.uri.fsPath)) { source.cancel(); }
            }
            for (const cwd of routeDiagnostics.keys()) {
                if (inside(cwd, event.document.uri.fsPath)) { routeDiagnostics.delete(cwd); }
            }
            publishDiagnostics();
        }
    }));

    const provider: vscode.DebugConfigurationProvider = {
        async provideDebugConfigurations(folder) {
            if (!vscode.workspace.isTrusted) { return []; }
            try {
                const project = await selectProject(folder);
                return [
                    { type: 'go', request: 'launch', name: 'GBL', mode: 'debug', program: project.cwd, __gbl: true },
                    { type: 'go', request: 'launch', name: 'GBL Tests', mode: 'test', program: project.cwd, __gbl: true }
                ];
            } catch (error) { report(error); return []; }
        },
        async resolveDebugConfigurationWithSubstitutedVariables(folder, config, token) {
            if (!config.__gbl || config.__gblPrepared) { return config; }
            try {
                if (!trusted() || !(await vscode.workspace.saveAll(false))) { return undefined; }
                const project = await selectProject(folder);
                await ensureLauncher(project);
                return await prepareDebug(project, config, token);
            } catch (error) { report(error); return undefined; }
        }
    };
    context.subscriptions.push(vscode.debug.registerDebugConfigurationProvider('go', provider));
    context.subscriptions.push(vscode.debug.registerDebugConfigurationProvider('go', {
        provideDebugConfigurations: provider.provideDebugConfigurations
    }, vscode.DebugConfigurationProviderTriggerKind.Dynamic));

    registerTesting(context, {
        projects: allProjects, initialize: ensureLauncher, cli, go: goList,
        debug: startDebug, report
    });

    const watcher = vscode.workspace.createFileSystemWatcher('**/{*.go,go.mod,go.sum,go.work,go.work.sum}');
    context.subscriptions.push(watcher,
        watcher.onDidChange(uri => { void changed(uri); }),
        watcher.onDidCreate(uri => { void changed(uri); }),
        watcher.onDidDelete(uri => { void changed(uri); }),
        vscode.workspace.onDidSaveTextDocument(document => { void changed(document.uri); }),
        vscode.workspace.onDidChangeWorkspaceFolders(() => { invalidate(); void refresh(); }),
        vscode.workspace.onDidChangeConfiguration(event => {
            if (event.affectsConfiguration('gbl')) { invalidate(); void refresh(); }
        }),
        vscode.window.onDidChangeActiveTextEditor(() => { pendingSuggestion = undefined; void detectProject(); }),
        vscode.window.onDidChangeTextEditorSelection(() => { completeSuggestion(); }),
        vscode.workspace.onDidGrantWorkspaceTrust(() => { invalidate(); void refresh(); }),
        new vscode.Disposable(() => {
            disposed = true;
            clearTimeout(suggestionTimer);
            for (const timer of checkTimers.values()) { clearTimeout(timer); }
            for (const source of checks.values()) { source.cancel(); source.dispose(); }
            checkTimers.clear(); checks.clear(); discoveries.clear(); routeDiagnostics.clear();
        })
    );
    void refresh();
}

function trusted(): boolean {
    if (vscode.workspace.isTrusted) { return true; }
    void vscode.window.showWarningMessage('Trust this workspace before running GBL commands.');
    return false;
}

function report(error: unknown) {
    if (error instanceof vscode.CancellationError) { return; }
    const message = error instanceof Error ? error.message : String(error);
    output.appendLine(message);
    output.show(true);
    void vscode.window.showErrorMessage(message);
}

function inside(root: string, file: string): boolean {
    const relative = path.relative(root, file);
    return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function invalidate() {
    projectGeneration++;
    discoveries.clear();
    for (const source of checks.values()) { source.cancel(); }
    for (const timer of checkTimers.values()) { clearTimeout(timer); }
    checkTimers.clear();
    routeDiagnostics.clear();
    diagnostics.clear();
}

function registerWarningHighlighting(context: vscode.ExtensionContext) {
    const warning = vscode.window.createTextEditorDecorationType({
        color: new vscode.ThemeColor('editorWarning.foreground'),
        rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed
    });
    const channelPrefix = `extension-output-${context.extension.id}-`;
    const update = (document: vscode.TextDocument) => {
        if (document.uri.scheme !== 'output' || !document.uri.path.startsWith(channelPrefix) ||
            !document.uri.path.endsWith(`-${output.name}`)) { return; }
        const editors = vscode.window.visibleTextEditors.filter(editor => editor.document === document);
        if (!editors.length) { return; }
        const ranges: vscode.Range[] = [];
        for (let line = 0; line < document.lineCount; line++) {
            const match = /^(?:[\d:.\- ]+)?(?:go:\s*)?(WARN)(?=\s|$)/i.exec(document.lineAt(line).text);
            if (match) {
                const start = match[0].length - match[1].length;
                ranges.push(new vscode.Range(line, start, line, start + match[1].length));
            }
        }
        for (const editor of editors) { editor.setDecorations(warning, ranges); }
    };
    const refresh = (editors: readonly vscode.TextEditor[]) => {
        for (const document of new Set(editors.map(editor => editor.document))) { update(document); }
    };
    context.subscriptions.push(warning,
        vscode.window.onDidChangeVisibleTextEditors(refresh),
        vscode.workspace.onDidChangeTextDocument(event => { update(event.document); })
    );
    refresh(vscode.window.visibleTextEditors);
}

function formatFrameworkError(message: string): string {
    for (const diagnostic of missingCLIErrors) {
        message = message.split(diagnostic).join(frameworkDependencyHint);
    }
    return message;
}

async function run(cwd: string, args: string[], options: ProcessOptions = {}): Promise<string> {
    if (!vscode.workspace.isTrusted || disposed) { throw new vscode.CancellationError(); }
    if (options.token?.isCancellationRequested) { throw new vscode.CancellationError(); }
    return new Promise((resolve, reject) => {
        const child = cp.spawn('go', args, {
            cwd, env: { ...process.env, ...options.env }, windowsHide: true,
            detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe']
        });
        let stdout = '', stderr = '', pendingStderr = '', failure: Error | undefined;
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        const appendStderr = (text: string, flush = false) => {
            const message = formatFrameworkError(pendingStderr + text);
            let keep = 0;
            if (!flush) {
                for (const diagnostic of missingCLIErrors) {
                    for (let length = Math.min(message.length, diagnostic.length - 1); length > keep; length--) {
                        if (message.endsWith(diagnostic.slice(0, length))) { keep = length; break; }
                    }
                }
            }
            const end = message.length - keep;
            if (end) { output.append(message.slice(0, end)); }
            pendingStderr = message.slice(end);
        };
        const stop = () => {
            if (!child.pid) { return; }
            if (process.platform === 'win32') {
                cp.execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
            } else {
                try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill(); }
            }
        };
        const cancellation = options.token?.onCancellationRequested(stop);
        child.stdout.on('data', (text: string) => {
            options.onStdout?.(text);
            if (!options.onStdout) {
                if (stdout.length + text.length > 32 * 1024 * 1024) {
                    failure = new Error('GBL command output exceeded 32 MiB.'); stop(); return;
                }
                stdout += text;
            }
            if (!options.quiet) { output.append(text); }
        });
        child.stderr.on('data', (text: string) => {
            if (stderr.length < 1024 * 1024) { stderr += text; }
            if (!options.quiet) { appendStderr(text); }
        });
        child.on('error', error => { cancellation?.dispose(); reject(error); });
        child.on('close', code => {
            cancellation?.dispose();
            if (!options.quiet) { appendStderr('', true); }
            if (options.token?.isCancellationRequested) { reject(new vscode.CancellationError()); }
            else if (failure) { reject(failure); }
            else if (code !== 0) { reject(new Error(formatFrameworkError(stderr).trim() || `go ${args.join(' ')} failed (${code}).`)); }
            else { resolve(stdout); }
        });
    });
}

function cli(project: Project, args: string[], options?: ProcessOptions): Promise<string> {
    const [action, ...rest] = args;
    const flags = ['run', 'build', 'test', 'test-source', 'debug-flags'].includes(action) ? project.buildFlags : [];
    return run(project.cwd, ['run', cliPackage, action, ...flags, ...rest], options);
}

function goList(project: Project, args: string[], options?: ProcessOptions): Promise<string> {
    return run(project.cwd, [args[0], ...project.buildFlags, ...args.slice(1)], options);
}

function jsonObjects<T>(text: string): T[] {
    const objects: T[] = [];
    let start = 0, depth = 0, quoted = false, escaped = false;
    for (let index = 0; index < text.length; index++) {
        const char = text[index];
        if (quoted) {
            if (escaped) { escaped = false; }
            else if (char === '\\') { escaped = true; }
            else if (char === '"') { quoted = false; }
        } else if (char === '"') { quoted = true; }
        else if (char === '{') { if (depth++ === 0) { start = index; } }
        else if (char === '}' && --depth === 0) { objects.push(JSON.parse(text.slice(start, index + 1)) as T); }
    }
    if (depth !== 0 || quoted) { throw new Error('Incomplete Go package metadata.'); }
    return objects;
}

async function folderProjects(folder: vscode.WorkspaceFolder): Promise<Project[]> {
    if (folder.uri.scheme !== 'file' || !vscode.workspace.isTrusted) { return []; }
    const key = folder.uri.toString();
    let pending = discoveries.get(key);
    if (!pending) {
        pending = (async () => {
            const settings = vscode.workspace.getConfiguration('gbl', folder.uri);
            const tags = settings.get<string[]>('buildTags', []);
            const buildFlags = tags.length ? [`-tags=${tags.join(',')}`] : [];
            const configured = settings.get<string>('applicationDirectory', '');
            const root = configured ? path.resolve(folder.uri.fsPath, configured) : folder.uri.fsPath;
            if (!inside(folder.uri.fsPath, root)) { throw new Error('GBL applicationDirectory must be inside its workspace folder.'); }
            let selected: { Path: string };
            try {
                selected = JSON.parse(await run(root, ['list', '-m', '-json', framework], { quiet: true }));
            } catch (error) {
                if (error instanceof Error && /not a known dependency|cannot find main module|go\.mod file not found/.test(error.message)) { return []; }
                throw error;
            }
            if (selected.Path !== framework) { return []; }
            const packages = jsonObjects<{ Dir: string; Name: string; Module?: { Dir: string }; Error?: { Err: string } }>(
                await run(root, ['list', '-find', '-e', '-json=Dir,Name,Module,Error', ...buildFlags, configured ? '.' : './...'], { quiet: true })
            );
            const main = packages.filter(pkg => pkg.Name === 'main' && pkg.Dir && inside(root, pkg.Dir));
            if (configured && !main.length) {
                throw new Error(packages[0]?.Error?.Err || 'GBL applicationDirectory must contain a main package.');
            }
            return main.map(pkg => ({ folder, cwd: pkg.Dir, moduleRoot: pkg.Module?.Dir ?? root, buildFlags }));
        })();
        discoveries.set(key, pending);
        pending.catch(() => { if (discoveries.get(key) === pending) { discoveries.delete(key); } });
    }
    return pending;
}

async function allProjects(): Promise<Project[]> {
    if (!vscode.workspace.isTrusted) { return []; }
    const generation = projectGeneration;
    const results = await Promise.allSettled((vscode.workspace.workspaceFolders ?? []).map(folderProjects));
    if (disposed || generation !== projectGeneration) { throw new vscode.CancellationError(); }
    const projects = results.flatMap(result => result.status === 'fulfilled' ? result.value : []);
    const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (!projects.length && failure) { throw failure.reason; }
    return projects;
}

async function selectProject(folder?: vscode.WorkspaceFolder): Promise<Project> {
    const projects = folder ? await folderProjects(folder) : await allProjects();
    if (!projects.length) { throw new Error('Open a Go module that depends on GBL and contains an application main package.'); }
    const file = vscode.window.activeTextEditor?.document.uri.fsPath;
    const matching = file ? projects.filter(project => inside(project.cwd, file)).sort((a, b) => b.cwd.length - a.cwd.length) : [];
    if (matching.length) { return matching[0]; }
    if (projects.length === 1) { return projects[0]; }
    const choice = await vscode.window.showQuickPick(projects.map(project => ({
        label: `${project.folder.name}: ${path.relative(project.folder.uri.fsPath, project.cwd) || '.'}`,
        description: project.cwd, project
    })), { placeHolder: 'Select the GBL application main package' });
    if (!choice) { throw new vscode.CancellationError(); }
    return choice.project;
}

async function checkLauncher(project: Project): Promise<boolean> {
    const status = (await cli(project, ['check-launcher'], { quiet: true })).trim();
    if (status !== 'up-to-date' && status !== 'outdated') { throw new Error(`Unexpected launcher status: ${status}`); }
    return status === 'up-to-date';
}

function ensureLauncher(project: Project): Promise<void> {
    const pending = initializations.get(project.cwd);
    if (pending) { return pending; }
    const initialization = (async () => {
        if (await checkLauncher(project)) { return; }
        await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Initializing GBL launcher...' }, async () => {
            const result = await cli(project, ['init', '--launcher-only']);
            if (!(await checkLauncher(project))) { throw new Error('GBL launcher was not updated successfully.'); }
            if (result.includes('Open a new terminal')) {
                await vscode.window.showInformationMessage('GBL launcher is ready. Restart VS Code or your terminal to use the global gbl command after the PATH change.');
            }
        });
    })().finally(() => { initializations.delete(project.cwd); });
    initializations.set(project.cwd, initialization);
    return initialization;
}

async function detectProject() {
    const request = ++detection;
    statusBar.command = undefined;
    statusBar.tooltip = undefined;
    await vscode.commands.executeCommand('setContext', 'gbl:isGblProject', false);
    if (disposed) { return; }
    if (!vscode.workspace.isTrusted) { statusBar.text = 'GBL: Workspace not trusted'; return; }
    try {
        const projects = await allProjects();
        if (disposed || request !== detection) { return; }
        if (!projects.length) { statusBar.text = 'GBL: Not a GBL application'; return; }
        const file = vscode.window.activeTextEditor?.document.uri.fsPath;
        const project = (file && projects.find(item => inside(item.cwd, file))) || projects[0];
        await vscode.commands.executeCommand('setContext', 'gbl:isGblProject', true);
        if (disposed || request !== detection) { return; }
        statusBar.text = '$(loading~spin) GBL: Checking launcher';
        const current = await checkLauncher(project);
        if (disposed || request !== detection) { return; }
        statusBar.text = current ? '$(check) GBL' : '$(warning) GBL: Launcher needs initialization';
        statusBar.tooltip = current ? 'Run the GBL application' : 'Initialize or update the global GBL launcher';
        statusBar.command = current ? 'gbl.run' : 'gbl.install';
    } catch (error) {
        if (disposed || request !== detection) { return; }
        statusBar.text = '$(error) GBL: Project check failed';
        statusBar.tooltip = error instanceof Error ? error.message : String(error);
    }
}

async function refresh() {
    void detectProject();
    try { for (const project of await allProjects()) { scheduleCheck(project); } }
    catch (error) { if (!disposed) { output.appendLine(String(error)); } }
}

async function changed(uri: vscode.Uri) {
    if (disposed || !vscode.workspace.isTrusted || uri.scheme !== 'file') { return; }
    if (/^go\.(mod|sum|work|work\.sum)$/.test(path.basename(uri.fsPath))) { invalidate(); await refresh(); return; }
    if (uri.fsPath.endsWith('.go')) {
        const folder = vscode.workspace.getWorkspaceFolder(uri);
        if (folder) { discoveries.delete(folder.uri.toString()); }
        void detectProject();
    }
    try {
        for (const project of await allProjects()) {
            if (inside(project.cwd, uri.fsPath)) { scheduleCheck(project); }
        }
    } catch (error) { output.appendLine(String(error)); }
}

function scheduleCheck(project: Project) {
    clearTimeout(checkTimers.get(project.cwd));
    checks.get(project.cwd)?.cancel();
    checkTimers.set(project.cwd, setTimeout(() => {
        checkTimers.delete(project.cwd);
        void checkRoutes(project);
    }, 500));
}

function publishDiagnostics() {
    const merged = new Map<string, vscode.Diagnostic[]>();
    for (const entries of routeDiagnostics.values()) {
        for (const [uri, values] of entries) { merged.set(uri, [...(merged.get(uri) ?? []), ...values]); }
    }
    diagnostics.clear();
    for (const [uri, values] of merged) { diagnostics.set(vscode.Uri.parse(uri), values); }
}

async function sourceLocation(file: string, line: number, byteColumn: number, cwd: string): Promise<vscode.Location | undefined> {
    const uri = vscode.Uri.file(path.resolve(cwd, file));
    if (!inside(cwd, uri.fsPath)) { return undefined; }
    try {
        const document = await vscode.workspace.openTextDocument(uri);
        const row = Math.max(0, Math.min(line - 1, document.lineCount - 1));
        const text = document.lineAt(row).text;
        const column = Buffer.from(text).subarray(0, Math.max(0, byteColumn - 1)).toString('utf8').length;
        return new vscode.Location(uri, new vscode.Range(row, column, row, Math.min(text.length, column + 1)));
    } catch { return undefined; }
}

async function checkRoutes(project: Project, notify = false) {
    if (!vscode.workspace.isTrusted || disposed) { return; }
    checks.get(project.cwd)?.cancel();
    const source = new vscode.CancellationTokenSource();
    checks.set(project.cwd, source);
    const entries = new Map<string, vscode.Diagnostic[]>();
    try {
        await cli(project, ['test-source'], { token: source.token, quiet: true });
        if (notify) { void vscode.window.showInformationMessage('GBL route check passed.'); }
    } catch (error) {
        if (error instanceof vscode.CancellationError || source.token.isCancellationRequested) { return; }
        const text = error instanceof Error ? error.message : String(error);
        for (const line of text.split(/\r?\n/)) {
            const match = /^(?:gbl:\s*)?(.+?\.go):(\d+):(\d+):\s*(.+)$/.exec(line);
            if (!match) { continue; }
            const location = await sourceLocation(match[1], Number(match[2]), Number(match[3]), project.cwd);
            if (!location) { continue; }
            const diagnostic = new vscode.Diagnostic(location.range, match[4], vscode.DiagnosticSeverity.Error);
            diagnostic.source = 'GBL';
            if (match[4].startsWith('duplicate ')) { diagnostic.code = 'duplicate-route'; }
            const first = /\(first declared at (.+?\.go):(\d+):(\d+)\)/.exec(match[4]);
            if (first) {
                const previous = await sourceLocation(first[1], Number(first[2]), Number(first[3]), project.cwd);
                if (previous) { diagnostic.relatedInformation = [new vscode.DiagnosticRelatedInformation(previous, 'First declaration')]; }
            }
            entries.set(location.uri.toString(), [...(entries.get(location.uri.toString()) ?? []), diagnostic]);
        }
        if (!entries.size || notify) { output.appendLine(text); }
        if (notify) { output.show(true); }
    } finally {
        if (!disposed && checks.get(project.cwd) === source && !source.token.isCancellationRequested) {
            routeDiagnostics.set(project.cwd, entries);
            publishDiagnostics();
        }
        if (checks.get(project.cwd) === source) { checks.delete(project.cwd); }
        source.dispose();
    }
}

function registerAnnotationHighlighting(context: vscode.ExtensionContext) {
    // Decorations preserve directive colors over semantic comment tokens.
    const annotation = vscode.window.createTextEditorDecorationType({
        color: new vscode.ThemeColor('symbolIcon.functionForeground'),
        rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed
    });
    const argument = vscode.window.createTextEditorDecorationType({
        color: new vscode.ThemeColor('debugTokenExpression.string'),
        rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed
    });
    const update = (document: vscode.TextDocument) => {
        const editors = vscode.window.visibleTextEditors.filter(editor => editor.document === document);
        if (document.languageId !== 'go' || !editors.length) { return; }
        const names: vscode.Range[] = [];
        const paths: vscode.Range[] = [];
        const range = (start: number, length: number) => new vscode.Range(document.positionAt(start), document.positionAt(start + length));
        for (const token of document.getText().matchAll(goCommentsAndLiterals)) {
            const directive = /^\/\/[ \t]*(@(?:Get|Post|Put|Patch|Delete|Head|Options|Scan|Group))\b/.exec(token[0]);
            if (!directive) { continue; }
            const end = token.index! + directive[0].length;
            names.push(range(end - directive[1].length, directive[1].length));
            const tail = token[0].slice(directive[0].length);
            const open = /^[ \t]*\(/.exec(tail);
            if (!open) { continue; }
            for (const quoted of tail.slice(open[0].length).matchAll(/"(?:\\[^\r\n]|[^"\\\r\n])*"|\)/g)) {
                if (quoted[0] === ')') { break; }
                paths.push(range(end + open[0].length + quoted.index!, quoted[0].length));
            }
        }
        for (const editor of editors) {
            editor.setDecorations(annotation, names);
            editor.setDecorations(argument, paths);
        }
    };
    const refresh = (editors: readonly vscode.TextEditor[]) => {
        for (const document of new Set(editors.map(editor => editor.document))) { update(document); }
    };
    context.subscriptions.push(annotation, argument,
        vscode.window.onDidChangeVisibleTextEditors(refresh),
        vscode.workspace.onDidChangeTextDocument(event => { update(event.document); })
    );
    refresh(vscode.window.visibleTextEditors);
}

function annotationContext(document: vscode.TextDocument, position: vscode.Position) {
    const line = document.lineAt(position.line).text;
    const prefix = /^\s*\/\/\s*@([A-Za-z]*)$/.exec(line.slice(0, position.character));
    if (!prefix || /_test\.go$/.test(document.fileName)) { return undefined; }
    const slash = document.offsetAt(new vscode.Position(position.line, line.indexOf('//')));
    let comment = false;
    for (const token of document.getText().matchAll(goCommentsAndLiterals)) {
        if (token.index === slash && token[0].startsWith('//')) { comment = true; break; }
        if (token.index! > slash) { break; }
    }
    if (!comment) { return undefined; }
    const after = document.getText().slice(document.offsetAt(document.lineAt(position.line).range.end));
    const next = after.replace(/^(?:\s*\/\/[^\n]*|\s*\/\*[\s\S]*?\*\/)*/, '').trimStart();
    const names = /^package\b/.test(next) ? ['Group'] : /^func\s+main\s*\(/.test(next) ? ['Scan'] : routeTypes;
    const end = position.character + (/^[A-Za-z]*/.exec(line.slice(position.character))?.[0].length ?? 0);
    const range = new vscode.Range(position.line, position.character - prefix[1].length, position.line, end);
    return { prefix: prefix[1], names, range, hasArguments: /^\s*\(/.test(line.slice(end)) };
}

function annotationItems(document: vscode.TextDocument, position: vscode.Position): vscode.CompletionItem[] {
    const context = annotationContext(document, position);
    if (!context) { return []; }
    return context.names.filter(name => name.toLowerCase().startsWith(context.prefix.toLowerCase())).map((name, index) => {
        const item = new vscode.CompletionItem(`@${name}`, vscode.CompletionItemKind.Keyword);
        item.filterText = name;
        item.sortText = String(index).padStart(2, '0');
        item.range = context.range;
        item.detail = name === 'Scan' ? 'Select additional route files' : name === 'Group' ? 'Package route prefix' : `${name.toUpperCase()} route`;
        item.insertText = context.hasArguments ? name : new vscode.SnippetString(`${name}("\${1:${name === 'Scan' ? 'controller' : '/path'}}")`);
        return item;
    });
}

function suggestAnnotation(event: vscode.TextDocumentChangeEvent) {
    pendingSuggestion = undefined;
    clearTimeout(suggestionTimer);
    if (event.reason !== undefined || event.contentChanges.length !== 1 || event.document.languageId !== 'go') { return; }
    const change = event.contentChanges[0];
    if (change.rangeLength !== 0 || !/^[@A-Za-z]$/.test(change.text)) { return; }
    pendingSuggestion = { document: event.document, version: event.document.version, offset: change.rangeOffset + change.text.length, text: change.text };
    suggestionTimer = setTimeout(completeSuggestion, 0);
}

function completeSuggestion() {
    const pending = pendingSuggestion;
    const editor = vscode.window.activeTextEditor;
    if (!pending || !editor || editor.document !== pending.document || editor.document.version !== pending.version || !editor.selection.isEmpty) { return; }
    if (editor.document.offsetAt(editor.selection.active) !== pending.offset) { return; }
    pendingSuggestion = undefined;
    const context = annotationContext(editor.document, editor.selection.active);
    if (!context) { return; }
    const candidates = annotationItems(editor.document, editor.selection.active);
    if (pending.text !== '@' && context.prefix && candidates.length === 1) {
        void vscode.commands.executeCommand('hideSuggestWidget');
        const text = candidates[0].insertText!;
        void editor.insertSnippet(typeof text === 'string' ? new vscode.SnippetString(text) : text, context.range);
    } else if (candidates.length) { void vscode.commands.executeCommand('editor.action.triggerSuggest'); }
}

function splitBuildFlags(value: string | string[] | undefined): string[] {
    if (Array.isArray(value)) { return value; }
    if (!value) { return []; }
    const flags: string[] = [];
    let word = '', quote = '', started = false;
    for (const char of value) {
        if (quote) {
            if (char === quote) { quote = ''; } else { word += char; }
        } else if (char === '"' || char === "'") { quote = char; started = true; }
        else if (/\s/.test(char)) { if (started) { flags.push(word); word = ''; started = false; } }
        else { word += char; started = true; }
    }
    if (quote) { throw new Error('Unterminated quote in Go debug buildFlags.'); }
    if (started) { flags.push(word); }
    return flags;
}

async function prepareDebug(project: Project, config: vscode.DebugConfiguration, token?: vscode.CancellationToken) {
    const program = path.resolve(config.__buildDir || project.cwd, String(config.__gblProgram || config.program || project.cwd));
    if (!inside(project.moduleRoot, program)) { throw new Error('GBL debug program must be a package directory inside the application module.'); }
    const flags = splitBuildFlags(config.buildFlags);
    const env: NodeJS.ProcessEnv = { ...config.env };
    const generated = (await cli(project, ['debug-flags', ...flags, '--', program], { env, token, quiet: true })).trim();
    if (generated) { env.GOFLAGS = generated; }
    const buildFlags = typeof config.buildFlags === 'string' ? [...project.buildFlags, config.buildFlags].join(' ').trim() : [...project.buildFlags, ...flags];
    return { ...config, program, buildFlags, dlvCwd: config.dlvCwd ?? project.cwd, env, __gblPrepared: true };
}

async function startDebug(project: Project, packageDir: string, filter?: string, token?: vscode.CancellationToken): Promise<boolean> {
    if (!trusted() || !(await vscode.workspace.saveAll(false))) { return false; }
    const extension = vscode.extensions.getExtension('golang.Go');
    if (!extension) { throw new Error('Install the Go extension (golang.Go) to debug GBL applications and tests.'); }
    await extension.activate();
    const testing = filter !== undefined || packageDir !== project.cwd;
    if (token?.isCancellationRequested) { throw new vscode.CancellationError(); }
    return vscode.debug.startDebugging(project.folder, {
        type: 'go', request: 'launch', name: testing ? `GBL Debug Tests: ${packageDir}` : 'GBL',
        mode: testing ? 'test' : 'debug', program: packageDir, __gblProgram: packageDir,
        buildFlags: project.buildFlags.join(' '), args: testing && filter ? ['-test.run', filter] : [], __gbl: true
    });
}
