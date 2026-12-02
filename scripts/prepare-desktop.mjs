import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import sharp from 'sharp';
import { build } from 'esbuild';
import { publicFiles as publicSkillFiles } from './builtin-skill-files.cjs';
import { releaseVersion, parseReleaseVersion } from '../desktop/release-version.cjs';
import './build-offline-skill.mjs';
import {prepareBundledLite} from './prepare-bundled-lite.mjs';
import accessFiles from '../desktop/access/files.cjs';
import { prepareLicenseStore } from './prepare-license-store.mjs';
import connectorRelease from '../desktop/connector-release.cjs';
import { downloadFile, digest } from '../desktop/video-reconstruction/download.cjs';

const check = spawnSync(process.execPath, ['scripts/check-release-privacy.mjs'], { stdio: 'inherit' });
if (check.status !== 0) process.exit(check.status || 1);
const metadata = JSON.parse(await fs.readFile('package.json', 'utf8'));
const publicVersion = releaseVersion(metadata.version);
if (metadata.shortVersion !== publicVersion) throw Error('Public release version does not match package version');
const manifest = JSON.parse(await fs.readFile('.audit/release-web-manifest.json', 'utf8'));
const desktopRoot = path.resolve('.audit/desktop-app');
// Always start from a clean, verified staging directory; never package the workspace root.
if (path.dirname(desktopRoot) !== path.resolve('.audit') || path.basename(desktopRoot) !== 'desktop-app') throw new Error('Invalid staging directory');
await fs.rm(desktopRoot, { recursive: true, force: true });
await fs.mkdir(path.join(desktopRoot, 'desktop'), { recursive: true });
for (const { file } of manifest.files) {
    const destination = path.join(desktopRoot, 'dist', file); await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.copyFile(path.join('dist', file), destination);
}
// Both containers share the same resampled RGBA frames.
const sourceIcon = await fs.readFile('public/app-icon.png');
const { width, height, format } = await sharp(sourceIcon).metadata();
if (format !== 'png' || width !== height || width < 256) throw Error('The app icon must be a square PNG of at least 256 pixels.');
const icoSizes = [16, 24, 32, 48, 64, 128, 256];
const icnsTypes = new Map([[16, 'icp4'], [32, 'icp5'], [64, 'icp6'], [128, 'ic07'], [256, 'ic08'], [512, 'ic09'], [1024, 'ic10']]);
const frames = new Map();
for (const size of new Set([...icoSizes, ...icnsTypes.keys()])) {
    frames.set(size, size === width ? sourceIcon : await sharp(sourceIcon)
        .resize(size, size, { kernel: sharp.kernel.lanczos3 }).ensureAlpha().png().toBuffer());
}

const directory = Buffer.alloc(6 + icoSizes.length * 16);
directory.writeUInt16LE(1, 2);
directory.writeUInt16LE(icoSizes.length, 4);
let offset = directory.length;
for (const [i, size] of icoSizes.entries()) {
    const entry = 6 + i * 16, frame = frames.get(size);
    // Width/height zero represents 256 pixels in an ICO directory entry.
    directory[entry] = directory[entry + 1] = size === 256 ? 0 : size;
    directory.writeUInt16LE(1, entry + 4);
    directory.writeUInt16LE(32, entry + 6);
    directory.writeUInt32LE(frame.length, entry + 8);
    directory.writeUInt32LE(offset, entry + 12);
    offset += frame.length;
}
await fs.writeFile('desktop/icon.ico', Buffer.concat([directory, ...icoSizes.map(size => frames.get(size))]));

