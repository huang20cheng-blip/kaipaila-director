import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export async function prepareLicenseStore(staging) {
    const out = path.join(staging, 'native-license');
    if (!['win32', 'darwin'].includes(process.platform)) return;
    await fs.mkdir(out, { recursive: true });
    if (process.platform === 'win32') {
        const compiler = path.join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
        execFileSync(compiler, ['/nologo', '/optimize+', '/codepage:65001', '/target:exe', '/platform:x64', '/r:System.Security.dll',
            '/r:System.Web.Extensions.dll', '/out:' + path.resolve(out, 'license-store.exe'), path.resolve('desktop/access/PluginStore.cs')], { stdio: 'inherit' });
        return;
    }
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'director-store-'));
    try {
        const outputs = [];
        for (const arch of ['arm64', 'x86_64']) {
            const bin = path.join(temp, arch);
            execFileSync('/usr/bin/xcrun', ['swiftc', '-O', '-target', arch + '-apple-macos12.0', 'desktop/access/PluginStore.swift', '-o', bin], { stdio: 'inherit' });
            outputs.push(bin);
        }
        execFileSync('/usr/bin/lipo', ['-create', ...outputs, '-output', path.join(out, 'license-store')], { stdio: 'inherit' });
    } finally { await fs.rm(temp, { recursive: true, force: true }); }
}
