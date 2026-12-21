import * as cp from 'child_process';
import * as vscode from 'vscode';
import { cliPackage, framework, ProcessOptions } from './go';

const maxOutput = 32 * 1024 * 1024;
const maxDiagnostics = 1024 * 1024;
const killDelayMs = 2000;

const missingCLIError = `no required module provides package ${cliPackage}; to add it:\n\tgo get ${cliPackage}`;
const missingCLIErrors = [missingCLIError, missingCLIError.replace('\n', '\r\n')];
const frameworkDependencyHint = `WARN GBL framework dependency is missing or does not include the CLI.\nTo add it: go get ${framework}`;

function formatFrameworkError(message: string): string {
    for (const diagnostic of missingCLIErrors) {
        message = message.split(diagnostic).join(frameworkDependencyHint);
    }
    return message;
}

// Track child processes even for discovery and launcher checks without a token.
export class GoRunner implements vscode.Disposable {
    private readonly active = new Set<() => void>();
    private disposed = false;

    constructor(private readonly output: vscode.OutputChannel) {}

    dispose() {
        this.disposed = true;
        for (const stop of this.active) { stop(); }
    }

    async run(cwd: string, args: string[], options: ProcessOptions = {}): Promise<string> {
        if (!vscode.workspace.isTrusted || this.disposed || options.token?.isCancellationRequested) {
            throw new vscode.CancellationError();
        }
        return new Promise((resolve, reject) => {
            const child = cp.spawn('go', args, {
                cwd, env: { ...process.env, ...options.env }, windowsHide: true,
                detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe']
            });
            let stdout = '', stderr = '', pendingStderr = '', failure: Error | undefined;
            let stopping = false;
            let timer: ReturnType<typeof setTimeout> | undefined;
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
                if (end) { this.output.append(message.slice(0, end)); }
                pendingStderr = message.slice(end);
            };
            const stop = () => {
                const pid = child.pid;
                if (stopping || !pid) { return; }
                stopping = true;
                if (process.platform === 'win32') {
                    cp.execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, error => {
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
                if (!options.quiet) { appendStderr(text); }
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
                if (!options.quiet) { appendStderr('', true); }
                if (failure) { reject(failure); }
                else if (code !== 0) { reject(new Error(formatFrameworkError(stderr).trim() || `go ${args.join(' ')} failed (${code}).`)); }
                else { resolve(stdout); }
            });
        });
    }
}
