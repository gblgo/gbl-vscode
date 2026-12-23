import { promises as fs } from 'fs';
import { homedir } from 'os';
import * as path from 'path';
import type { GoRunner } from './process';

// Only bundled code is executed. Go's installation directory is data, never shell source.
export async function updateUserPath(runner: GoRunner, bin: string): Promise<boolean> {
    const windows = process.platform === 'win32';
    const script = await fs.readFile(path.join(__dirname, '..', 'resources', windows ? 'user-path.ps1' : 'user-path.sh'), 'utf8');
    const options = { quiet: true, env: { GBL_INSTALL_BIN: bin } };
    if (windows) {
        const root = process.env.SystemRoot;
        if (!root || !path.isAbsolute(root)) { throw new Error('Missing Windows system directory.'); }
        const shell = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
        const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
        return (await runner.run(homedir(), args, options, shell)).trim() === 'updated';
    }
    return (await runner.run(homedir(), ['-c', script.replace(/\r\n/g, '\n')], options, '/bin/sh')).trim() === 'updated';
}
