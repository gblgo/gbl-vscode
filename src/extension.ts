import { directivePattern, goCommentsAndLiterals, suggestions } from './annotations';
import { applicationItems } from './applicationYaml';
import { registerServices } from './services';
import * as vscode from 'vscode';
import * as path from 'path';
import { GoRunner } from './process';
import { registerTesting } from './testing';
import { CliLocator } from './cli';
import { updateUserPath } from './userPath';
import { applications, gblConfigurations, launchName, nativeConfiguration, owningProject, plainConfigurations } from './launchers';
import { framework, moduleFile, packageObjects, ProcessOptions, Project, within, workspacePattern } from './go';

const projectFlags = new Set(['run', 'build', 'test', 'test-source', 'debug-flags']);
const refreshDelayMs = 100;
const routeCheckDelayMs = 500;
let output: vscode.OutputChannel;
let runner: GoRunner;
let statusBar: vscode.StatusBarItem;
let locator: CliLocator;
let disposed = false;
let detection = 0;
let projectGeneration = 0;
let suggestionTimer: ReturnType<typeof setTimeout> | undefined;
let pendingSuggestion: { document: vscode.TextDocument; version: number; offset: number; text: string } | undefined;
const changedFiles = new Map<string, vscode.Uri>();
let refreshTimer: ReturnType<typeof setTimeout> | undefined;
const discoveries = new Map<string, Promise<Project[]>>();
const checks = new Map<string, vscode.CancellationTokenSource>();
const checkTimers = new Map<string, ReturnType<typeof setTimeout>>();
const routeDiagnostics = new Map<string, Map<string, vscode.Diagnostic[]>>();
let diagnostics: vscode.DiagnosticCollection;