const chunks = [];
for (const [size, type] of icnsTypes) {
    const frame = frames.get(size), header = Buffer.alloc(8);
    header.write(type, 0, 'ascii');
    header.writeUInt32BE(header.length + frame.length, 4);
    chunks.push(header, frame);
}
const contents = Buffer.concat(chunks), icnsHeader = Buffer.alloc(8);
icnsHeader.write('icns', 0, 'ascii');
icnsHeader.writeUInt32BE(icnsHeader.length + contents.length, 4);
await fs.writeFile('desktop/icon.icns', Buffer.concat([icnsHeader, contents]));
await fs.copyFile('desktop/main.cjs', path.join(desktopRoot, 'desktop/main.cjs'));
await fs.mkdir(path.join(desktopRoot, 'desktop/access'), { recursive: true });
for (const file of accessFiles) await fs.copyFile(file, path.join(desktopRoot, file));
await prepareLicenseStore(desktopRoot);
if (process.platform === 'win32') {
    const cache = path.resolve('tmp/build-downloads/connector');
    const source = await downloadFile(connectorRelease, cache, { signal: AbortSignal.timeout(300000) });
    const destination = path.join(desktopRoot, 'connector', connectorRelease.file);
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.copyFile(source, destination);
    if ((await fs.stat(destination)).size !== connectorRelease.bytes || await digest(destination) !== connectorRelease.sha256)
        throw Error('Bundled Windows connector failed verification.');
} else if (process.platform === 'darwin') {
    const { prepareMacConnector } = await import('./prepare-macos-connector.mjs');
    await prepareMacConnector(desktopRoot);
}
await build({entryPoints:['desktop/language.cjs'],outfile:path.join(desktopRoot,'desktop/language.cjs'),bundle:true,platform:'node',format:'cjs',external:['electron'],sourcemap:false,minify:true});
await fs.copyFile('desktop/preload.cjs', path.join(desktopRoot, 'desktop/preload.cjs'));
await fs.mkdir(path.join(desktopRoot,'desktop/blender-import'),{recursive:true});
await fs.copyFile('desktop/blender-import/export-scene.py',path.join(desktopRoot,'desktop/blender-import/export-scene.py'));
await fs.copyFile('desktop/blender-import/materials.py',path.join(desktopRoot,'desktop/blender-import/materials.py'));
const reconstructionAssets=['run-inference.py','runtime_check.py','convert-analysis.py','gltf-rig.py','preview.py','Human3R-LICENSE.txt','FlowHMR-LICENSE.txt','flow-worker.py','flow-camera.py','flow-requirements.txt','MediaPipe-LICENSE.txt','lite-preload.cjs'];
await fs.mkdir(path.join(desktopRoot,'desktop/video-reconstruction'),{recursive:true});
await prepareBundledLite(path.join(desktopRoot,'desktop/video-reconstruction/lite'));
for(const file of reconstructionAssets)await fs.copyFile(path.join('desktop/video-reconstruction',file),path.join(desktopRoot,'desktop/video-reconstruction',file));
await build({entryPoints:['src/reconstruction/build-project.ts'],outfile:path.join(desktopRoot,'desktop/video-reconstruction/build-project.mjs'),bundle:true,platform:'node',format:'esm',sourcemap:false,minify:true});
await build({entryPoints:['src/reconstruction/lite-worker.ts'],outfile:path.join(desktopRoot,'desktop/video-reconstruction/lite-worker.js'),bundle:true,platform:'browser',format:'esm',sourcemap:false,minify:true});
await build({entryPoints:['desktop/extensions.cjs'],outfile:path.join(desktopRoot,'desktop/extensions.cjs'),bundle:true,platform:'node',format:'cjs',external:['electron'],sourcemap:false,minify:true});
await build({entryPoints:['desktop/extensions/worker.cjs'],outfile:path.join(desktopRoot,'desktop/extension-worker.cjs'),bundle:true,platform:'node',format:'cjs',sourcemap:false,minify:true});
await build({ entryPoints: ['src/automation/contract.ts'], outfile: path.join(desktopRoot, 'desktop/tools-contract.cjs'), bundle: true, platform: 'node', format: 'cjs', charset: 'utf8', sourcemap: false, minify: true });
const bundled = await build({ entryPoints: ['desktop/integration.cjs'], outfile: path.join(desktopRoot, 'desktop/integration.cjs'), bundle: true, platform: 'node', format: 'cjs', external: ['electron', './tools-contract.cjs'], sourcemap: false, minify: true, metafile: true });
await build({ entryPoints: ['desktop/files.cjs'], outfile: path.join(desktopRoot, 'desktop/files.cjs'), bundle: true, platform: 'node', format: 'cjs', external: ['electron'], sourcemap: false, minify: true });
const bridgeBundle = await build({ entryPoints: ['desktop/mcp-stdio.cjs'], outfile: path.join(desktopRoot, 'desktop/mcp-stdio.cjs'), bundle: true, platform: 'node', format: 'cjs', sourcemap: false, minify: true, metafile: true });
for (const file of publicSkillFiles) {
    const relative = path.join('skills/director-desk', file), destination = path.join(desktopRoot, relative);
    await fs.mkdir(path.dirname(destination), { recursive: true }); await fs.copyFile(relative, destination);
}
await fs.copyFile('desktop/icon.ico', path.join(desktopRoot, 'desktop/icon.ico'));
await fs.copyFile('LICENSE', path.join(desktopRoot, 'LICENSE'));
await fs.writeFile(path.join(desktopRoot, 'package.json'), JSON.stringify({ name: metadata.name, productName: metadata.productName, version: metadata.version, shortVersion: publicVersion, shortVersionWindows: parseReleaseVersion(publicVersion).parts.join('.'),
    description: '开拍啦AI导演台 · AI 短剧预演', main: 'desktop/main.cjs', author: metadata.author, homepage: metadata.homepage, license: metadata.license, private: true }, null, 2));
const packages = new Set(['three', 'mediabunny', 'cannon-es']);
for (const input of [...Object.keys(bundled.metafile.inputs), ...Object.keys(bridgeBundle.metafile.inputs)]) { const match = input.match(/^node_modules\/(?:@[^/]+\/[^/]+|[^/]+)/); if (match) packages.add(match[0].slice(13)); }
const licenses = await Promise.all([...packages].sort().map(async name => {
    const dir = path.join('node_modules', name), files = await fs.readdir(dir), license = files.find(f => /^licen[sc]e(?:\.[a-z]+)?$/i.test(f));
    if (!license && name === 'lazy-val') return await fs.readFile('desktop/licenses/lazy-val.txt', 'utf8');
    if (!license) throw new Error('Missing bundled dependency license: ' + name);
    return `${name}\n${await fs.readFile(path.join(dir, license), 'utf8')}\n`;
}));
licenses.push(await fs.readFile('src/animation/library/NOTICE.txt', 'utf8'));
await fs.writeFile(path.join(desktopRoot, 'THIRD-PARTY-LICENSES.txt'), licenses.join('\n'));
const stagedCheck = spawnSync(process.execPath, ['scripts/check-release-privacy.mjs', '--desktop'], { stdio: 'inherit' });
if (stagedCheck.status !== 0) process.exit(stagedCheck.status || 1);
console.log('Prepared isolated desktop payload with minimal product metadata and no development dependencies.');
