const { app, BrowserWindow, Menu, Tray, protocol, dialog, shell, ipcMain } = require('electron');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const { attachIntegration } = require('./integration.cjs');
const { homepage: discussionGroup, directorAuthPreview } = require('../package.json');
const { attachFiles } = require('./files.cjs');
const { attachExtensions } = require('./extensions.cjs');
const { attachLanguage, text, desktopLanguage } = require('./language.cjs');
const { createAccessGate } = require('./access/gate.cjs');

const origin = 'director://app';
protocol.registerSchemesAsPrivileged([{ scheme: 'director', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } }]);
// Tests use an independent, empty profile. Packaged applications ignore this switch.
if (directorAuthPreview === true) {
    const previewData = path.join(app.getPath('appData'), 'KaipailaDirector-AuthPreview');
    fsSync.mkdirSync(previewData, { recursive: true });
    app.setPath('userData', previewData);
    app.setPath('sessionData', previewData);
}
if (!app.isPackaged && app.commandLine.hasSwitch('director-test-profile'))
    app.setPath('userData', path.resolve(app.commandLine.getSwitchValue('director-test-profile')));
app.setName(directorAuthPreview === true ? 'KaipailaDirector-AuthPreview' : 'KaipailaDirector');
const softwareFallback = process.platform === 'linux' && app.isPackaged
    && !['use-gl', 'use-angle', 'disable-gpu', 'disable-software-rasterizer'].some(name => app.commandLine.hasSwitch(name));
let gpuInfoReady = false;
if (softwareFallback) app.on('gpu-info-update', () => { gpuInfoReady = true; });
let window;
let extensions;
let integration;
let access;
const mayUse = () => access?.allowed() === true;
const csp = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' data: blob:; media-src 'self' data: blob:; worker-src 'self' blob:; frame-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

function openDiscussionGroup() {
    void shell.openExternal(discussionGroup).catch(() => {
        dialog.showErrorBox(text(window, '加入讨论群'), text(window, '无法打开默认浏览器。'));
    });
}

function showEditorWindow() {
    if (!mayUse()) { access?.show(); return; }
    if (!window) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
}