export function activate(context: vscode.ExtensionContext) {
    disposed = false;
    output = vscode.window.createOutputChannel('GBL', 'log');
    runner = new GoRunner(output);
    locator = new CliLocator(
        (cwd, args) => runner.run(cwd, args, { quiet: true }),
        async (cwd, target, bin) => {
            await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Installing GBL CLI...' }, async () => {
                try {
                    await runner.run(cwd, ['install', target], { env: { GOWORK: 'off', GOFLAGS: '', GOBIN: bin } });
                } catch (error) {
                    if (error instanceof vscode.CancellationError) { throw error; }
                    throw new Error(`Could not install GBL CLI with go install ${target}. ${error instanceof Error ? error.message : error}`);
                }
            });
        },
        async bin => {
            try {
                if (await updateUserPath(runner, bin)) {
                    void vscode.window.showInformationMessage(`Added ${bin} to your PATH. Restart your terminal or IDE and run gbl -v.`);
                }
            } catch (error) {
                if (error instanceof vscode.CancellationError) { throw error; }
                const message = `GBL CLI is available in VS Code. Could not update PATH. Add ${bin} to your user PATH manually.`;
                output.appendLine(`${message} ${error}`);
                void vscode.window.showWarningMessage(message);
            }
        }
    );
    statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    diagnostics = vscode.languages.createDiagnosticCollection('gbl');
    context.subscriptions.push(runner, output, statusBar, diagnostics);
    statusBar.show();
    registerAnnotationHighlighting(context);
    registerWarningHighlighting(context);
    context.subscriptions.push(vscode.languages.registerCompletionItemProvider(
        { scheme: 'file', pattern: '**/application*.{yaml,yml}' },
        { provideCompletionItems: applicationItems }, ' ', '-'
    ));
    registerServices(context, output, (folder, root) => {
        const tags = vscode.workspace.getConfiguration('gbl', folder.uri).get<string[]>('buildTags', []);
        return discoverApplications(folder, root, tags.length ? [`-tags=${tags.join(',')}`] : [], false);
    }, prepareDebug, report);

    for (const [command, action] of [
        ['gbl.run', 'run'], ['gbl.debug', 'debug'],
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
                if (action === 'debug') {
                    await startDebug(project, project.cwd);
                    return;
                }
                const executable = await resolveCli(project);
                const args = action === 'run' ? ['run', '.'] :
                    action === 'test' ? ['test', './...'] :
                        ['build', '-o', process.platform === 'win32' ? 'app.exe' : 'app', '.'];
                const task = new vscode.Task(
                    { type: 'gbl', action }, project.folder, launchName(project, action === 'run' ? 'Run' : action === 'test' ? 'Test' : 'Build'), 'GBL',
                    new vscode.ProcessExecution(executable, cliArgs(project, args), { cwd: project.cwd }), '$go'
                );
                task.presentationOptions = { reveal: vscode.TaskRevealKind.Always, panel: vscode.TaskPanelKind.Dedicated, clear: true };
                await vscode.tasks.executeTask(task);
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
                if (within(cwd, event.document.uri.fsPath)) { source.cancel(); }
            }
            for (const [cwd, timer] of checkTimers) {
                if (within(cwd, event.document.uri.fsPath)) { clearTimeout(timer); checkTimers.delete(cwd); }
            }
            const before = routeDiagnostics.size;
            for (const cwd of routeDiagnostics.keys()) {
                if (within(cwd, event.document.uri.fsPath)) { routeDiagnostics.delete(cwd); }
            }
            if (routeDiagnostics.size !== before) { publishDiagnostics(); }
        }
    }));

    // Supplying suggestions must never prompt to choose a GBL app in a plain Go folder.
    async function suggestions(folder: vscode.WorkspaceFolder | undefined, dynamic: boolean) {
        if (!vscode.workspace.isTrusted || disposed) { return []; }
        const active = vscode.window.activeTextEditor?.document;
        const selected = folder ?? (active && vscode.workspace.getWorkspaceFolder(active.uri)) ??
            (vscode.workspace.workspaceFolders?.length === 1 ? vscode.workspace.workspaceFolders[0] : undefined);
        try {
            const projects = selected ? await folderProjects(selected) : await allProjects();
            if (projects.length) { return projects.flatMap(project => gblConfigurations(project, !dynamic)); }
            if (!dynamic || !selected || selected.uri.scheme !== 'file') { return []; }
            const root = selected.uri.fsPath;
            const file = active?.languageId === 'go' && within(root, active.uri.fsPath) ? active.uri.fsPath : undefined;
            if (!file && !(await vscode.workspace.findFiles(new vscode.RelativePattern(selected, '**/*.go'), '**/vendor/**', 1)).length) {
                return [];
            }
            return plainConfigurations(selected, file ? path.dirname(file) : root);
        } catch (error) {
            if (!(error instanceof vscode.CancellationError)) { output.appendLine(String(error)); }
            return [];
        }
    }

    const provider: vscode.DebugConfigurationProvider = {
        provideDebugConfigurations: folder => suggestions(folder, false),
        async resolveDebugConfigurationWithSubstitutedVariables(folder, config, token) {
            if (!config.__gbl || config.__gblPrepared) { return config; }
            try {
                if (!trusted() || !(await vscode.workspace.saveAll(false))) { return undefined; }
                if (token?.isCancellationRequested) { return undefined; }
                const projects = folder ? await folderProjects(folder) : await allProjects();
                const program = path.resolve(folder?.uri.fsPath ?? '.', config.__gblProgram ?? config.program ?? '.');
                const project = owningProject(projects, program);
                if (!project) { return nativeConfiguration(config); }
                return await prepareDebug(project, config, token);
            } catch (error) { report(error); return undefined; }
        }
    };
    context.subscriptions.push(vscode.debug.registerDebugConfigurationProvider('go', provider));
    context.subscriptions.push(vscode.debug.registerDebugConfigurationProvider('go', {
        provideDebugConfigurations: folder => suggestions(folder, true)
    }, vscode.DebugConfigurationProviderTriggerKind.Dynamic));

    registerTesting(context, {
        projects: allProjects, cli, go: goList,
        debug: startDebug, report
    });

    const watcher = vscode.workspace.createFileSystemWatcher(workspacePattern);
    context.subscriptions.push(watcher,
        watcher.onDidChange(changed),
        watcher.onDidCreate(changed),
        watcher.onDidDelete(changed),
        vscode.workspace.onDidSaveTextDocument(document => changed(document.uri)),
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
            clearTimeout(refreshTimer);
            changedFiles.clear();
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
    if (disposed || error instanceof vscode.CancellationError) { return; }
    const message = error instanceof Error ? error.message : String(error);
    output.appendLine(message);
    output.show(true);
    void vscode.window.showErrorMessage(message);
}

