import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import download from '../desktop/video-reconstruction/download.cjs';
import catalog from '../desktop/macos-connector-release.cjs';

const run = promisify(execFile);
const { downloadFile, digest } = download;
const { binary, license, releases } = catalog;

async function verify(file, bytes, sha256) {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size !== bytes || await digest(file) !== sha256)
        throw Error(`Mac connector resource failed verification: ${path.basename(file)}`);
}

export async function prepareMacConnector(staging) {
    const root = path.join(staging, 'connector-mac');
    const cache = path.resolve('tmp/build-downloads/connector-mac');
    await fs.mkdir(root, { recursive: true });
    for (const [arch, release] of Object.entries(releases)) {
        const archive = await downloadFile(release, cache, { signal: AbortSignal.timeout(300000) });
        const work = await fs.mkdtemp(path.join(root, '.' + arch + '-'));
        try {
            // The catalog pins the entire archive. Unpack only the two verified release members.
            const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'tar.exe') : '/usr/bin/tar';
            await run(tar, ['-xzf', archive, '-C', work, release.member, license.member], { timeout: 30000 });
            const executable = path.join(work, release.member);
            const notice = path.join(work, license.member);
            await verify(executable, release.binaryBytes, release.binarySha256);
            await verify(notice, license.bytes, license.sha256);
            await fs.chmod(executable, 0o755);
            await fs.chmod(notice, 0o644);
            const dest = path.join(root, arch);
            await fs.mkdir(dest, { recursive: true });
            await fs.rename(notice, path.join(dest, license.file));
            await fs.rename(executable, path.join(dest, binary));
        } finally {
            await fs.rm(work, { recursive: true, force: true });
        }
    }
}
