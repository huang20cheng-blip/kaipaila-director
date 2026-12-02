const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const { load, JSON_SCHEMA } = require('js-yaml');
const { downloadFile, digest } = require('./video-reconstruction/download.cjs');

const INSTALLER = require('./connector-release.cjs');
const PAIR = '请在连接器点击「获取临时 API」，粘贴接口地址和密钥，再检测。';
const STOPPED = '连接器未运行。';
const STALE = '连接器会话已变化，请获取新的临时 API 并重新检测。';
const result = (state, installed, running, reason, values = {}) =>
    ({ state, installed, running, reason, port: null, baseUrl: '', key: null, models: [], ...values });

function publicEndpoint(input) {
    try {
        const url = new URL(input);
        if (url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port &&
            !url.username && !url.password && !url.search && !url.hash && /^\/v1\/?$/.test(url.pathname))
            return url.origin + '/v1';
    } catch { /* The editable form may still contain an incomplete URL. */ }
    return '';
}
async function stat(file) {
    try { return await fs.lstat(file); }
    catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null; throw error; }
}
async function installedProgram(root) {
    if (!(await stat(root))?.isDirectory()) return null;
    const candidates = [];
    for (const entry of await fs.readdir(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || !/^[0-9a-f]{8,64}$/i.test(entry.name)) continue;
        const cwd = path.join(root, entry.name);
        const marker = await stat(path.join(cwd, 'bundle.ok'));
        if (!marker?.isFile()) continue;
        const exe = path.join(cwd, 'python', 'pythonw.exe'), main = path.join(cwd, 'app', 'main.py');
        if (!(await stat(exe))?.isFile() || !(await stat(main))?.isFile()) continue;
        const real = await fs.realpath(cwd);
        const absolute = await Promise.all([fs.realpath(exe), fs.realpath(main)]);
        if (absolute.every(file => path.dirname(path.dirname(file)) === real))
            candidates.push({ cwd, exe, main, modified: marker.mtimeMs });
    }
    return candidates.sort((a, b) => b.modified - a.modified)[0] || null;
}
async function isGuiOpen() {
    const exe = path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'tasklist.exe');
    const { stdout } = await promisify(execFile)(exe, ['/FI', 'IMAGENAME eq pythonw.exe',
        '/FI', 'WINDOWTITLE eq Codex 本地连接器', '/FO', 'CSV', '/NH'], { windowsHide: true, timeout: 3000 });
    return /^"pythonw\.exe","\d+"/im.test(stdout);
}
function startProgram({ cwd, exe, main }) {
    return new Promise((resolve, reject) => {
        const child = spawn(exe, ['-I', '-B', main], { cwd, detached: true, stdio: 'ignore' });
        child.once('error', reject);
        child.once('spawn', () => { child.unref(); resolve(child); });
    });
}

