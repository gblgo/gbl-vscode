import * as cp from 'child_process';
import * as vscode from 'vscode';
import { ProcessOptions } from './go';

const maxOutput = 32 * 1024 * 1024;
const maxDiagnostics = 1024 * 1024;
const killDelayMs = 2000;

// Track child processes, including discovery and installation without a cancellation token.
export class GoRunner implements vscode.Disposable {
    private readonly active = new Set<() => void>();
    private disposed = false;

    constructor(private readonly output: vscode.OutputChannel) {}

    dispose() {
        this.disposed = true;
        for (const stop of this.active) { stop(); }
    }

    async run(cwd: string, args: string[], options: ProcessOptions = {}, executable = 'go'): Promise<string> {
        if (!vscode.workspace.isTrusted || this.disposed || options.token?.isCancellationRequested) {
            throw new vscode.CancellationError();
        }
        return new Promise((resolve, reject) => {
            const child = cp.spawn(executable, args, {
                cwd, env: { ...process.env, ...options.env }, windowsHide: true,
                detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe']
            });
            let stdout = '', stderr = '', failure: Error | undefined;
            let stopping = false;
            let timer: ReturnType<typeof setTimeout> | undefined;
            child.stdout.setEncoding('utf8');
            child.stderr.setEncoding('utf8');
            const stop = () => {
                const pid = child.pid;
                if (stopping || !pid) { return; }
                stopping = true;
                if (process.platform === 'win32') {
                    // A restricted Windows environment can leave taskkill waiting
                    // after the tool exits. Bound that wait and fall back to the child.
                    cp.execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, timeout: killDelayMs }, error => {
                        if (error && child.exitCode === null && child.signalCode === null) { child.kill(); }
                    });
                } else {
                    const signal = (name: NodeJS.Signals) => {
                        try { process.kill(-pid, name); } catch { child.kill(name); }
                    };
                    signal('SIGTERM');
                    timer = setTimeout(() => signal('SIGKILL'), killDelayMs);
                }
            };
            this.active.add(stop);
            const cancellation = options.token?.onCancellationRequested(stop);
            child.stdout.on('data', (text: string) => {
                if (stopping || this.disposed) { return; }
                if (options.onStdout) {
                    try { options.onStdout(text); }
                    catch (error) {
                        failure = error instanceof Error ? error : new Error(String(error));
                        stop();
                        return;
                    }
                } else {
                    if (stdout.length + text.length > maxOutput) {
                        failure = new Error('GBL command output exceeded 32 MiB.');
                        stop();
                        return;
                    }
                    stdout += text;
                }
                if (!options.quiet) { this.output.append(text); }
            });
            child.stderr.on('data', (text: string) => {
                if (stopping || this.disposed) { return; }
                if (stderr.length < maxDiagnostics) { stderr += text.slice(0, maxDiagnostics - stderr.length); }
                if (!options.quiet) { this.output.append(text); }
            });
            // Even a spawn failure emits close. Release listeners and settle once.
            child.once('error', error => { failure ??= error; });
            child.once('close', code => {
                clearTimeout(timer);
                cancellation?.dispose();
                this.active.delete(stop);
                if (this.disposed || options.token?.isCancellationRequested) {
                    reject(new vscode.CancellationError());
                    return;
                }
                if (failure) { reject(failure); }
                else if (code !== 0) { reject(new Error(stderr.trim() || `${executable} ${args.join(' ')} failed (${code}).`)); }
                else { resolve(stdout); }
            });
        });
    }
}
