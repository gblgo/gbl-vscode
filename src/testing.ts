import * as vscode from 'vscode';
import * as path from 'path';

export interface Project {
    folder: vscode.WorkspaceFolder;
    cwd: string;
    moduleRoot: string;
    buildFlags: string[];
}

export interface ProcessOptions {
    token?: vscode.CancellationToken;
    onStdout?: (text: string) => void;
    quiet?: boolean;
    env?: NodeJS.ProcessEnv;
}

export interface TestingHost {
    projects(): Promise<Project[]>;
    initialize(project: Project): Promise<void>;
    cli(project: Project, args: string[], options?: ProcessOptions): Promise<string>;
    go(project: Project, args: string[], options?: ProcessOptions): Promise<string>;
    debug(project: Project, packageDir: string, filter?: string, token?: vscode.CancellationToken): Promise<boolean>;
    report(error: unknown): void;
}

/** Go splits -run on ungrouped slashes and alternations, not just one regexp. */
export function escapeGoTestFilter(name: string): string {
    return name.split('/').map(part => `^${part.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}$`).join('/');
}

interface GoPackage {
    Dir?: string;
    ImportPath?: string;
    Name?: string;
    TestGoFiles?: string[];
    XTestGoFiles?: string[];
    Error?: { Err?: string; Pos?: string };
}

interface Root {
    kind: 'root';
    item: vscode.TestItem;
    project: Project;
    packages: Map<string, Package>;
    loaded: boolean;
}

interface Package {
    kind: 'package';
    item: vscode.TestItem;
    root: Root;
    dir: string;
    importPath: string;
    files: string[];
    listError?: string;
    loaded: boolean;
    revision: number;
    loading?: Promise<void>;
    sources: Map<string, string>;
}

interface TestCase {
    kind: 'case';
    item: vscode.TestItem;
    pkg: Package;
    name: string;
}

type Node = Root | Package | TestCase;
type State = 'queued' | 'started' | 'passed' | 'failed' | 'skipped' | 'errored';

interface Plan {
    pkg: Package;
    names: Set<string>;
    packageSelected: boolean;
    states: Map<vscode.TestItem, State>;
}

interface GoEvent {
    Action: string;
    Package?: string;
    Test?: string;
    Output?: string;
    Elapsed?: number;
}

