import * as path from 'path';
import * as vscode from 'vscode';
import { randomUUID } from 'crypto';
import { keyPath, Project, within } from './go';
import { launchName } from './launchers';

type Discover = (folder: vscode.WorkspaceFolder, directory: string) => Promise<Project[]>;
type Prepare = (project: Project, config: vscode.DebugConfiguration, token: vscode.CancellationToken) => Promise<vscode.DebugConfiguration>;

// Search nested modules only on an explicit group launch. The existing single
// application preference still applies to normal run, debug and test actions.
async function services(discover: Discover, output: vscode.OutputChannel, token: vscode.CancellationToken) {
    const projects = new Map<string, Project>();
    const visited = new Set<string>();
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
        if (folder.uri.scheme !== 'file') { continue; }
        const files = await vscode.workspace.findFiles(new vscode.RelativePattern(folder, '**/go.mod'),
            '**/{vendor,node_modules,.git,.idea,.vscode,testdata}/**', undefined, token);
        const roots = new Set(files.map(f => path.dirname(f.fsPath)));
        if (!roots.size) { roots.add(folder.uri.fsPath); }
        for (const root of roots) {
            if (token.isCancellationRequested) { throw new vscode.CancellationError(); }
            if (!within(folder.uri.fsPath, root) || visited.has(keyPath(root))) { continue; }
            visited.add(keyPath(root));
            try {
                for (const project of await discover(folder, root)) {
                    projects.set(keyPath(project.cwd), project);
                }
            } catch (error) {
                if (error instanceof vscode.CancellationError) { throw error; }
                output.appendLine(`GBL skipped ${root}: ${error}`);
            }
        }
    }
    return [...projects.values()].sort((a, b) => a.cwd.localeCompare(b.cwd));
}

// Sessions are identified by this launch's nonce, never by name or Go type.
// An unrelated debug session must survive group shutdown or partial failure.
class ServiceGroup {
    readonly id = randomUUID();
    readonly sessions = new Map<string, vscode.DebugSession>();
    starting = true;
    stopped = false;

    async stop() {
        this.stopped = true;
        await Promise.allSettled([...this.sessions.values()].map(session => vscode.debug.stopDebugging(session)));
    }
}

export function registerServices(context: vscode.ExtensionContext, output: vscode.OutputChannel,
    discover: Discover, prepare: Prepare, report: (error: unknown) => void) {
    let group: ServiceGroup | undefined;
    let selecting = false;
    function select(value?: ServiceGroup) {
        group = value;
        void vscode.commands.executeCommand('setContext', 'gbl:debuggingServices', !!value);
    }
    context.subscriptions.push(
        vscode.debug.onDidStartDebugSession(session => {
            if (!group || session.configuration.__gblGroup !== group.id) { return; }
            group.sessions.set(session.id, session);
            if (group.stopped) { void vscode.debug.stopDebugging(session); }
        }),
        vscode.debug.onDidTerminateDebugSession(session => {
            if (!group?.sessions.delete(session.id)) { return; }
            if (group.starting) { void group.stop(); }
            else if (!group.sessions.size) { select(); }
        }),
        vscode.commands.registerCommand('gbl.stopServices', async () => {
            if (group) { await group.stop(); }
        }),
        vscode.commands.registerCommand('gbl.debugServices', async (_clicked?: vscode.Uri, selection?: vscode.Uri[]) => {
            if (group || selecting || !vscode.workspace.isTrusted) { return; }
            selecting = true;
            try {
                if (!(await vscode.workspace.saveAll(false))) { return; }
                const apps = await vscode.window.withProgress({
                    location: vscode.ProgressLocation.Notification, title: 'Finding GBL services', cancellable: true
                }, (_, token) => services(discover, output, token));
                if (apps.length < 2) { throw new Error('Open at least two GBL main packages. See the GBL output for discovery errors.'); }
                const previous = context.workspaceState.get<string[]>('gbl.services', []);
                const items = apps.map(project => ({
                    label: launchName(project, 'Debug'), description: project.cwd,
                    picked: previous.includes(keyPath(project.cwd)), project
                }));
                // Explorer selections are matched against verified main packages only.
                const paths = new Set(selection?.filter(uri => uri.scheme === 'file').map(uri => keyPath(uri.fsPath)));
                const chosen = paths.size > 1 ? items.filter(item => paths.has(keyPath(item.project.cwd))) :
                    await vscode.window.showQuickPick(items, {
                        canPickMany: true, placeHolder: 'Select at least two services with distinct listening ports'
                    });
                if (!chosen) { return; }
                if (paths.size > 1 && chosen.length !== paths.size) {
                    throw new Error('Each selected folder must contain a GBL main package.');
                }
                if (chosen.length < 2) { throw new Error('Select at least two services for joint debugging.'); }
                await context.workspaceState.update('gbl.services', chosen.map(item => keyPath(item.project.cwd)));
                const extension = vscode.extensions.getExtension('golang.Go');
                if (!extension) { throw new Error('Install golang.Go to debug GBL applications.'); }
                await extension.activate();
                const batch = new ServiceGroup();
                select(batch);
                try {
                    await vscode.window.withProgress({
                        location: vscode.ProgressLocation.Notification, title: 'Debugging GBL services', cancellable: true
                    }, async (progress, token) => {
                        // Resolve every overlay before starting the first process.
                        const configs = [];
                        for (const { project, label } of chosen) {
                            if (batch.stopped || token.isCancellationRequested) { throw new vscode.CancellationError(); }
                            progress.report({ message: label });
                            const config = await prepare(project, {
                                type: 'go', request: 'launch', mode: 'debug', name: label, program: project.cwd,
                                cwd: project.cwd, __gbl: true, __gblGroup: batch.id
                            }, token);
                            configs.push({ project, config });
                        }
                        for (const { project, config } of configs) {
                            if (batch.stopped || token.isCancellationRequested) { throw new vscode.CancellationError(); }
                            progress.report({ message: config.name });
                            if (!(await vscode.debug.startDebugging(project.folder, config))) {
                                throw new Error('Could not start ' + config.name);
                            }
                        }
                        if (batch.stopped || token.isCancellationRequested) { throw new vscode.CancellationError(); }
                    });
                } catch (error) {
                    await batch.stop();
                    throw error;
                } finally {
                    batch.starting = false;
                    if (!batch.sessions.size) { select(); }
                }
            } catch (error) { report(error); }
            finally { selecting = false; }
        })
    );
}
