const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createCodexConnector, publicEndpoint } = require('../desktop/codex-connector.cjs');
const { createAIHost } = require('../desktop/ai-host.cjs');

async function setup(t, options = {}) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kaipaila-connector-test-'));
    t.after(async () => {
        assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
        assert.match(path.basename(root), /^kaipaila-connector-test-/);
        await fs.rm(root, { recursive: true, force: true });
    });
    const app = path.join(root, 'KaipailaCodexConnector'), data = path.join(app, 'Data', 'codex-account');
    const runtime = path.join(app, 'App', 'cafedead123456789012');
    const config = path.join(data, 'proxy.yaml');
    const connector = createCodexConnector({ localAppData: root, platform: 'win32', guiOpen: async () => false, ...options });
    return { root, app, data, runtime, config, connector,
        async install() {
            for (const name of ['bundle.ok', 'python/pythonw.exe', 'app/main.py']) {
                const file = path.join(runtime, name);
                await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, '');
            }
        },
        async running(account) {
            await fs.mkdir(path.join(data, 'auths'), { recursive: true });
            await fs.writeFile(config, 'server:\n  host: 127.0.0.1\n  port: 29106\n');
            if (account) await fs.writeFile(path.join(data, 'auths', 'fixture.json'), '');
        },
    };
}
const publicUrl = 'http://127.0.0.1:29107/v1';
test('installed, stopped, signed out, unconfigured download, and launch use the actual graphical bundle', async t => {
    const launches = [];
    const f = await setup(t, { launch: async program => { launches.push(program); return { exitCode: null }; } });
    assert.equal((await f.connector.detect()).state, 'not-installed');
    let downloads = 0, installersOpened = 0;
    const invalidDownload = createCodexConnector({ localAppData: f.root, platform: 'win32',
        downloadUrl: 'https://connector.example.invalid/installer.exe', downloadDirectory: path.join(f.root, 'downloads'),
        request: async () => { downloads++; return new Response('incomplete'); },
        openInstaller: async () => { installersOpened++; return ''; } });
    assert.match((await invalidDownload.start()).reason, /下载或校验失败/);
    assert.equal(downloads, 1); assert.equal(installersOpened, 0);
    await f.install(); assert.equal((await f.connector.detect()).state, 'stopped');
    const started = await Promise.all([f.connector.start(), f.connector.start()]);
    assert.ok(started.every(value => value.state === 'started'));
    assert.equal(launches.length, 1);
    assert.equal(launches[0].exe, path.join(f.runtime, 'python', 'pythonw.exe'));
    assert.equal(launches[0].main, path.join(f.runtime, 'app', 'main.py'));
    await f.running(false); assert.equal((await f.connector.detect()).state, 'signed-out');
    assert.equal((await f.connector.start()).state, 'running');
});
test('empty download URL offers installation instructions without network or launcher access', async t => {
    const calls = [];
    const f = await setup(t, { downloadUrl: '', request: () => calls.push('network'),
        openInstaller: () => calls.push('installer'), launch: () => calls.push('launch') });
    const detected = await f.connector.detect();
    assert.equal(detected.state, 'not-installed');
    assert.equal(detected.downloadAvailable, false);
    assert.match(detected.reason, /下载地址尚未配置/);
    const help = await f.connector.start();
    assert.equal(help.downloadAvailable, false);
    assert.match(help.reason, /运行.*EXE.*重新检测/);
    assert.deepEqual(calls, []);
    const configured = createCodexConnector({ localAppData: f.root, platform: 'win32',
        downloadUrl: 'https://connector.example.invalid/installer.exe' });
    assert.equal((await configured.detect()).downloadAvailable, true);
});
test('default chat model skips media and embeddings, preserves list order and falls back to the first', async () => {
    const { preferredChatModel } = await import('../src/ui/ai-connector.ts');
    const media = ['provider/IMAGE-latest', 'dall-e-3', 'dalle', 'tts-1', 'whisper', 'embedding-2', 'video-model'];
    const models = [...media, 'provider/chat-a', 'other-chat'];
    assert.equal(preferredChatModel(models), 'provider/chat-a');
    assert.deepEqual(models, [...media, 'provider/chat-a', 'other-chat']);
    assert.equal(preferredChatModel(media), media[0]);
    assert.equal(preferredChatModel([]), '');
});
test('public grant only, bound to a loopback destination; malformed YAML, empty lists, denied, timeout stay readable', async t => {
    const key = randomUUID();
    let response = () => Response.json({ data: [] }), calls = 0;
    const f = await setup(t, { request: async (url, options) => {
        calls++; assert.equal(url, publicUrl + '/models'); assert.equal(options.redirect, 'error');
        assert.ok(options.headers.Authorization === 'Bearer ' + key); assert.ok(options.signal instanceof AbortSignal);
        return response();
    } });
    await f.running(true);
    for (const url of ['https://elsewhere.invalid/v1', publicUrl + '?q=x', 'http://x@127.0.0.1:29107/v1', publicUrl + '/responses'])
        assert.equal(publicEndpoint(url), '');
    const probe = () => f.connector.detect({ baseUrl: publicUrl, key });
    assert.equal((await f.connector.detect()).state, 'pair');
    const internal = await f.connector.detect({ baseUrl: 'http://127.0.0.1:29106/v1', key });
    assert.equal(internal.state, 'pair'); assert.equal(calls, 0);
    assert.equal((await probe()).state, 'empty');
    response = () => new Response(null, { status: 401 }); assert.equal((await probe()).state, 'unauthorized');
    response = () => { throw new DOMException('synthetic', 'TimeoutError'); };
    assert.match((await probe()).reason, /3 秒/);
    response = () => Response.json({ data: [{ id: 'model-a' }, { id: key }, null, { id: 'model-a' }, { id: 'model-b' }] });
    const ok = await probe();
    assert.deepEqual(ok.models, ['model-a', 'model-b']); assert.equal(ok.port, 29107);
    assert.equal(ok.state, 'ready'); assert.ok(!JSON.stringify(ok).includes(key));
    const grant = await f.connector.resolveKey(ok.key, { baseUrl: publicUrl, protocol: 'chat' });
    assert.ok(grant.key === key);
    await assert.rejects(f.connector.resolveKey(ok.key, { baseUrl: 'https://other.invalid', protocol: 'chat' }));
    await fs.writeFile(f.config, 'server: [' + key);
    const invalid = await probe(); assert.equal(invalid.state, 'unavailable'); assert.ok(!JSON.stringify(invalid).includes(key));
});
test('save, restart, and close preserve the channel and protected grant without returning the bearer', async t => {
    const key = randomUUID(), encrypted = Buffer.from(randomUUID());
    const f = await setup(t, { request: async () => Response.json({ data: [{ id: 'demo' }] }) });
    await f.install(); await f.running(true);
    const deps = { directory: path.join(f.root, 'director'), connector: f.connector,
        safeStorage: { isEncryptionAvailable: () => true, encryptString(value) { assert.ok(value === key); return encrypted; },
            decryptString(value) { assert.ok(encrypted.equals(value)); return key; } } };
    const host = createAIHost(deps);
    const ready = await host.detectConnector({ baseUrl: publicUrl, key });
    const [channel] = await host.configure({ name: 'Codex 本地连接器', protocol: 'chat', baseUrl: publicUrl,
        model: 'demo', remember: true, connectorTicket: ready.key });
    assert.ok(channel.remembered && channel.codexConnector); assert.ok(!JSON.stringify(channel).includes(key));
    const disk = await fs.readFile(path.join(deps.directory, 'ai-channels.json'), 'utf8');
    assert.ok(!disk.includes(key)); assert.ok(disk.includes(encrypted.toString('base64')));
    const newConnector = createCodexConnector({ localAppData: f.root, platform: 'win32',
        request: async (_, options) => { assert.ok(options.headers.Authorization === 'Bearer ' + key); return Response.json({ data: [{ id: 'demo' }] }); } });
    const reopened = createAIHost({ ...deps, connector: newConnector });
    assert.equal((await reopened.detectConnector({ profileId: channel.id })).state, 'ready');
    await fs.unlink(f.config); assert.equal((await reopened.detectConnector({ profileId: channel.id })).state, 'stopped');
    await assert.rejects(reopened.test(channel.id), /连接器未运行/); assert.equal((await reopened.list())[0].id, channel.id);
    await f.running(true);
    assert.equal((await reopened.detectConnector({ profileId: channel.id })).state, 'pair');
    await assert.rejects(reopened.test(channel.id), /会话已变化/);
});
