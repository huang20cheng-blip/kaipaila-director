const { app, BrowserWindow, dialog, ipcMain, powerMonitor } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { fileURLToPath, pathToFileURL } = require('node:url');
const { createPluginLicense } = require('./plugin-license.cjs');
const { pluginStore } = require('./plugin-store.cjs');
const { parse } = require('./plugin-wire.cjs');

function createAccessGate({ openEditor, suspendEditor, leaveEditor }) {
    const transaction = pluginStore(app);
    const license = createPluginLicense({ transaction });
    const login = path.join(fs.realpathSync.native(app.getAppPath()), 'desktop', 'access', 'login.html');
    let state = { allowed: false, expires: null, message: '' };
    let prompt, clock, entering = false, disposed = false;
    let queue = Promise.resolve();
    const allowed = () => {
        if (!state.allowed || (state.expires !== null && Date.now() >= state.expires * 1000)) return false;
        if (transaction.unchanged()) return true;
        state = { allowed: false, expires: null, message: '正在核验变更后的插件授权。' };
        if (!disposed) void serial(() => check('status'));
        return false;
    };
    const publicState = () => ({ ...state, allowed: allowed() });
    function serial(fn) {
        const next = queue.then(fn);
        queue = next.catch(() => {});
        return next;
    }
    function explain(error) {
        return /^[\u4e00-\u9fff]/.test(error?.message) && error.message.length <= 130 ?
            error.message : '暂时无法核验插件授权，请重试。';
    }
    function trusted(event) {
        if (!prompt || event.sender !== prompt.webContents || !event.senderFrame ||
            event.senderFrame.frameTreeNodeId !== prompt.webContents.mainFrame.frameTreeNodeId) return false;
        try {
            const u = new URL(event.senderFrame.url);
            return u.protocol === 'file:' && !u.host && !u.search && !u.hash && path.relative(login, fileURLToPath(u)) === '';
        } catch { return false; }
    }
    function show() {
        if (disposed) return;
        if (prompt && !prompt.isDestroyed()) { prompt.show(); prompt.focus(); return; }
        prompt = new BrowserWindow({ width: 550, height: 410, minWidth: 430, minHeight: 345, autoHideMenuBar: true,
            title: '开拍啦AI导演台 · 插件授权', backgroundColor: '#17191c',
            webPreferences: { preload: path.join(__dirname, 'preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false } });
        prompt.setMenu?.(null);
        prompt.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        prompt.webContents.on('will-navigate', event => event.preventDefault());
        prompt.on('closed', () => { prompt = undefined; if (!entering && !allowed()) leaveEditor(); });
        void prompt.loadURL(pathToFileURL(login).href);
    }
    function enter() {
        if (disposed || !allowed()) return;
        entering = true;
        try { openEditor(); prompt?.close(); } finally { entering = false; }
    }
    function schedule() {
        clearTimeout(clock);
        if (disposed || !allowed()) return;
        const remaining = state.expires === null ? 60000 : state.expires * 1000 - Date.now();
        clock = setTimeout(() => { void serial(() => check('status')); }, Math.max(50, Math.min(60000, remaining)));
        clock.unref();
    }
    async function check(action) {
        try { state = await license.run(action); }
        catch (e) { state = { allowed: false, expires: null, message: explain(e) }; }
        if (!allowed()) { suspendEditor(); show(); }
        schedule();
        return publicState();
    }
    async function importFile() {
        const choice = await dialog.showOpenDialog(prompt, { title: '导入插件离线授权', properties: ['openFile'],
            filters: [{ name: '开拍啦离线授权', extensions: ['muki-license'] }] });
        if (choice.canceled) return;
        const file = await fs.promises.open(choice.filePaths[0], 'r');
        try {
            const data = Buffer.alloc(16385), { bytesRead } = await file.read(data);
            if (!bytesRead || bytesRead > 16384) throw Error('离线授权文件大小无效。');
            let grant;
            try { grant = parse(new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, bytesRead))); }
            catch { throw Error('离线授权文件格式无效。'); }
            state = await license.run('import', grant);
        } finally { await file.close(); }
    }
    ipcMain.handle('director-access', (event, action, value) => {
        if (!trusted(event)) return { allowed: false, message: '拒绝未知页面。' };
        return serial(async () => {
            if (!trusted(event)) return { allowed: false, message: '授权窗口已关闭。' };
            try {
                if (action === 'status') return await check('status');
                if (action === 'export') {
                    const pick = await dialog.showSaveDialog(prompt, { title: '导出插件设备请求', defaultPath: '开拍啦-设备请求.muki-request.json',
                        filters: [{ name: '开拍啦设备请求', extensions: ['json'] }] });
                    if (pick.canceled) return publicState();
                    const req = await license.run('export');
                    const temporary = path.join(path.dirname(pick.filePath), '.device-request-' + randomUUID() + '.tmp');
                    try {
                        await fs.promises.writeFile(temporary, JSON.stringify(req, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
                        await fs.promises.rename(temporary, pick.filePath);
                    }
                    catch (e) {
                        if (e.code === 'ENOSPC') throw Error('所选磁盘空间不足，请将设备请求保存到其他位置。');
                        throw Error('设备请求未能保存，请选择有写入权限的本机文件夹重试。');
                    } finally { await fs.promises.rm(temporary, { force: true }).catch(() => {}); }
                    return { ...publicState(), message: '设备请求已导出。请交给原插件的授权管理员。' };
                }
                if (action === 'activate') state = await license.run('activate', value);
                else if (action === 'import') await importFile();
                else if (action === 'enter') state = await license.run('status');
                else throw Error('未知授权操作。');
                if (allowed()) { enter(); schedule(); }
                return publicState();
            } catch (e) { return { ...publicState(), message: explain(e) }; }
        });
    });
    const resume = () => { void serial(() => check('startup')); };
    powerMonitor.on('resume', resume);
    app.once('before-quit', () => { disposed = true; clearTimeout(clock); powerMonitor.removeListener('resume', resume); });
    return { allowed, show, start: () => serial(async () => { if ((await check('startup')).allowed) enter(); }) };
}
module.exports = { createAccessGate };
