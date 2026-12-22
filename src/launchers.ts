import * as path from 'path';
import type * as vscode from 'vscode';
import { framework, Project, within } from './go';

type Operation = 'Run' | 'Debug' | 'Test' | 'Build';

// A go.work file or an unrelated tool in the same module can also select GBL.
// Only advertise commands whose active dependency graph actually contains it.
export function applications(folder: vscode.WorkspaceFolder, root: string, buildFlags: string[],
    packages: Array<{ Name: string; Dir: string; Module?: { Dir: string }; Deps?: string[] }>): Project[] {
    return packages.filter(pkg => pkg.Name === 'main' && pkg.Dir && within(root, pkg.Dir) &&
        pkg.Deps?.includes(framework)).map(pkg => ({
        folder, cwd: pkg.Dir, moduleRoot: pkg.Module?.Dir ?? root, buildFlags
    }));
}

export function launchName(project: Project, operation: Operation, dir = project.cwd): string {
    const relative = path.relative(project.folder.uri.fsPath, dir).split(path.sep).join('/');
    return `gbl ${operation} ${project.folder.name}${relative ? ' (' + relative + ')' : ''}`;
}

// Use folder-relative paths when VS Code writes a launch.json for a project.
export function gblConfigurations(project: Project, portable = false): vscode.DebugConfiguration[] {
    const relative = path.relative(project.folder.uri.fsPath, project.cwd).split(path.sep).join('/');
    const program = portable ? ['${workspaceFolder}', relative].filter(Boolean).join('/') : project.cwd;
    return (['Run', 'Debug', 'Test'] as const).map(operation => ({
        type: 'go', request: 'launch', name: launchName(project, operation),
        mode: operation === 'Test' ? 'test' : 'debug', program, __gbl: true,
        ...(operation === 'Run' ? { noDebug: true } : {})
    }));
}

// The Go extension owns its initial configuration picker. Its dynamic picker
// can also offer plain Go entries without a GBL marker, CLI or injected flags.
export function plainConfigurations(folder: vscode.WorkspaceFolder, dir: string): vscode.DebugConfiguration[] {
    return (['Run', 'Debug', 'Test'] as const).map(operation => ({
        type: 'go', request: 'launch', name: `Go ${operation} ${folder.name}`,
        mode: operation === 'Test' ? 'test' : 'debug', program: dir,
        ...(operation === 'Run' ? { noDebug: true } : {})
    }));
}

export function owningProject(projects: Project[], program: string): Project | undefined {
    return projects.filter(project => within(project.cwd, program)).sort((a, b) => b.cwd.length - a.cwd.length)[0];
}

// A saved GBL launch can outlive the dependency. Let the Go adapter handle it
// normally if the program no longer belongs to a GBL application.
export function nativeConfiguration(config: vscode.DebugConfiguration): vscode.DebugConfiguration {
    const { __gbl, __gblProgram, __gblPrepared, ...native } = config;
    return native;
}