function keyPath(value: string): string {
    const resolved = path.resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function within(directory: string, file: string): boolean {
    const relative = path.relative(keyPath(directory), keyPath(file));
    return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

function message(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function checkCancellation(token: vscode.CancellationToken): void {
    if (token.isCancellationRequested) {
        throw new vscode.CancellationError();
    }
}

function cancelled(error: unknown, token: vscode.CancellationToken): boolean {
    return token.isCancellationRequested || error instanceof vscode.CancellationError;
}

function packageObjects(text: string): GoPackage[] {
    const result: GoPackage[] = [];
    let start = -1;
    let depth = 0;
    let quoted = false;
    let escaped = false;
    for (let i = 0; i < text.length; i++) {
        const char = text[i];
        if (start < 0) {
            if (char === '{') {
                start = i;
                depth = 1;
            } else if (!/\s/.test(char)) {
                throw new Error('Unexpected output from go list -json.');
            }
        } else if (quoted) {
            if (escaped) {
                escaped = false;
            } else if (char === '\\') {
                escaped = true;
            } else if (char === '"') {
                quoted = false;
            }
        } else if (char === '"') {
            quoted = true;
        } else if (char === '{') {
            depth++;
        } else if (char === '}' && --depth === 0) {
            result.push(JSON.parse(text.slice(start, i + 1)) as GoPackage);
            start = -1;
        }
    }
    if (start >= 0) {
        throw new Error('Incomplete output from go list -json.');
    }
    return result;
}

function maskGo(text: string): string {
    const masked = text.split('');
    const hide = (index: number) => {
        if (text[index] !== '\n' && text[index] !== '\r') {
            masked[index] = ' ';
        }
    };
    for (let i = 0; i < text.length;) {
        const char = text[i];
        if (char === '/' && text[i + 1] === '/') {
            while (i < text.length && text[i] !== '\n') {
                hide(i++);
            }
        } else if (char === '/' && text[i + 1] === '*') {
            hide(i++);
            hide(i++);
            while (i < text.length) {
                if (text[i] === '*' && text[i + 1] === '/') {
                    hide(i++);
                    hide(i++);
                    break;
                }
                hide(i++);
            }
        } else if (char === '"' || char === "'" || char === '`') {
            const quote = char;
            hide(i++);
            while (i < text.length) {
                const current = text[i];
                hide(i++);
                if (current === quote) {
                    break;
                }
                if (current === '\\' && quote !== '`' && i < text.length) {
                    hide(i++);
                }
            }
        } else {
            i++;
        }
    }
    return masked.join('');
}

function testFunctions(text: string): { name: string; range: vscode.Range }[] {
    const masked = maskGo(text);
    const pattern = /\bfunc\s+(Test[\p{L}\p{Nd}_]*)\s*\(/gu;
    const lineStarts = [0];
    for (let i = 0; i < text.length; i++) {
        if (text[i] === '\n') {
            lineStarts.push(i + 1);
        }
    }
    const position = (offset: number): vscode.Position => {
        let low = 0;
        let high = lineStarts.length;
        while (low + 1 < high) {
            const middle = (low + high) >>> 1;
            if (lineStarts[middle] <= offset) {
                low = middle;
            } else {
                high = middle;
            }
        }
        return new vscode.Position(low, offset - lineStarts[low]);
    };
    const result: { name: string; range: vscode.Range }[] = [];
    let cursor = 0;
    let depth = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(masked))) {
        for (; cursor < match.index; cursor++) {
            if (masked[cursor] === '{') {
                depth++;
            } else if (masked[cursor] === '}') {
                depth--;
            }
        }
        const name = match[1];
        if (depth !== 0 || name === 'TestMain' || /^\p{Ll}/u.test(name.slice(4))) {
            continue;
        }
        const start = match.index + match[0].indexOf(name);
        result.push({ name, range: new vscode.Range(position(start), position(start + name.length)) });
    }
    return result;
}

export function registerTesting(context: vscode.ExtensionContext, host: TestingHost): void {
    const controller = vscode.tests.createTestController('gbl.tests', 'GBL');
    const roots = new Map<string, Root>();
    const nodes = new WeakMap<vscode.TestItem, Node>();
    const lifetime = new vscode.CancellationTokenSource();
    const active = new Set<vscode.CancellationTokenSource>();
    const changedFiles = new Map<string, vscode.Uri>();
    let disposed = false;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    let refreshQueue: Promise<void> = Promise.resolve();
    let debugQueue: Promise<void> = Promise.resolve();

    const operation = (...tokens: vscode.CancellationToken[]) => {
        const source = new vscode.CancellationTokenSource();
        active.add(source);
        const subscriptions = [lifetime.token, ...tokens].map(token => {
            if (token.isCancellationRequested) {
                source.cancel();
            }
            return token.onCancellationRequested(() => source.cancel());
        });
        return {
            token: source.token,
            dispose: () => {
                subscriptions.forEach(subscription => subscription.dispose());
                active.delete(source);
                source.dispose();
            }
        };
    };

    const caseId = (pkg: Package, name: string) => `${pkg.item.id}/test:${encodeURIComponent(name)}`;

    async function loadTests(pkg: Package, token: vscode.CancellationToken): Promise<void> {
        checkCancellation(token);
        if (pkg.loading) {
            await pkg.loading;
            checkCancellation(token);
            if (pkg.loaded) {
                return;
            }
        }
        const revision = pkg.revision;
        const loading = (async () => {
            const items: vscode.TestItem[] = [];
            const sources = new Map<string, string>();
            const errors: string[] = [];
            const seen = new Set<string>();
            for (const filename of pkg.files) {
                checkCancellation(token);
                const filenamePath = path.resolve(pkg.dir, filename);
                if (!within(pkg.dir, filenamePath) || path.dirname(keyPath(filenamePath)) !== keyPath(pkg.dir)) {
                    continue;
                }
                const uri = vscode.Uri.file(filenamePath);
                try {
                    const document = vscode.workspace.textDocuments.find(open =>
                        open.uri.scheme === uri.scheme && keyPath(open.uri.fsPath) === keyPath(uri.fsPath));
                    const text = document ? document.getText() : Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
                    checkCancellation(token);
                    sources.set(uri.toString(), text);
                    for (const test of testFunctions(text)) {
                        const id = caseId(pkg, test.name);
                        if (seen.has(id)) {
                            continue;
                        }
                        seen.add(id);
                        const old = pkg.item.children.get(id);
                        const item = old?.uri?.toString() === uri.toString()
                            ? old : controller.createTestItem(id, test.name, uri);
                        item.range = test.range;
                        item.error = undefined;
                        if (pkg.sources.get(uri.toString()) !== text) {
                            item.children.replace([]);
                        }
                        nodes.set(item, { kind: 'case', item, pkg, name: test.name });
                        items.push(item);
                    }
                } catch (error) {
                    if (cancelled(error, token)) {
                        throw error;
                    }
                    errors.push(`${filename}: ${message(error)}`);
                }
            }
            checkCancellation(token);
            if (disposed || revision !== pkg.revision) {
                return;
            }
            pkg.item.children.replace(items);
            pkg.item.error = [pkg.listError, ...errors].filter(Boolean).join('\n') || undefined;
            pkg.sources = sources;
            pkg.loaded = true;
        })();
        pkg.loading = loading;
        try {
            await loading;
        } finally {
            if (pkg.loading === loading) {
                pkg.loading = undefined;
            }
        }
    }

    async function refreshRoot(root: Root, token: vscode.CancellationToken): Promise<void> {
        checkCancellation(token);
        root.item.busy = true;
        try {
            const output = await host.go(root.project,
                ['list', '-e', '-json=Dir,ImportPath,Name,TestGoFiles,XTestGoFiles,Error', './...'],
                { token, quiet: true });
            checkCancellation(token);
            const packages = new Map<string, Package>();
            const reload: Package[] = [];
            for (const entry of packageObjects(output)) {
                if (!entry.Dir || !within(root.project.cwd, entry.Dir)) {
                    continue;
                }
                const owner = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(entry.Dir));
                if (owner && owner.uri.toString() !== root.project.folder.uri.toString()) {
                    continue;
                }
                const files = [...new Set([...(entry.TestGoFiles ?? []), ...(entry.XTestGoFiles ?? [])])];
                if (files.length === 0) {
                    continue;
                }
                const dir = path.resolve(entry.Dir);
                const importPath = entry.ImportPath || (keyPath(dir) === keyPath(root.project.cwd)
                    ? '.' : `./${path.relative(root.project.cwd, dir).split(path.sep).join('/')}`);
                const id = `${root.item.id}/package:${encodeURIComponent(keyPath(dir))}:${encodeURIComponent(importPath)}`;
                let pkg = root.packages.get(id);
                if (!pkg) {
                    const label = path.relative(root.project.cwd, dir).split(path.sep).join('/') || '.';
                    const item = controller.createTestItem(id, label, vscode.Uri.file(dir));
                    item.description = importPath;
                    item.canResolveChildren = true;
                    pkg = { kind: 'package', item, root, dir, importPath, files, loaded: false,
                        revision: 0, sources: new Map() };
                    nodes.set(item, pkg);
                } else {
                    if (pkg.loaded || pkg.loading) {
                        reload.push(pkg);
                    }
                    pkg.revision++;
                    pkg.loaded = false;
                    pkg.files = files;
                }
                pkg.listError = entry.Error ? [entry.Error.Pos, entry.Error.Err].filter(Boolean).join(': ') : undefined;
                pkg.item.error = pkg.listError;
                packages.set(id, pkg);
            }
            checkCancellation(token);
            if (disposed) {
                return;
            }
            for (const [id, old] of root.packages) {
                if (!packages.has(id)) {
                    old.revision++;
                }
            }
            root.packages = packages;
            root.item.children.replace([...packages.values()].map(pkg => pkg.item));
            root.item.error = undefined;
            root.loaded = true;
            for (const pkg of reload) {
                await loadTests(pkg, token);
            }
        } catch (error) {
            if (!cancelled(error, token) && !disposed) {
                root.item.error = message(error);
                root.loaded = false;
            }
            throw error;
        } finally {
            root.item.busy = false;
        }
    }

    function affects(project: Project, uri: vscode.Uri): boolean {
        if (uri.scheme !== project.folder.uri.scheme) {
            return false;
        }
        if (within(project.cwd, uri.fsPath)) {
            const owner = vscode.workspace.getWorkspaceFolder(uri);
            return !owner || owner.uri.toString() === project.folder.uri.toString();
        }
        const name = path.basename(uri.fsPath);
        if (name === 'go.mod' || name === 'go.sum') {
            return keyPath(path.dirname(uri.fsPath)) === keyPath(project.moduleRoot);
        }
        return (name === 'go.work' || name === 'go.work.sum') && within(path.dirname(uri.fsPath), project.cwd);
    }

    function refresh(token?: vscode.CancellationToken, files?: vscode.Uri[]): Promise<void> {
        const pending = refreshQueue.then(async () => {
            const op = operation(...(token ? [token] : []));
            try {
                checkCancellation(op.token);
                if (!vscode.workspace.isTrusted) {
                    roots.clear();
                    controller.items.replace([]);
                    return;
                }
                const projects = await host.projects();
                checkCancellation(op.token);
                const current = new Set<string>();
                for (const project of projects) {
                    if (!within(project.folder.uri.fsPath, project.cwd)) {
                        continue;
                    }
                    const id = `project:${project.folder.uri.toString()}:${encodeURIComponent(keyPath(project.cwd))}:${encodeURIComponent(keyPath(project.moduleRoot))}`;
                    current.add(id);
                    let root = roots.get(id);
                    const flagsChanged = root && JSON.stringify(root.project.buildFlags) !== JSON.stringify(project.buildFlags);
                    if (!root) {
                        const suffix = path.relative(project.folder.uri.fsPath, project.cwd);
                        const item = controller.createTestItem(id, suffix ? `${project.folder.name}: ${suffix}` : project.folder.name,
                            vscode.Uri.file(project.cwd));
                        item.description = project.cwd;
                        item.canResolveChildren = true;
                        root = { kind: 'root', item, project, packages: new Map(), loaded: false };
                        roots.set(id, root);
                        nodes.set(item, root);
                        controller.items.add(item);
                    }
                    root.project = project;
                    if (!files || !root.loaded || flagsChanged || files.some(uri => affects(project, uri))) {
                        controller.invalidateTestResults(root.item);
                        try {
                            await refreshRoot(root, op.token);
                        } catch (error) {
                            if (cancelled(error, op.token)) {
                                throw error;
                            }
                            host.report(error);
                        }
                    }
                }
                for (const [id, root] of roots) {
                    if (!current.has(id)) {
                        root.packages.forEach(pkg => pkg.revision++);
                        roots.delete(id);
                        controller.items.delete(id);
                    }
                }
            } finally {
                op.dispose();
            }
        });
        refreshQueue = pending.catch(() => undefined);
        return pending;
    }

    const reportUnlessCancelled = (error: unknown) => {
        if (!disposed && !(error instanceof vscode.CancellationError)) {
            host.report(error);
        }
    };

    controller.resolveHandler = async item => {
        if (!item) {
            await refresh().catch(reportUnlessCancelled);
            return;
        }
        if (!vscode.workspace.isTrusted) {
            return;
        }
        const op = operation();
        try {
            await refreshQueue;
            checkCancellation(op.token);
            const node = nodes.get(item);
            if (node?.kind === 'root' && !node.loaded) {
                await refreshRoot(node, op.token);
            } else if (node?.kind === 'package' && !node.loaded) {
                await loadTests(node, op.token);
            }
        } catch (error) {
            reportUnlessCancelled(error);
        } finally {
            op.dispose();
        }
    };
    controller.refreshHandler = token => refresh(token).catch(reportUnlessCancelled);

    function ensureCase(pkg: Package, name: string): vscode.TestItem {
        let collection = pkg.item.children;
        let parent: vscode.TestItem | undefined;
        let full = '';
        for (const part of name.split('/')) {
            full = parent ? `${full}/${part}` : part;
            const id = caseId(pkg, full);
            let item = collection.get(id);
            if (!item) {
                item = controller.createTestItem(id, part, parent?.uri);
                item.range = parent?.range;
                nodes.set(item, { kind: 'case', item, pkg, name: full });
                collection.add(item);
            }
            parent = item;
            collection = item.children;
        }
        return parent!;
    }

    async function plansFor(request: vscode.TestRunRequest, token: vscode.CancellationToken): Promise<Plan[]> {
        if (!request.include || roots.size === 0) {
            await refresh(token);
        } else {
            await refreshQueue;
        }
        checkCancellation(token);
        const include = request.include ?? [...roots.values()].map(root => root.item);
        const includeIds = new Set(include.map(item => item.id));
        const excludedIds = new Set((request.exclude ?? []).map(item => item.id));
        // Metadata preserves ancestry even if a refresh removed a requested subtest.
        const ancestry = (item: vscode.TestItem): string[] => {
            const node = nodes.get(item);
            if (node?.kind === 'root') {
                return [];
            }
            if (node?.kind === 'package') {
                return [node.root.item.id];
            }
            if (node?.kind === 'case') {
                const parts = node.name.split('/');
                const ids = [node.pkg.root.item.id, node.pkg.item.id];
                for (let i = 1; i < parts.length; i++) {
                    ids.push(caseId(node.pkg, parts.slice(0, i).join('/')));
                }
                return ids;
            }
            const ids: string[] = [];
            for (let parent = item.parent; parent; parent = parent.parent) {
                ids.push(parent.id);
            }
            return ids;
        };
        const excludedParents = new Set((request.exclude ?? []).flatMap(ancestry));
        const excluded = (item: vscode.TestItem): boolean =>
            excludedIds.has(item.id) || ancestry(item).some(id => excludedIds.has(id));
        const result = new Map<Package, Plan>();
        const planFor = (pkg: Package) => {
            let plan = result.get(pkg);
            if (!plan) {
                plan = { pkg, names: new Set(), packageSelected: false, states: new Map() };
                result.set(pkg, plan);
            }
            return plan;
        };
        const remember = (plan: Plan, item: vscode.TestItem) => {
            if (excluded(item)) {
                return;
            }
            plan.states.set(item, 'queued');
            item.children.forEach(child => remember(plan, child));
        };
        const visit = async (item: vscode.TestItem): Promise<void> => {
            checkCancellation(token);
            if (excluded(item)) {
                return;
            }
            const node = nodes.get(item);
            if (!node) {
                return;
            }
            if (node.kind === 'root') {
                if (!node.loaded) {
                    await refreshRoot(node, token);
                }
                for (const pkg of node.packages.values()) {
                    await visit(pkg.item);
                }
            } else if (node.kind === 'package') {
                if (!node.loaded) {
                    await loadTests(node, token);
                }
                const plan = planFor(node);
                plan.packageSelected = true;
                for (const [, child] of node.item.children) {
                    await visit(child);
                }
            } else {
                // A parent filter would also execute excluded children.
                if (excludedParents.has(item.id)) {
                    for (const [, child] of item.children) {
                        await visit(child);
                    }
                } else {
                    const plan = planFor(node.pkg);
                    plan.names.add(node.name);
                    remember(plan, ensureCase(node.pkg, node.name));
                }
            }
        };
        for (const item of include) {
            if (!ancestry(item).some(id => includeIds.has(id))) {
                await visit(item);
            }
        }
        return [...result.values()];
    }

    function enqueue(plan: Plan, run: vscode.TestRun): void {
        if (plan.packageSelected) {
            plan.states.set(plan.pkg.item, 'queued');
        }
        plan.states.forEach((_state, item) => run.enqueued(item));
    }

    function finishPending(plan: Plan, run: vscode.TestRun, error?: string): void {
        plan.states.forEach((state, item) => {
            if (state === 'queued' || state === 'started') {
                if (error) {
                    run.errored(item, new vscode.TestMessage(error));
                    plan.states.set(item, 'errored');
                } else {
                    run.skipped(item);
                    plan.states.set(item, 'skipped');
                }
            }
        });
    }

    const filterFor = (plan: Plan) => [...plan.names].map(escapeGoTestFilter).join('|') || '^$';
    const accepts = (plan: Plan, name: string) => [...plan.names].some(selected => name === selected || name.startsWith(`${selected}/`));
    const outputFor = (run: vscode.TestRun, text: string, item?: vscode.TestItem) => {
        const location = item?.uri && item.range ? new vscode.Location(item.uri, item.range) : undefined;
        run.appendOutput(text.replace(/\r?\n/g, '\r\n'), location, item);
    };

    async function runPackage(plan: Plan, run: vscode.TestRun, token: vscode.CancellationToken): Promise<void> {
        let buffer = '';
        let received = 0;
        let diagnostics = '';
        const testOutput = new Map<string, string>();
        let failureObserved = false;
        let testFailure = false;
        let packageVerdict: GoEvent | undefined;
        let processError: unknown;
        const trackPackage = plan.packageSelected ? plan.pkg.item : undefined;
        const append = (text: string, item?: vscode.TestItem) => {
            outputFor(run, text, item ?? trackPackage);
            diagnostics = (diagnostics + text).slice(-16384);
        };
        const line = (text: string) => {
            if (!text.trim()) {
                return;
            }
            let event: GoEvent;
            try {
                event = JSON.parse(text) as GoEvent;
                if (!event || typeof event.Action !== 'string') {
                    throw new Error('Not a Go test event');
                }
            } catch {
                append(`${text}\n`);
                return;
            }
            if (event.Action === 'fail') {
                failureObserved = true;
            }
            if (event.Package && event.Package !== plan.pkg.importPath) {
                if (event.Output) {
                    append(event.Output);
                }
                return;
            }
            if (!event.Test) {
                if (event.Output) {
                    append(event.Output);
                }
                if (event.Action === 'start' && trackPackage && plan.states.get(trackPackage) === 'queued') {
                    run.started(trackPackage);
                    plan.states.set(trackPackage, 'started');
                }
                if (event.Action === 'pass' || event.Action === 'fail' || event.Action === 'skip') {
                    packageVerdict = event;
                }
                return;
            }
            if (!accepts(plan, event.Test)) {
                if (event.Output) {
                    append(event.Output);
                }
                return;
            }
            const item = ensureCase(plan.pkg, event.Test);
            if (!plan.states.has(item)) {
                const previous = [...plan.states].find(([tracked]) => tracked.id === item.id);
                if (previous) {
                    // A refresh can replace a live item without changing its test ID.
                    plan.states.delete(previous[0]);
                    plan.states.set(item, previous[1]);
                } else {
                    plan.states.set(item, 'queued');
                    run.enqueued(item);
                }
            }
            if (event.Output) {
                testOutput.set(event.Test, ((testOutput.get(event.Test) ?? '') + event.Output).slice(-16384));
                append(event.Output, item);
            }
            const state = plan.states.get(item)!;
            // Internal and external tests can emit the same test name more than once.
            if (state !== 'queued' && state !== 'started' &&
                !(event.Action === 'fail' && (state === 'passed' || state === 'skipped'))) {
                return;
            }
            const duration = typeof event.Elapsed === 'number' ? event.Elapsed * 1000 : undefined;
            if (event.Action === 'run') {
                if (state === 'queued') {
                    run.started(item);
                    plan.states.set(item, 'started');
                }
            } else if (event.Action === 'pass') {
                // A cached/missing event stream is not proof a selected test ran.
                if (state === 'started') {
                    run.passed(item, duration);
                    plan.states.set(item, 'passed');
                }
            } else if (event.Action === 'fail') {
                testFailure = true;
                run.failed(item, new vscode.TestMessage(testOutput.get(event.Test)?.trim() || `${event.Test} failed.`), duration);
                plan.states.set(item, 'failed');
            } else if (event.Action === 'skip') {
                run.skipped(item);
                plan.states.set(item, 'skipped');
            }
        };
        const consume = (chunk: string) => {
            if (disposed) {
                return;
            }
            received += chunk.length;
            buffer += chunk;
            let newline: number;
            while ((newline = buffer.indexOf('\n')) >= 0) {
                line(buffer.slice(0, newline).replace(/\r$/, ''));
                buffer = buffer.slice(newline + 1);
            }
        };
        try {
            checkCancellation(token);
            await host.initialize(plan.pkg.root.project);
            checkCancellation(token);
            const stdout = await host.cli(plan.pkg.root.project,
                ['test', '-json', '-count=1', '-run', filterFor(plan), plan.pkg.importPath],
                { token, onStdout: consume, quiet: true });
            // Hosts normally stream all output, but also support a non-streaming implementation.
            if (stdout.length > received) {
                consume(stdout.slice(received));
            }
        } catch (error) {
            processError = error;
        } finally {
            if (buffer && !disposed) {
                line(buffer.replace(/\r$/, ''));
            }
        }
        if (token.isCancellationRequested || processError instanceof vscode.CancellationError) {
            finishPending(plan, run);
            return;
        }
        const failure = failureObserved || processError !== undefined;
        const detail = diagnostics.trim() || (processError !== undefined ? message(processError) : `${plan.pkg.importPath} failed.`);
        if (trackPackage && (plan.states.get(trackPackage) === 'queued' || plan.states.get(trackPackage) === 'started')) {
            const duration = typeof packageVerdict?.Elapsed === 'number' ? packageVerdict.Elapsed * 1000 : undefined;
            if (failure) {
                if (testFailure) {
                    run.failed(trackPackage, new vscode.TestMessage(detail), duration);
                    plan.states.set(trackPackage, 'failed');
                } else {
                    run.errored(trackPackage, new vscode.TestMessage(detail), duration);
                    plan.states.set(trackPackage, 'errored');
                }
            } else if (packageVerdict?.Action === 'pass') {
                run.passed(trackPackage, duration);
                plan.states.set(trackPackage, 'passed');
            }
        }
        finishPending(plan, run, failure ? detail : undefined);
        if (processError !== undefined && !failureObserved) {
            host.report(processError);
        }
    }

    async function debugPackage(plan: Plan, run: vscode.TestRun, token: vscode.CancellationToken): Promise<void> {
        checkCancellation(token);
        await host.initialize(plan.pkg.root.project);
        checkCancellation(token);
        // Match the captured session ID rather than whichever session is active.
        const name = `GBL Debug Tests: ${plan.pkg.dir}`;
        let session: vscode.DebugSession | undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let settle!: () => void;
        let startupError: Error | undefined;
        const ended = new Promise<void>(resolve => { settle = resolve; });
        const started = () => plan.states.forEach((state, item) => {
            if (state === 'queued') {
                run.started(item);
                plan.states.set(item, 'started');
            }
        });
        const stop = () => {
            if (session) {
                void vscode.debug.stopDebugging(session).then(undefined, reportUnlessCancelled);
            }
            settle();
        };
        const listeners = [
            vscode.debug.onDidStartDebugSession(candidate => {
                const configuration = candidate.configuration;
                if (session || candidate.type !== 'go' || configuration.mode !== 'test'
                    || (candidate.name !== name && configuration.name !== name)) {
                    return;
                }
                if (typeof configuration.program === 'string' && path.isAbsolute(configuration.program)
                    && keyPath(configuration.program) !== keyPath(plan.pkg.dir)) {
                    return;
                }
                session = candidate;
                if (timer) {
                    clearTimeout(timer);
                    timer = undefined;
                }
                started();
                if (token.isCancellationRequested) {
                    stop();
                }
            }),
            vscode.debug.onDidTerminateDebugSession(candidate => {
                if (candidate.id === session?.id) {
                    settle();
                }
            }),
            token.onCancellationRequested(stop)
        ];
        try {
            const launched = await host.debug(plan.pkg.root.project, plan.pkg.dir, filterFor(plan), token);
            checkCancellation(token);
            if (!launched) {
                throw new Error(`Go debugging did not start for ${plan.pkg.dir}.`);
            }
            if (!session) {
                timer = setTimeout(() => {
                    startupError = new Error(`No matching Go test debug session started for ${plan.pkg.dir}.`);
                    settle();
                }, 15000);
            }
            await ended;
            checkCancellation(token);
            if (startupError) {
                throw startupError;
            }
            // Debug adapter termination is not a Go test verdict.
            finishPending(plan, run);
        } finally {
            if (timer) {
                clearTimeout(timer);
            }
            listeners.forEach(listener => listener.dispose());
        }
    }

    async function execute(request: vscode.TestRunRequest, token: vscode.CancellationToken, debug: boolean): Promise<void> {
        if (!vscode.workspace.isTrusted) {
            host.report(new Error('Trust this workspace before running or debugging GBL tests.'));
            return;
        }
        if (!(await vscode.workspace.saveAll(false))) { return; }
        const run = controller.createTestRun(request, debug ? 'GBL Debug Tests' : 'GBL Tests');
        const op = operation(token, run.token);
        let plans: Plan[] = [];
        try {
            checkCancellation(op.token);
            plans = await plansFor(request, op.token);
            plans.forEach(plan => enqueue(plan, run));
            for (const plan of plans) {
                checkCancellation(op.token);
                if (plan.names.size === 0 && plan.pkg.item.children.size > 0) {
                    finishPending(plan, run);
                    continue;
                }
                try {
                    if (debug) {
                        await debugPackage(plan, run, op.token);
                    } else {
                        await runPackage(plan, run, op.token);
                    }
                } catch (error) {
                    if (cancelled(error, op.token)) {
                        throw error;
                    }
                    finishPending(plan, run, message(error));
                    host.report(error);
                }
            }
        } catch (error) {
            plans.forEach(plan => finishPending(plan, run, cancelled(error, op.token) ? undefined : message(error)));
            if (!cancelled(error, op.token)) {
                host.report(error);
            }
        } finally {
            plans.forEach(plan => finishPending(plan, run));
            op.dispose();
            run.end();
        }
    }

    controller.createRunProfile('Run', vscode.TestRunProfileKind.Run,
        (request, token) => execute(request, token, false), true);
    controller.createRunProfile('Debug', vscode.TestRunProfileKind.Debug, (request, token) => {
        const pending = debugQueue.then(() => execute(request, token, true));
        debugQueue = pending.catch(() => undefined);
        return pending;
    }, true);

    const scheduleRefresh = (uri: vscode.Uri) => {
        if (disposed) {
            return;
        }
        changedFiles.set(uri.toString(), uri);
        if (refreshTimer) {
            clearTimeout(refreshTimer);
        }
        refreshTimer = setTimeout(() => {
            refreshTimer = undefined;
            const files = [...changedFiles.values()];
            changedFiles.clear();
            void refresh(undefined, files).catch(reportUnlessCancelled);
        }, 200);
    };
    const watcher = vscode.workspace.createFileSystemWatcher('**/{*.go,go.mod,go.sum,go.work,go.work.sum}');
    context.subscriptions.push(
        watcher,
        watcher.onDidChange(scheduleRefresh),
        watcher.onDidCreate(scheduleRefresh),
        watcher.onDidDelete(scheduleRefresh),
        vscode.workspace.onDidSaveTextDocument(document => {
            if (document.uri.fsPath.endsWith('.go') || /^(go\.mod|go\.sum|go\.work|go\.work\.sum)$/.test(path.basename(document.uri.fsPath))) {
                scheduleRefresh(document.uri);
            }
        }),
        vscode.workspace.onDidChangeWorkspaceFolders(() => {
            active.forEach(source => source.cancel());
            void refresh().catch(reportUnlessCancelled);
        }),
        vscode.workspace.onDidChangeConfiguration(event => {
            if (event.affectsConfiguration('gbl')) {
                active.forEach(source => source.cancel());
                void refresh().catch(reportUnlessCancelled);
            }
        }),
        vscode.workspace.onDidGrantWorkspaceTrust(() => { void refresh().catch(reportUnlessCancelled); }),
        new vscode.Disposable(() => {
            disposed = true;
            if (refreshTimer) {
                clearTimeout(refreshTimer);
            }
            changedFiles.clear();
            lifetime.cancel();
            active.forEach(source => source.cancel());
            lifetime.dispose();
            roots.clear();
            controller.dispose();
        })
    );
}
