import { constants, promises as fs, type Stats } from 'fs';
import * as path from 'path';
import { cliPackage, framework, keyPath } from './go';

type RunGo = (cwd: string, args: string[]) => Promise<string>;
type Install = (cwd: string, target: string, bin: string) => Promise<void>;

const binary = process.platform === 'win32' ? 'gbl.exe' : 'gbl';
const legacyCli = framework + '/cmd/gbl';

// Inspect Go build information without executing a same-named program on PATH.
async function inspect(file: string, cwd: string, go: RunGo) {
    let info;
    try {
        info = await fs.lstat(file);
    } catch (error) {
        if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) { return 'missing'; }
        throw error;
    }
    if (!info.isFile()) { return 'unrelated'; }
    let metadata: string;
    try {
        metadata = await go(cwd, ['version', '-m', file]);
    } catch {
        return 'unrelated';
    }
    const pkg = /^\s*path\t([^\r\n]+)$/m.exec(metadata)?.[1];
    if (pkg === legacyCli || pkg === legacyCli + '/internal/launcher') { return 'legacy'; }
    if (pkg !== cliPackage) { return 'unrelated'; }
    await fs.access(file, constants.X_OK);
    return info;
}

// Share installation across project discovery, save diagnostics and test runs.
export class CliLocator {
    private pending?: Promise<string>;
    private selected?: { file: string; info: Stats };

    constructor(private readonly go: RunGo, private readonly install: Install,
                private readonly configurePath?: (bin: string) => Promise<void>) {}

    resolve(cwd: string): Promise<string> {
        return this.pending ??= this.find(cwd).finally(() => { this.pending = undefined; });
    }

    private async find(cwd: string): Promise<string> {
        // Avoid two Go subprocesses on each editor change. Reinspect replacements.
        if (this.selected) {
            const { file, info } = this.selected;
            const current = await fs.lstat(file).catch(() => undefined);
            if (current?.isFile() && current.dev === info.dev && current.ino === info.ino &&
                current.ctimeMs === info.ctimeMs && current.mtimeMs === info.mtimeMs &&
                current.size === info.size && current.mode === info.mode) { return file; }
            this.selected = undefined;
        }
        const env: { GOBIN: string; GOPATH: string } =
            JSON.parse(await this.go(cwd, ['env', '-json', 'GOBIN', 'GOPATH']));
        const bins = env.GOPATH.split(path.delimiter).filter(Boolean).map(root => path.join(root, 'bin'));
        const dir = env.GOBIN || bins[0];
        if (!dir || !path.isAbsolute(dir)) { throw new Error('Go did not report an absolute installation directory.'); }
        const installed = path.join(dir, binary);
        const target = path.dirname(installed);
        const search = (process.env.PATH ?? '').split(path.delimiter).map(dir => dir.replace(/^"(.*)"$/, '$1'));
        const onPath = new Set(search.filter(path.isAbsolute).map(keyPath));
        // Both existing and freshly installed Go binaries reach this point only after verification.
        const select = async (file: string, info: Stats) => {
            const bin = path.dirname(file);
            if (!onPath.has(keyPath(bin))) { await this.configurePath?.(bin); }
            this.selected = { file, info };
            return file;
        };
        const seen = new Set<string>();
        let conflict = false;
        for (const dir of [...search, target, ...bins]) {
            if (!path.isAbsolute(dir)) { continue; }
            const file = path.join(dir, binary);
            const key = keyPath(file);
            if (seen.has(key)) { continue; }
            seen.add(key);
            const info = await inspect(file, cwd, this.go);
            if (typeof info !== 'string') { return select(file, info); }
            if (key === keyPath(installed) && info === 'unrelated') { conflict = true; }
        }
        if (conflict) { throw new Error(`Cannot install GBL CLI over an unrelated file or link at ${installed}.`); }

        await this.install(cwd, cliPackage + '@latest', target);
        const info = await inspect(installed, cwd, this.go);
        if (typeof info === 'string') {
            throw new Error(`Go finished installation but no standalone GBL CLI was found at ${installed}.`);
        }
        return select(installed, info);
    }
}
