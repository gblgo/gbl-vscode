import * as path from 'path';
import type * as vscode from 'vscode';

export const framework = 'github.com/gblgo/gbl';
export const cliPackage = 'github.com/gblgo/cli/cmd/gbl';
export const workspacePattern = '**/{*.go,go.mod,go.sum,go.work,go.work.sum}';
export const moduleFile = /^go\.(mod|sum|work|work\.sum)$/;
export const debugTestName = (dir: string) => `GBL Debug Tests: ${dir}`;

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

export function keyPath(value: string): string {
    const resolved = path.resolve(value);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function within(directory: string, file: string): boolean {
    const relative = path.relative(keyPath(directory), keyPath(file));
    return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

// go list -json streams adjacent objects. Strings may contain braces or escapes.
export function packageObjects<T>(text: string): T[] {
    const result: T[] = [];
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
            result.push(JSON.parse(text.slice(start, i + 1)) as T);
            start = -1;
        }
    }
    if (start >= 0) {
        throw new Error('Incomplete output from go list -json.');
    }
    return result;
}