function invalidate() {
    projectGeneration++;
    clearTimeout(refreshTimer);
    changedFiles.clear();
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

function cliArgs(project: Project, [action, ...rest]: string[]): string[] {
    const flags = projectFlags.has(action) ? project.buildFlags : [];
    return [action, ...flags, ...rest];
}

function resolveCli(project: Project): Promise<string> {
    if (disposed || !vscode.workspace.isTrusted) { throw new vscode.CancellationError(); }
    return locator.resolve(project.cwd);
}

async function cli(project: Project, args: string[], options?: ProcessOptions): Promise<string> {
    const executable = await resolveCli(project);
    return runner.run(project.cwd, cliArgs(project, args), options, executable);
}

function goList(project: Project, args: string[], options?: ProcessOptions): Promise<string> {
    return runner.run(project.cwd, [args[0], ...project.buildFlags, ...args.slice(1)], options);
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
            if (!within(folder.uri.fsPath, root)) { throw new Error('GBL applicationDirectory must be inside its workspace folder.'); }
            return discoverApplications(folder, root, buildFlags, !!configured);
        })();
        discoveries.set(key, pending);
        pending.catch(() => { if (discoveries.get(key) === pending) { discoveries.delete(key); } });
    }
    return pending;
}

async function discoverApplications(folder: vscode.WorkspaceFolder, root: string, buildFlags: string[], configured: boolean) {
    let selected: { Path: string };
    try {
        selected = JSON.parse(await runner.run(root, ['list', '-m', '-json', framework], { quiet: true }));
    } catch (error) {
        if (error instanceof Error && /not a known dependency|cannot find main module|go\.mod file not found/.test(error.message)) { return []; }
        throw error;
    }
    if (selected.Path !== framework) { return []; }
    const packages = packageObjects<{ Dir: string; Name: string; Module?: { Dir: string }; Deps?: string[]; Error?: { Err: string } }>(
        await runner.run(root, ['list', '-e', '-json=Dir,Name,Module,Error,Deps', ...buildFlags, configured ? '.' : './...'], { quiet: true })
    );
    const main = applications(folder, root, buildFlags, packages);
    if (configured && !main.length) {
        throw new Error(packages[0]?.Error?.Err || 'GBL applicationDirectory must contain a main package that uses GBL.');
    }
    return main;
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

async function selectProject(folder?: vscode.WorkspaceFolder, program?: string): Promise<Project> {
    const projects = folder ? await folderProjects(folder) : await allProjects();
    if (!projects.length) { throw new Error('Open a Go module that depends on GBL and contains an application main package.'); }
    const file = program ?? vscode.window.activeTextEditor?.document.uri.fsPath;
    const match = file && owningProject(projects, file);
    if (match) { return match; }
    if (projects.length === 1) { return projects[0]; }
    const choice = await vscode.window.showQuickPick(projects.map(project => ({
        label: `${project.folder.name}: ${path.relative(project.folder.uri.fsPath, project.cwd) || '.'}`,
        description: project.cwd, project
    })), { placeHolder: 'Select the GBL application main package' });
    if (!choice) { throw new vscode.CancellationError(); }
    return choice.project;
}

function showCliStatus(executable: string) {
    statusBar.text = '$(check) GBL';
    statusBar.tooltip = `Run the GBL application with ${executable}`;
    statusBar.command = 'gbl.run';
}

async function detectProject() {
    const request = ++detection;
    statusBar.hide();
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
        const project = file && vscode.window.activeTextEditor?.document.languageId === 'go' ? owningProject(projects, file) : projects[0];
        if (!project) { return; }
        statusBar.show();
        await vscode.commands.executeCommand('setContext', 'gbl:isGblProject', true);
        if (disposed || request !== detection) { return; }
        statusBar.text = '$(loading~spin) GBL: Checking CLI';
        const executable = await resolveCli(project);
        if (disposed || request !== detection) { return; }
        showCliStatus(executable);
    } catch (error) {
        if (disposed || request !== detection) { return; }
        statusBar.text = '$(error) GBL: Setup failed';
        statusBar.tooltip = error instanceof Error ? error.message : String(error);
    }
}