async function createWindow() {
    const systemLanguage=desktopLanguage(process.platform==='linux'?process.env:{},app.getLocale());
    const windowTitle = systemLanguage==='en'?(app.isPackaged?'KaipailaDirector':'KaipailaDirector · Development Build'):(app.isPackaged ? '开拍啦AI导演台' : '开拍啦AI导演台 · 开发测试版');
    const icon = process.platform === 'win32'
        ? (app.isPackaged ? path.join(process.resourcesPath, 'app.asar.unpacked', 'desktop/icon.ico') : path.join(__dirname, 'icon.ico'))
        : path.join(app.getAppPath(), 'dist/app-icon.png');
    window = new BrowserWindow({ width: 1600, height: 1000, minWidth: 1000, minHeight: 720, show: false,
        title: windowTitle, backgroundColor: '#101214', icon,
        frame: false,
        webPreferences: { preload: path.join(__dirname, 'preload.cjs'), nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true, spellcheck: false,
            additionalArguments: ['--director-system-language='+systemLanguage,...(process.platform==='linux' && process.env.WSL_DISTRO_NAME ? ['--director-wsl-pointer'] : [])] } });
    attachLanguage(window,systemLanguage);
    if (process.platform === 'win32') {
        const tray = new Tray(icon);
        tray.setToolTip(text(window, '开拍啦AI导演台'));
        tray.on('click', showEditorWindow);
        window.once('closed', () => tray.destroy());
    }
    window.on('page-title-updated', (event, title) => {
        event.preventDefault();
        const name = title || '开拍啦AI导演台';
        const suffix = ' · ' + (directorAuthPreview === true ? '授权测试版' : text(window, '开发测试版'));
        window.setTitle((directorAuthPreview === true || !app.isPackaged) && !name.endsWith(suffix) ? name + suffix : name);
    });
    integration = attachIntegration(window, mayUse);
    const files = attachFiles(window, { isBusy: () => integration.isBusy(), mayUse,
        directoryName: directorAuthPreview === true ? 'KaipailaDirector-AuthPreview' : 'KaipailaDirector' });
    extensions = attachExtensions(window, mayUse);
    Menu.setApplicationMenu(null);
    window.webContents.on('before-input-event', (event, input) => {
        const key = input.key.toLowerCase();
        if (input.type === 'keyDown' && (key === 'f5' || (input.control || input.meta) && ['r', '+', '-', '=', '0'].includes(key))) event.preventDefault();
    });
    window.webContents.setWindowOpenHandler(({ url }) => {
        if (url === discussionGroup) openDiscussionGroup();
        return { action: 'deny' };
    });
    window.webContents.on('will-navigate', (event, url) => { if (url !== origin + '/') event.preventDefault(); });
    window.webContents.on('will-attach-webview', event => event.preventDefault());
    window.webContents.on('will-prevent-unload', event => files.preventUnload(event));
    window.once('ready-to-show', () => {
        if (softwareFallback && gpuInfoReady) {
            const gpu = app.getGPUFeatureStatus();
            if (gpu.gpu_compositing === 'disabled_software' && !gpu.webgl?.startsWith('enabled')) {
                // Restart before showing the editor. Software GL also enables
                // composition, unlike the WebGL-only software fallback.
                const args = process.argv.slice(1).concat('--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader');
                const image = process.env.APPIMAGE;
                const execPath = image && path.isAbsolute(image) && image.toLowerCase().endsWith('.appimage') && fsSync.existsSync(image) ? image : undefined;
                app.relaunch({ args, execPath });
                app.exit(0);
                return;
            }
        }
        if (mayUse()) window.show();
    });
    window.on('closed', () => { window = null; });
    try { await files.ready; } catch {
        const { response } = await dialog.showMessageBox(window, {
            type: 'error', title: text(window, '文件位置不可用'), message: text(window, '请检查默认目录或本机文件位置配置。'),
            buttons: [text(window, '确认'), text(window, '加入讨论群')], defaultId: 0, cancelId: 0,
        });
        if (response === 1) openDiscussionGroup();
    }
    void window.loadURL(origin + '/');
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
    app.on('second-instance', showEditorWindow);
    app.whenReady().then(() => {
        app.setAppUserModelId(directorAuthPreview === true ? 'com.kaipaila.director.authpreview' : 'com.kaipaila.director');
        const webRoot = fsSync.existsSync(path.join(app.getAppPath(), 'dist'))
            ? path.join(app.getAppPath(), 'dist')
            : path.resolve(__dirname, '../dist');
        protocol.handle('director', async request => {
            try {
                if (!mayUse()) return new Response('Device authorization required', { status: 403 });
                const url = new URL(request.url), relative = decodeURIComponent(url.pathname).replace(/^\//, '') || 'index.html';
                if(url.hostname==='app'&&relative.startsWith('reconstruction-video/'))return integration?.videoResponse(request)??new Response('Not found',{status:404});
                if(url.hostname==='app'&&request.method==='GET'&&relative.startsWith('extensions/')){
                    const [,id,digest,...parts]=relative.split('/');const resource=parts.join('/');
                    const mime={'.js':'text/javascript','.mjs':'text/javascript','.cjs':'text/javascript','.json':'application/json','.css':'text/css','.png':'image/png','.jpg':'image/jpeg','.svg':'image/svg+xml','.wasm':'application/wasm','.woff2':'font/woff2'}[path.extname(resource)]||'application/octet-stream';
                    return new Response(await extensions.asset(id,digest,resource),{headers:{'Content-Type':mime,'X-Content-Type-Options':'nosniff'}});
                }
                if (url.hostname !== 'app' || request.method !== 'GET' || !/^(?:index\.html|app-icon\.png|assets\/[A-Za-z0-9_-]+\.(?:js|css)|assets\/(?:three\.(?:core|module)|model-import\.worker|planner\.worker)-[A-Za-z0-9_-]+\.js)$/.test(relative))
                    return new Response('Not found', { status: 404 });
                const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png' }[path.extname(relative)];
                return new Response(await fs.readFile(path.join(webRoot, relative)), { headers: {
                    'Content-Type': mime + '; charset=utf-8', 'Content-Security-Policy': csp, 'X-Content-Type-Options': 'nosniff' } });
            } catch { return new Response('Not found', { status: 404 }); }
        });
        access = createAccessGate({
            openEditor() { if (window) showEditorWindow(); else void createWindow(); },
            suspendEditor() { window?.hide(); integration?.suspend(); extensions?.suspend(); },
            leaveEditor() {
                if (!window) return;
                window.close();
                if (window && !mayUse()) access.show();
            },
        });
        ipcMain.on('director-access-open', event => {
            if (window && event.sender === window.webContents && event.senderFrame?.url === origin + '/') access.show();
        });
        void access.start();
    });
    app.on('window-all-closed', () => app.quit());
}
