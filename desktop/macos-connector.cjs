const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const { promisify } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');
const { execFile, spawn } = require('node:child_process');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { load, JSON_SCHEMA } = require('js-yaml');
const { digest } = require('./video-reconstruction/download.cjs');
const { binary, releases } = require('./macos-connector-release.cjs');

const run = promisify(execFile);
const port = 1455;
const management = '/v8/management';
const changed = '连接器会话已变化，请重新检测并保存渠道。';
const signedOut = '连接器尚未登录，请启动随包连接器完成授权。';
const bundled = (state, installed, running, reason, details) => ({
    state, installed, running, reason, port: null, baseUrl: '', key: null, models: [], bundled: true, ...details,
});
const randomKey = () => randomBytes(32).toString('base64url');
const validState = state => typeof state === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(state);
const alive = child => child?.pid && child.exitCode === null && child.signalCode === null && !child.killed;
const validKey = key => typeof key === 'string' && /^[A-Za-z0-9_-]{43}$/.test(key);
const validService = service => Number.isInteger(service) && service >= 1024 && service <= 65535 && service !== port;
const keyHash = (service, key) => createHash('sha256').update(service + ':' + key).digest('hex');
const sessionFor = (service, key) => 'mac:' + service + ':' + keyHash(service, key);
const portBusy = '已保存的本机渠道端口被占用，请结束占用该端口的程序后重试。';

async function stat(file) {
    try { return await fs.lstat(file); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function listen(server, host, port) {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen({ host, port, ...(host === '::1' ? { ipv6Only: true } : {}) }, () => {
            server.removeListener('error', reject);
            resolve(server.address().port);
        });
    });
}

async function freePort() {
    const server = net.createServer();
    const port = await listen(server, '127.0.0.1', 0);
    await new Promise(resolve => server.close(resolve));
    return port;
}

async function listeners(port, pid) {
    try {
        const args = ['-nP', ...(pid ? ['-a', '-p', String(pid)] : []), `-iTCP:${port}`, '-sTCP:LISTEN', '-Fn'];
        const { stdout } = await run('/usr/sbin/lsof', args, { timeout: 1800 });
        return stdout.split('\n').filter(line => line.startsWith('n')).map(line => line.slice(1));
    } catch (error) { if (error.code === 1 && !error.stderr) return []; throw error; }
}

