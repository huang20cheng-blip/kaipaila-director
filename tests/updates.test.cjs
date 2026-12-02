const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const metadata = require('../package.json');

async function openDesktop({ packaged = false, fileError = false, response = 0, browserError = false, authorized = true } = {}) {
    const opened = [], messages = [], timers = [];
    const app = Object.assign(new EventEmitter(), {
        isPackaged: packaged, commandLine: { hasSwitch: () => false }, setName() {}, setAppUserModelId() {},
        requestSingleInstanceLock: () => true, whenReady: () => Promise.resolve(),
        getLocale: () => 'zh-CN', getAppPath: () => path.resolve(__dirname, '..'),
    });
    let window, openWindow, prevented = 0;
    class BrowserWindow extends EventEmitter {
        constructor() {
            super();
            window = this;
            this.webContents = new EventEmitter();
            this.webContents.setWindowOpenHandler = handler => { openWindow = handler; };
        }
        loadURL(url) { this.url = url; }
    }
    class Tray extends EventEmitter { setToolTip() {} destroy() {} }
    const modules = {
        electron: { app, BrowserWindow, Tray, ipcMain: new EventEmitter(), protocol: { registerSchemesAsPrivileged() {}, handle() {} }, Menu: { setApplicationMenu() {} },
            shell: { openExternal: async url => { opened.push(url); if (browserError) throw Error('unavailable'); } },
            dialog: { showErrorBox: (title, message) => messages.push({ title, message }), showMessageBox: async (_parent, options) => { messages.push(options); return { response }; } } },
        '../package.json': metadata,
        './access/gate.cjs': { createAccessGate: ({ openEditor }) => ({ allowed: () => authorized, start() { if (authorized) openEditor(); } }) },
        './integration.cjs': { attachIntegration: () => ({ isBusy: () => false }) },
        './files.cjs': { attachFiles: () => ({ ready: fileError ? Promise.reject(Error('unavailable')) : Promise.resolve(), preventUnload: () => { prevented++; } }) },
        './extensions.cjs': { attachExtensions: () => ({}) },
        './language.cjs': { desktopLanguage: () => 'zh-CN', attachLanguage() {}, text: (_window, key) => key },
    };
    const source = fs.readFileSync(path.join(__dirname, '../desktop/main.cjs'), 'utf8');
    vm.runInNewContext(source, {
        require: id => id.startsWith('node:') ? require(id) : modules[id],
        process: { platform: 'win32', resourcesPath: __dirname, env: {}, argv: [] }, __dirname,
        setTimeout: (...args) => timers.push(args), setInterval: (...args) => timers.push(args),
    });
    await new Promise(resolve => setImmediate(resolve));
    return { window, openWindow, opened, messages, timers, prevented: () => prevented };
}

test('authorized desktop startup opens the local editor with no external navigation or background update timer', async () => {
    for (const packaged of [true, false]) {
        const desktop = await openDesktop({ packaged });
        assert.equal(desktop.window.url, 'director://app/');
        assert.deepEqual(desktop.opened, []);
        assert.deepEqual(desktop.timers, []);
        desktop.window.webContents.emit('will-prevent-unload', {});
        assert.equal(desktop.prevented(), 1);
    }
});

test('desktop startup waits for authorization before creating an editor', async () => {
    const desktop = await openDesktop({ authorized: false });
    assert.equal(desktop.window, undefined);
    assert.deepEqual(desktop.opened, []);
});

test('only the exact discussion link opens externally and no child window is created', async () => {
    const desktop = await openDesktop();
    for (const url of [metadata.homepage + '&extra=1', 'https://example.org/', 'file:///untrusted', metadata.homepage])
        assert.equal(desktop.openWindow({ url }).action, 'deny');
    assert.deepEqual(desktop.opened, [metadata.homepage]);
});

test('file errors open the discussion group only when its feedback button is chosen', async () => {
    for (const response of [0, 1]) {
        const desktop = await openDesktop({ fileError: true, response });
        assert.equal(desktop.messages[0].buttons[1], '加入讨论群');
        assert.deepEqual(desktop.opened, response === 1 ? [metadata.homepage] : []);
    }
    const unavailable = await openDesktop({ fileError: true, response: 1, browserError: true });
    assert.equal(unavailable.window.url, 'director://app/');
    assert.equal(unavailable.messages.at(-1).message, '无法打开默认浏览器。');
});

test('the preload exposes local skills and file operations without an update IPC method', async () => {
    let bridge;
    const invoked = [];
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../desktop/preload.cjs'), 'utf8'), {
        process: { argv: [] },
        require: () => ({ contextBridge: { exposeInMainWorld: (name, methods) => { assert.equal(name, 'directorDesktop'); bridge = methods; } },
            ipcRenderer: { invoke: (channel, data) => { invoked.push([channel, data.action]); } } }),
    });
    assert.equal('update' in bridge, false);
    assert.equal('onUpdate' in bridge, false);
    await bridge.builtinSkill();
    await bridge.skills({ action: 'list' });
    await bridge.files('state');
    assert.deepEqual(invoked, [['director-host', 'builtin-skill'], ['director-host', 'skills'], ['director-files', 'state']]);
});