function createCodexConnector({ localAppData = process.env.LOCALAPPDATA, platform = process.platform,
    downloadUrl = INSTALLER.url, downloadDirectory, openInstaller, bundledInstaller,
    launch = startProgram, guiOpen = isGuiOpen, request = fetch } = {}) {
    const downloadAvailable = URL.canParse(downloadUrl) && new URL(downloadUrl).protocol === 'https:';
    const root = localAppData && path.join(localAppData, 'KaipailaCodexConnector');
    const data = root && path.join(root, 'Data', 'codex-account');
    let draft = null, child = null, starting = null, probe = 0;
    // This is a lifetime marker only. The connector grants client applications a separate, revocable local API.
    async function session() {
        const file = await stat(path.join(data, 'proxy.yaml'));
        return file?.isFile() ? String(file.ino) + '/' + file.birthtimeMs : '';
    }
    async function servicePort() {
        const file = await fs.open(path.join(data, 'proxy.yaml'), 'r');
        try {
            if ((await file.stat()).size > 256 * 1024) return null;
            const value = load(await file.readFile('utf8'), { schema: JSON_SCHEMA })?.server?.port;
            return Number.isInteger(value) && value > 0 && value < 65536 ? value : null;
        } finally { await file.close(); }
    }
    async function hasAccountEntry() {
        const dir = path.join(data, 'auths');
        if (!(await stat(dir))?.isDirectory()) return false;
        // Only directory-entry metadata is inspected. No credential file is opened.
        const entries = await fs.opendir(dir);
        for await (const entry of entries) if (entry.isFile() && entry.name.toLowerCase().endsWith('.json')) return true;
        return false;
    }
    async function detect(input = {}, saved = null) {
        if (platform !== 'win32' || !root) return result('unsupported', false, false, '本地连接器目前仅支持 Windows。');
        let installed = false, running = false;
        const attempt = ++probe, priorDraft = draft;
        draft = null;
        try {
            const current = await session();
            running = Boolean(current);
            installed = running || Boolean(await installedProgram(path.join(root, 'App')));
            if (!running) {
                if (installed) return result('stopped', true, false, STOPPED);
                return result('not-installed', false, false, bundledInstaller ? '可直接启动导演台随附的连接器。' :
                    downloadAvailable ? '未安装连接器。' : '未安装连接器，下载地址尚未配置。', { downloadAvailable, bundled: Boolean(bundledInstaller) });
            }
            const internalPort = await servicePort();
            if (!internalPort) return result('unavailable', true, true, '连接器运行配置中的端口无效。');
            if (!await hasAccountEntry()) {
                return result('signed-out', true, true, '连接器已运行，但尚未登录账号。');
            }
            const previous = priorDraft?.session === current ? priorDraft : (saved?.session === current ? saved : null);
            const baseUrl = publicEndpoint(input.baseUrl || previous?.baseUrl);
            const key = typeof input.key === 'string' && input.key.trim() ? input.key.trim() :
                (previous?.baseUrl === baseUrl ? previous.key : '');
            if (!baseUrl || !key) {
                return result('pair', true, true, PAIR);
            }
            const endpoint = { port: Number(new URL(baseUrl).port), baseUrl };
            if (endpoint.port === internalPort) return result('pair', true, true, PAIR);
            if (key.length > 1024 || !/^[\x21-\x7e]+$/.test(key))
                return result('unauthorized', true, true, '临时密钥无效，请重新复制。', endpoint);
            const response = await request(baseUrl + '/models', {
                headers: { Authorization: 'Bearer ' + key }, redirect: 'error', signal: AbortSignal.timeout(3000),
            });
            if (!response.ok) {
                await response.body?.cancel();
                const denied = response.status === 401 || response.status === 403;
                return result(denied ? 'unauthorized' : 'unavailable', true, true,
                    denied ? '临时授权已失效，请在连接器中确认登录并重新获取临时 API。' : '连接器未能返回模型列表。', endpoint);
            }
            let raw = '';
            for await (const piece of response.body.pipeThrough(new TextDecoderStream())) {
                raw += piece;
                if (raw.length > 1000000) throw Error();
            }
            const items = JSON.parse(raw)?.data;
            if (!Array.isArray(items)) throw Error();
            const models = [...new Set(items.map(item => item?.id).filter(id => typeof id === 'string' &&
                id.trim() === id && id.length > 0 && id.length <= 150 && !id.includes(key) && !/[\x00-\x1f]/.test(id)))];
            if (await session() !== current || attempt !== probe) return result('changed', true, false, STALE);
            if (!models.length) return result('empty', true, true, '模型列表为空，请在连接器中确认账号可用模型。', endpoint);
            draft = { baseUrl, key, session: current, ticket: randomUUID() };
            return result('ready', true, true, '连接器已连接。', { ...endpoint, key: draft.ticket, models });
        } catch (error) {
            return result('unavailable', installed, running, error?.name === 'TimeoutError' || error?.name === 'AbortError'
                ? '连接器在 3 秒内未响应。' : '无法读取连接器状态或模型列表，请确认临时接口地址后重试。');
        }
    }
    async function assertSession(id) {
        let current;
        try { current = root && await session(); } catch { throw Error('无法读取连接器运行状态。'); }
        if (!current) throw Error(STOPPED);
        if (current !== id) throw Error(STALE);
    }
    async function resolveKey(ticket, profile) {
        const current = draft;
        if (!current || !ticket || current.ticket !== ticket || profile.protocol !== 'chat' || current.baseUrl !== profile.baseUrl)
            throw Error('接口或授权已变化，请重新检测连接器。');
        await assertSession(current.session);
        return current;
    }
    async function start() {
        if (platform !== 'win32' || !root) return result('unsupported', false, false, '本地连接器目前仅支持 Windows。');
        let installed = false;
        try {
            if (await session()) return result('running', true, true, bundledInstaller ?
                '连接器正在运行。如需切换到随包版本，请先退出旧窗口，再点启动连接器。' : '连接器已启动。');
            if (bundledInstaller) {
                if (await guiOpen()) return result('running', true, true, '请先退出已打开的连接器窗口，再启动随包版本。');
                const { path: file, bytes, sha256 } = bundledInstaller;
                const item = await stat(file);
                if (!item?.isFile() || item.size !== bytes || await digest(file) !== sha256)
                    return result('unavailable', false, false, '随包连接器校验失败，请重新安装完整的导演台。', { bundled: true });
                if (await openInstaller(file)) return result('unavailable', false, false, '无法打开随包连接器。', { bundled: true });
                return result('started', true, false, '已打开随包连接器，请在窗口中点击「登录 Codex」。');
            }
            const program = await installedProgram(path.join(root, 'App'));
            if (!program) {
                if (!downloadAvailable)
                    return result('not-installed', false, false, '下载地址尚未配置。请运行已取得的连接器 EXE，完成后重新检测。', { downloadAvailable });
                let file;
                try {
                    file = await downloadFile({ ...INSTALLER, url: downloadUrl }, downloadDirectory,
                        { fetch: request, signal: AbortSignal.timeout(300000) });
                } catch {
                    return result('unavailable', false, false, '连接器安装包下载或校验失败，请重试。');
                }
                if (await openInstaller(file))
                    return result('unavailable', false, false, '连接器安装包未能打开，请手动运行后重新检测。');
                return result('download', false, false, '图形安装器已打开，请完成安装后重新检测。');
            }
            installed = true;
            if ((!child || child.exitCode !== null || child.signalCode) && !await guiOpen()) child = await launch(program);
            return result('started', true, false, '连接器已打开，请完成登录并获取临时 API，然后重新检测。');
        } catch { return result('unavailable', installed, false, '连接器未能启动，请手动打开后重新检测。'); }
    }
    return { detect, assertSession, resolveKey, start() {
        starting ??= start().finally(() => { starting = null; });
        return starting;
    } };
}
module.exports = { createCodexConnector, publicEndpoint };