function requestJson(url, { key, method = 'GET', body } = {}) {
    const headers = { Authorization: 'Bearer ' + key };
    if (body) Object.assign(headers, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    return new Promise((resolve, reject) => {
        const request = http.request(url, { agent: false, method, headers, signal: AbortSignal.timeout(3000) }, async response => {
            try {
                const status = response.statusCode;
                if (status < 200 || status >= 300) { response.resume(); resolve({ status }); return; }
                let text = '';
                response.setEncoding('utf8');
                for await (const part of response) {
                    text += part;
                    if (text.length > 1000000) throw Error('连接器响应过大。');
                }
                resolve({ status, data: text ? JSON.parse(text) : null });
            } catch (error) { reject(error); }
        });
        request.on('error', reject);
        request.end(body);
    });
}

function verifyOAuthUrl(value, state) {
    const url = new URL(value);
    const fields = url.searchParams;
    const redirect = new URL(fields.get('redirect_uri'));
    if (url.origin !== 'https://auth.openai.com' || url.pathname !== '/oauth/authorize' || url.username || url.password || url.hash ||
        !['localhost', '127.0.0.1', '[::1]'].includes(redirect.hostname) || redirect.protocol !== 'http:' ||
        redirect.port !== String(port) || redirect.pathname !== '/auth/callback' || redirect.username || redirect.password || redirect.search || redirect.hash ||
        fields.getAll('redirect_uri').length !== 1 || fields.getAll('state').length !== 1 || fields.get('state') !== state ||
        fields.get('code_challenge_method') !== 'S256' || !fields.get('code_challenge')) throw Error('连接器返回的授权地址无效。');
    return url.toString();
}

function stopChild(child) {
    if (!alive(child)) return Promise.resolve();
    return new Promise(resolve => {
        const timer = setTimeout(() => child.kill('SIGKILL'), 2000);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
        child.kill();
    });
}

function relayRequest(current, request, response) {
    const end = status => {
        request.resume();
        response.writeHead(status, { 'Cache-Control': 'no-store' }).end();
    };
    const route = request.url;
    if ((route !== '/v1/models' || request.method !== 'GET') &&
        (route !== '/v1/chat/completions' || request.method !== 'POST')) return end(404);
    const key = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(request.headers.authorization || '')?.[1];
    if (request.headers.host !== '127.0.0.1:' + current.service || !key || !current.verifiers.has(keyHash(current.service, key)))
        return end(401);
    if (current.releasing || !alive(current.child)) return end(503);
    const headers = { Authorization: 'Bearer ' + current.backendKey };
    for (const name of ['accept', 'content-type', 'content-length'])
        if (request.headers[name]) headers[name] = request.headers[name];
    const upstream = http.request(current.origin + route, { agent: false, method: request.method, headers }, result => {
        const headers = { 'cache-control': 'no-store' };
        for (const name of ['content-type', 'content-encoding', 'retry-after'])
            if (result.headers[name]) headers[name] = result.headers[name];
        response.writeHead(result.statusCode, headers);
        result.on('error', () => response.destroy());
        result.pipe(response);
    });
    upstream.on('error', () => {
        if (response.destroyed || response.writableEnded) return;
        if (response.headersSent) response.destroy();
        else end(502);
    });
    request.on('error', () => upstream.destroy());
    response.on('close', () => upstream.destroy());
    request.pipe(upstream);
}

function releaseRuntime(current) {
    if (!current.releasing) {
        const relay = new Promise(resolve => {
            if (!current.relay) { resolve(); return; }
            current.relay.close(() => resolve());
            current.relay.closeAllConnections();
        });
        current.verifiers.clear();
        current.channelKey = null;
        current.releasing = Promise.all([relay, stopChild(current.child)]).then(async () => {
            if (current.work) await fs.rm(current.work, { recursive: true, force: true });
        });
    }
    return current.releasing;
}

function createMacConnector({ directory, resources, openExternal, platform = process.platform, arch = process.arch,
    localRequest = requestJson } = {}) {
    const release = releases[arch];
    const supported = platform === 'darwin' && release && path.isAbsolute(directory || '') && path.isAbsolute(resources || '');
    const root = supported && path.join(directory, 'codex-connector-mac');
    const auths = root && path.join(root, 'auths');
    const executable = supported && path.join(resources, binary);
    let runtime = null, launch = null, starting = null, stopping = null, oauth = null, draft = null, probe = 0, generation = 0, closed = false;
    const active = epoch => !closed && epoch === generation;
    const missing = () => bundled('not-installed', false, false, '随包连接器缺失，请重新安装完整的导演台。');
    const unavailable = reason => bundled('unavailable', true, Boolean(alive(runtime?.child)), reason);
    const initial = async () => {
        if (!supported || closed) return bundled('unsupported', false, false, '当前环境无法运行 Mac 连接器。');
        if (process.platform === 'darwin' && Number.parseInt(require('node:os').release(), 10) < 24)
            return bundled('unsupported', false, false, '随包连接器需要 macOS 15 或更高版本。其他渠道仍可在下方配置。');
        if (!(await stat(executable))?.isFile()) return missing();
    };

    async function hasAccount() {
        const folder = await stat(auths);
        if (!folder) return false;
        if (!folder.isDirectory()) throw Error('连接器授权目录无效。');
        const entries = await fs.readdir(auths, { withFileTypes: true });
        return entries.some(item => item.isFile() && item.name.endsWith('.json'));
    }

    async function prepareRuntime(current) {
        for (const folder of [root, auths]) {
            await fs.mkdir(folder, { recursive: true, mode: 0o700 });
            if (!(await fs.lstat(folder)).isDirectory()) throw Error('连接器数据目录无效。');
            await fs.chmod(folder, 0o700);
        }
        const stateFile = path.join(root, 'proxy.yaml');
        const previous = await stat(stateFile);
        if (previous && (!previous.isFile() || previous.size > 16384)) throw Error('连接器配置无效。');
        const stored = previous ? load(await fs.readFile(stateFile, 'utf8'), { schema: JSON_SCHEMA }) ?? {} : {};
        const savedPort = validService(stored.server?.port) ? stored.server.port : 0;
        const legacyKey = stored.access?.['api-keys']?.[0];
        // R1 saved the channel key in this file. Retain only its one-way verifier for existing saved channels.
        current.legacySession = savedPort && validKey(legacyKey) ? 'mac:' + keyHash(savedPort, legacyKey)
            : (savedPort && /^mac:[0-9a-f]{64}$/.test(stored.legacySession) ? stored.legacySession : '');
        async function saveEndpoint(service) {
            const temporary = path.join(root, randomUUID() + '.tmp');
            const state = { server: { port: service }, ...(current.legacySession ? { legacySession: current.legacySession } : {}) };
            try {
                await fs.writeFile(temporary, JSON.stringify(state), { mode: 0o600, flag: 'wx' });
                await fs.rename(temporary, stateFile);
            } finally { await fs.rm(temporary, { force: true }); }
        }
        if (previous) await saveEndpoint(savedPort);
        current.relay = http.createServer({ headersTimeout: 5000 }, (request, response) => relayRequest(current, request, response));
        current.service = await listen(current.relay, '127.0.0.1', savedPort);
        if (!savedPort) await saveEndpoint(current.service);

        current.backendPort = await freePort();
        current.origin = 'http://127.0.0.1:' + current.backendPort;
        current.work = await fs.mkdtemp(path.join(root, 'runtime-'));
        const file = path.join(current.work, 'proxy.yaml');
        const config = {
            server: { host: '127.0.0.1', port: current.backendPort, 'commercial-mode': true, discovery: { enabled: false } },
            management: { 'allow-remote': false, 'disable-control-panel': true, 'disable-auto-update-panel': true },
            access: { 'api-keys': [current.backendKey] }, oauth: { 'auth-dir': auths },
            routing: { retry: { 'request-retry': 0, 'max-retry-credentials': 1, 'max-retry-interval': 0 } },
            observability: { logs: { debug: false, 'logging-to-file': false, 'request-log': false } },
        };
        await fs.writeFile(file, JSON.stringify(config), { mode: 0o600, flag: 'wx' });
        return file;
    }

    function ensureRuntime(epoch) {
        if (!active(epoch)) return Promise.reject(Error('连接器已暂停或关闭。'));
        if (stopping) return stopping.then(() => ensureRuntime(epoch));
        if (launch) return launch;
        if (alive(runtime?.child)) return Promise.resolve(runtime);
        launch = (async () => {
            const stat = await fs.lstat(executable);
            if (!stat.isFile() || stat.size !== release.binaryBytes || await digest(executable) !== release.binarySha256)
                throw Error('随包连接器校验失败，请重新安装完整的导演台。');
            if (!active(epoch)) throw Error('连接器已暂停或关闭。');
            const current = { admin: randomKey(), backendKey: randomKey(), channelKey: randomKey(), verifiers: new Set() };
            try {
                const file = await prepareRuntime(current);
                if (!active(epoch)) throw Error('连接器已暂停或关闭。');
                const child = current.child = spawn(executable, ['-config', file, '-local-model'], {
                    cwd: current.work, stdio: 'ignore', env: { PATH: '/usr/bin:/bin', MANAGEMENT_PASSWORD: current.admin },
                });
                runtime = current;
                child.on('error', () => {});
                child.once('exit', () => {
                    if (oauth?.runtime === current) dispose(oauth);
                    if (runtime === current) { runtime = null; draft = null; }
                    void releaseRuntime(current).catch(() => {});
                });
                const deadline = Date.now() + 6500;
                while (active(epoch) && alive(child) && Date.now() < deadline) {
                    if ((await listeners(current.backendPort, child.pid)).includes('127.0.0.1:' + current.backendPort) &&
                        (await localRequest(current.origin + '/v1/models', { key: current.backendKey })).status === 200 &&
                        active(epoch) && alive(child)) return current;
                    await delay(100);
                }
                throw Error('本机连接器未能启动，请重新检测。');
            } catch (error) {
                await releaseRuntime(current);
                if (runtime === current) runtime = null;
                if (error.code === 'EADDRINUSE') throw Error(portBusy);
                throw error;
            }
        })().finally(() => { launch = null; });
        return launch;
    }

    const manage = (current, endpoint, options) => localRequest(current.origin + management + endpoint, { key: current.admin, ...options });
    const query = flow => '?' + new URLSearchParams({ state: flow.state });

    function dispose(flow) {
        if (oauth === flow) oauth = null;
        clearTimeout(flow.timer);
        for (const server of flow.listeners) server.close();
    }

    async function cancel(flow) {
        dispose(flow);
        if (validState(flow.state) && alive(flow.runtime.child))
            await manage(flow.runtime, '/oauth/session' + query(flow), { method: 'DELETE' }).catch(() => {});
    }

    async function prepareCallback(flow, epoch) {
        for (const host of ['127.0.0.1', '::1']) {
            const server = http.createServer({ requestTimeout: 5000, headersTimeout: 5000, keepAliveTimeout: 1000 }, (request, response) => {
                void completeCallback(flow, request, response).catch(() => response.destroy());
            });
            try { await listen(server, host, port); }
            catch (error) {
                if (host === '::1' && ['EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes(error.code)) continue;
                throw error;
            }
            if (!active(epoch) || oauth !== flow) {
                server.close();
                throw Error('连接器已暂停或关闭。');
            }
            flow.listeners.push(server);
        }
    }

    async function completeCallback(flow, request, response) {
        const reply = (status, text) => {
            response.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' });
            response.end(text);
        };
        const url = new URL(request.url, 'http://localhost');
        const state = url.searchParams.get('state');
        const codes = url.searchParams.getAll('code'), errors = url.searchParams.getAll('error');
        const validCode = codes.length === 1 && codes[0].length > 0 && codes[0].length <= 2048 && !errors.length;
        const validError = errors.length === 1 && errors[0].length > 0 && !codes.length;
        if (request.method !== 'GET' || url.pathname !== '/auth/callback') { reply(404, '授权回调地址无效。'); return; }
        if (![`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`].includes(request.headers.host) ||
            flow !== oauth || flow.handling || !validState(state) || state !== flow.state || url.searchParams.getAll('state').length !== 1 ||
            (!validCode && !validError)) {
            reply(400, '此授权回调无效或已失效。请返回导演台重试。'); return;
        }
        flow.handling = true;
        try {
            const upstream = await manage(flow.runtime, '/oauth/callback', {
                method: 'POST', body: JSON.stringify({ provider: 'codex', state, ...(validError ? { error: 'access_denied' } : { code: codes[0] }) }),
            });
            if (upstream.status !== 200 || upstream.data?.status !== 'ok' || flow !== oauth) throw Error();
            flow.received = true;
            reply(200, '已收到授权回调。请返回导演台，点击「检测连接器」。');
            for (const server of flow.listeners) server.close();
        } catch {
            flow.handling = false;
            reply(502, '连接器未能处理授权回调。请返回导演台重试。');
        }
    }

    async function start(epoch) {
        try {
            const unavailableHere = await initial();
            if (unavailableHere) return unavailableHere;
            const current = await ensureRuntime(epoch);
            const account = await hasAccount();
            if (!active(epoch)) return unavailable('连接器已暂停或关闭。');
            if (account || oauth?.handling) return await detect();
            if (oauth) await cancel(oauth);
            if (!active(epoch)) return unavailable('连接器已暂停或关闭。');
            const flow = oauth = { runtime: current, listeners: [] };
            try {
                flow.binding = prepareCallback(flow, epoch);
                await flow.binding;
                const { data } = await manage(current, '/oauth/auth-url?provider=codex');
                if (validState(data?.state)) flow.state = data.state;
                if (data?.status !== 'ok' || !flow.state) throw Error('无法准备 Codex 授权。');
                const url = verifyOAuthUrl(data.url, flow.state);
                if (!active(epoch) || oauth !== flow || !alive(current.child)) throw Error('连接器已暂停或关闭。');
                flow.timer = setTimeout(() => { void cancel(flow); }, 7 * 60 * 1000);
                flow.timer.unref();
                await openExternal(url);
                if (!active(epoch)) return unavailable('连接器已暂停或关闭。');
                return bundled('started', true, true, '请在打开的浏览器完成 Codex 授权，再返回检测连接器。');
            } catch (error) {
                await cancel(flow);
                return unavailable(error.code === 'EADDRINUSE'
                    ? '本机授权端口 1455 已被占用，请结束占用该端口的授权流程后重试。'
                    : '未能打开 Codex 授权。请检查默认浏览器，再点启动随包连接器重试。');
            }
        } catch (error) {
            return unavailable(error.message === '随包连接器校验失败，请重新安装完整的导演台。' || error.message === portBusy
                ? error.message : '本机连接器未能启动，请重新检测。');
        }
    }

    async function detect(_input = {}, saved = null) {
        const epoch = generation;
        const attempt = ++probe;
        draft = null;
        try {
            const unavailableHere = await initial();
            if (unavailableHere) return unavailableHere;
            const account = await hasAccount();
            if (!account && !launch && !alive(runtime?.child))
                return bundled('stopped', true, false, signedOut);
            const current = await ensureRuntime(epoch);
            const flow = oauth;
            if (flow?.runtime === current && flow.state) {
                const { data } = await manage(current, '/oauth/status' + query(flow));
                if (!active(epoch)) return unavailable('连接器已暂停或关闭。');
                if (data?.status === 'wait' && !account)
                    return bundled('started', true, true, flow.received ? '已收到回调，正在确认 Codex 授权。' : '请在浏览器完成 Codex 授权。');
                if (data?.status !== 'wait') dispose(flow);
            }
            if (!await hasAccount()) return bundled('signed-out', true, true, signedOut);
            const baseUrl = 'http://127.0.0.1:' + current.service + '/v1';
            const { status, data } = await localRequest(current.origin + '/v1/models', { key: current.backendKey });
            if (status !== 200 || !Array.isArray(data?.data)) return unavailable('连接器未能返回模型列表。');
            const savedHash = saved?.baseUrl === baseUrl && validKey(saved.key) ? keyHash(current.service, saved.key) : '';
            const key = savedHash && (saved.session === 'mac:' + current.service + ':' + savedHash ||
                (saved.session === current.legacySession && saved.session === 'mac:' + savedHash)) ? saved.key : current.channelKey;
            if (!active(epoch) || attempt !== probe || current !== runtime || !alive(current.child)) return bundled('changed', true, false, changed);
            const models = [...new Set(data.data.map(item => item?.id).filter(id => typeof id === 'string' &&
                id.trim() === id && id.length > 0 && id.length <= 150 && !id.includes(key) && !id.includes(current.backendKey) && !/[\x00-\x1f]/.test(id)))];
            if (!models.length) return bundled('empty', true, true, '模型列表为空，请确认 Codex 账号可用模型。');
            draft = { baseUrl, key, session: sessionFor(current.service, key), ticket: randomUUID() };
            return bundled('ready', true, true, 'Mac 连接器已连接。', { baseUrl, port: current.service, key: draft.ticket, models });
        } catch (error) {
            return unavailable(error.message === portBusy ? portBusy : '无法读取 Mac 连接器或模型列表，请重新检测。');
        }
    }

    async function assertSession(id) {
        const epoch = generation;
        if (!supported || closed || typeof id !== 'string' || !/^mac:(?:[0-9]{4,5}:)?[0-9a-f]{64}$/.test(id) || !await hasAccount()) throw Error(changed);
        const current = await ensureRuntime(epoch);
        if (!active(epoch) || !alive(current.child) || !(id.startsWith('mac:' + current.service + ':') || id === current.legacySession))
            throw Error(changed);
        current.verifiers.add(id.slice(-64));
    }

    function suspend() {
        if (stopping) return stopping;
        generation++;
        draft = null; starting = null;
        const flow = oauth;
        if (flow) {
            dispose(flow);
            for (const server of flow.listeners) server.closeAllConnections();
        }
        const cleanup = runtime ? releaseRuntime(runtime) : null;
        stopping = Promise.allSettled([launch, cleanup, flow?.binding]).then(async () => {
            await cleanup;
        }).finally(() => { stopping = null; });
        return stopping;
    }

    return {
        detect, assertSession, suspend,
        start() {
            if (starting) return starting;
            const attempt = starting = start(generation).finally(() => { if (starting === attempt) starting = null; });
            return attempt;
        },
        async resolveKey(ticket, profile) {
            const grant = draft;
            if (!grant || grant.ticket !== ticket || profile.protocol !== 'chat' || grant.baseUrl !== profile.baseUrl) throw Error(changed);
            await assertSession(grant.session);
            if (draft !== grant) throw Error(changed);
            return grant;
        },
        close() {
            closed = true;
            return suspend();
        },
    };
}

module.exports = { createMacConnector };
