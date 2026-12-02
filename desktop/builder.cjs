const path = require('node:path');
const { publicFiles: publicSkillFiles } = require('../scripts/builtin-skill-files.cjs');
const { releaseVersion, parseReleaseVersion } = require('./release-version.cjs');
const metadata = require('../package.json');
const {FILES:liteFiles}=require('./video-reconstruction/lite-runtime.cjs');
const accessFiles = require('./access/files.cjs');
const connectorRelease = require('./connector-release.cjs');
// Electron downloads its runtime on first require; npm ci alone may not create dist.
require('electron');
const version = releaseVersion(metadata.version);
if (metadata.shortVersion !== version) throw Error('Public release version does not match package version');
module.exports = {
    appId: 'com.kaipaila.director', productName: metadata.productName, copyright: 'Copyright © 2026 MUKI · 基于 DirectorDesk（MIT）',
    directories: { app: '.audit/desktop-app', output: 'release', buildResources: 'desktop' },
    files: ['package.json', 'LICENSE', 'desktop/main.cjs', 'desktop/language.cjs', 'desktop/extensions.cjs', 'desktop/extension-worker.cjs', 'desktop/files.cjs', 'desktop/preload.cjs', 'desktop/integration.cjs', 'desktop/tools-contract.cjs', 'desktop/icon.ico', ...accessFiles, ...publicSkillFiles.map(file => 'skills/director-desk/' + file), 'dist/index.html', 'dist/app-icon.png', 'dist/assets/*.js', 'dist/assets/*.css', 'THIRD-PARTY-LICENSES.txt', '!node_modules{,/**/*}'],
    // Shareable skill beside the executable, copied only from the audited staging payload.
    extraFiles: [{ from: '.audit/desktop-app/skills/director-desk', to: 'skills/director-desk',
        filter: publicSkillFiles },
        { from: '.audit/desktop-app/LICENSE', to: 'LICENSE' }],
    onNodeModuleFile: () => false,
    extraResources: [{from:'.audit/desktop-app/desktop/blender-import/export-scene.py',to:'blender-import/export-scene.py'},{from:'.audit/desktop-app/desktop/blender-import/materials.py',to:'blender-import/materials.py'},{ from: '.audit/desktop-app/desktop/mcp-stdio.cjs', to: 'mcp/stdio-bridge.cjs' },
        {from:'.audit/desktop-app/desktop/video-reconstruction',to:'video-reconstruction',filter:['*.py','*.txt','build-project.mjs','lite-worker.js','lite-preload.cjs',...liteFiles.map(item=>'lite/'+item.file)]},
        ...(['win32','darwin'].includes(process.platform) ? [{from:'.audit/desktop-app/native-license',to:'access',filter:[process.platform === 'win32' ? 'license-store.exe' : 'license-store']}] : [])],
    // An omitted publisher lets electron-builder infer an update feed from the Git remote.
    publish: null,
    asar: true, asarUnpack: ['desktop/icon.ico'], npmRebuild: false,
    buildVersion: version, buildNumber: String(parseReleaseVersion(version).parts[3]),
    // electron-builder normalizes package.json with semver.clean(), which drops
    // build metadata. Reapply the transport version after that normalization.
    extraMetadata: { version: metadata.version },
    electronVersion: require('electron/package.json').version,
    // Reuse the installed Electron only when it matches the requested runtime.
    electronDist: ({ platformName, arch }) => platformName === process.platform && arch === process.arch
        ? path.join(__dirname, '../node_modules/electron/dist') : null,
    toolsets: { appimage: '1.0.3' },
    win: { target: [{ target: 'nsis', arch: ['x64'] }], executableName: 'KaipailaDirector', icon: path.join(__dirname, 'icon.ico'), signExecutable: false,
        extraResources: [{ from: path.join('.audit/desktop-app/connector', connectorRelease.file), to: 'connector/' + connectorRelease.file }] },
    nsis: { oneClick: false, perMachine: false, allowToChangeInstallationDirectory: true, include:path.join(__dirname,'installer.nsh'),
        createDesktopShortcut: true, createStartMenuShortcut: true, shortcutName: metadata.productName,
        runAfterFinish: false, deleteAppDataOnUninstall: false, differentialPackage: false,
        artifactName: `KaipailaDirector-Setup-${version}.\${ext}`, uninstallDisplayName: `${metadata.productName} ${version}`, installerLanguages: ['zh_CN', 'en_US'] },
    // Unsigned build: skip keychain probing so packaging works without a Developer ID certificate.
    mac: { executableName: 'KaipailaDirector', target: [{ target: 'dmg', arch: ['arm64', 'x64'] }], icon: path.join(__dirname, 'icon.icns'), identity: null,
        extraResources: [{ from: '.audit/desktop-app/connector-mac/${arch}', to: 'connector' }],
        category: 'public.app-category.video', artifactName: `KaipailaDirector-${version}-\${arch}.\${ext}` },
    dmg: { title: `${metadata.productName} ${version}`, writeUpdateInfo: false },
    linux: { target: [{ target: 'AppImage', arch: ['x64'] }, { target: 'tar.gz', arch: ['x64'] }], executableName: 'KaipailaDirector',
        icon: path.join(__dirname, '../public/app-icon.png'), category: 'AudioVideo', artifactName: `KaipailaDirector-${version}-linux-x64.\${ext}` },
};