async function refresh(files?: vscode.Uri[]) {
    void detectProject();
    try {
        for (const project of await allProjects()) {
            if (!files || files.some(file => within(project.cwd, file.fsPath))) { scheduleCheck(project); }
        }
    } catch (error) {
        if (!disposed && !(error instanceof vscode.CancellationError)) { output.appendLine(String(error)); }
    }
}

// Saving a file can notify both the editor and the file-system watcher.
// Invalidate discovery immediately and refresh once for the whole burst.
function changed(uri: vscode.Uri) {
    if (disposed || !vscode.workspace.isTrusted || uri.scheme !== 'file') { return; }
    if (!uri.fsPath.endsWith('.go') && !moduleFile.test(path.basename(uri.fsPath))) { return; }
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (folder) { discoveries.delete(folder.uri.toString()); }
    changedFiles.set(uri.toString(), uri);
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
        const files = [...changedFiles.values()];
        changedFiles.clear();
        if (files.some(file => moduleFile.test(path.basename(file.fsPath)))) {
            invalidate();
            void refresh();
        } else {
            void refresh(files);
        }
    }, refreshDelayMs);
}

function scheduleCheck(project: Project) {
    clearTimeout(checkTimers.get(project.cwd));
    checks.get(project.cwd)?.cancel();
    checkTimers.set(project.cwd, setTimeout(() => {
        checkTimers.delete(project.cwd);
        void checkRoutes(project);
    }, routeCheckDelayMs));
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
    if (!within(cwd, uri.fsPath)) { return undefined; }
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
    clearTimeout(checkTimers.get(project.cwd));
    checkTimers.delete(project.cwd);
    checks.get(project.cwd)?.cancel();
    const source = new vscode.CancellationTokenSource();
    checks.set(project.cwd, source);
    const entries = new Map<string, vscode.Diagnostic[]>();
    try {
        await cli(project, ['test-source'], { token: source.token, quiet: true, onStdout: () => {} });
        if (notify) { void vscode.window.showInformationMessage('GBL annotations passed. The application checks route conflicts at startup.'); }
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
            const directive = directivePattern.exec(token[0]);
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
    const text = document.getText();
    let comment = false;
    for (const token of text.matchAll(goCommentsAndLiterals)) {
        if (token.index === slash && token[0].startsWith('//')) { comment = true; break; }
        if (token.index! > slash) { break; }
    }
    if (!comment) { return undefined; }
    const after = text.slice(document.offsetAt(document.lineAt(position.line).range.end));
    const next = after.replace(/^(?:\s*\/\/[^\n]*|\s*\/\*[\s\S]*?\*\/)*/, '').trimStart();
    const names = suggestions(text.slice(0, slash), next);
    const end = position.character + (/^[A-Za-z]*/.exec(line.slice(position.character))?.[0].length ?? 0);
    const range = new vscode.Range(position.line, position.character - prefix[1].length, position.line, end);
    return { prefix: prefix[1], names, range, hasArguments: /^\s*\(/.test(line.slice(end)) };
}

function annotationItems(document: vscode.TextDocument, position: vscode.Position): vscode.CompletionItem[] {
    const context = annotationContext(document, position);
    if (!context) { return []; }
    return context.names.filter(({ name }) => name.toLowerCase().startsWith(context.prefix.toLowerCase())).map(({ name, value, detail, snippet }, index) => {
        const item = new vscode.CompletionItem(`@${name}`, vscode.CompletionItemKind.Keyword);
        item.filterText = name;
        item.sortText = String(index).padStart(2, '0');
        item.range = context.range;
        item.detail = detail;
        const template = snippet ?? (value ? `${name}("\${1:${value}}")` : undefined);
        item.insertText = context.hasArguments || !template ? name : new vscode.SnippetString(template);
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
    if (!within(project.moduleRoot, program)) { throw new Error('GBL debug program must be a package directory inside the application module.'); }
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
        type: 'go', request: 'launch', name: launchName(project, testing ? 'Test' : 'Debug', packageDir),
        mode: testing ? 'test' : 'debug', program: packageDir, __gblProgram: packageDir,
        args: testing && filter ? ['-test.run', filter] : [], __gbl: true
    });
}
