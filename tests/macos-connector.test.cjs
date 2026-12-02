const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const { existsSync } = require('node:fs');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');
const { load, JSON_SCHEMA } = require('js-yaml');
const { createMacConnector } = require('../desktop/macos-connector.cjs');
const { binary, license, releases } = require('../desktop/macos-connector-release.cjs');

const run = promisify(execFile);
const staged = path.resolve(process.env.DIRECTOR_MAC_CONNECTOR_TEST_RESOURCES || '.audit/desktop-app/connector-mac');

async function makeProfile(t) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'director-mac-connector-test-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    return directory;
}

test('build catalog pins the two Darwin binaries and their upstream MIT notice', async () => {
    assert.deepEqual(Object.keys(releases), ['arm64', 'x64']);
    assert.match(releases.arm64.file, /_darwin_aarch64\.tar\.gz$/);
    assert.match(releases.x64.file, /_darwin_amd64\.tar\.gz$/);
    assert.notEqual(releases.arm64.binarySha256, releases.x64.binarySha256);
    assert.ok(Object.values(releases).every(item => item.member === binary && item.url.endsWith('/' + item.file)));
    const notice = await fs.readFile(path.join(__dirname, '../desktop/licenses/CLIProxyAPI.txt'), 'utf8');
    assert.match(notice, /MIT License/);
    assert.equal(Buffer.byteLength(notice), license.bytes);
});

test('unsupported and missing or invalid bundles never open a browser', async t => {
    const directory = await makeProfile(t);
    let opens = 0;
    const options = { directory, resources: directory, arch: 'arm64', openExternal: async () => { opens++; } };
    const other = createMacConnector({ ...options, platform: 'win32' });
    assert.equal((await other.start()).state, 'unsupported');
    const connector = createMacConnector({ ...options, platform: 'darwin' });
    assert.equal((await connector.detect()).state, 'not-installed');
    await fs.writeFile(path.join(directory, binary), 'invalid executable');
    assert.match((await connector.start()).reason, /校验失败/);
    assert.equal(opens, 0);
    await connector.close();
});

for (const arch of Object.keys(releases)) {
    const resources = path.join(staged, arch);
    test(`native ${arch} listener, synthetic OAuth return and saved channel lifecycle`, {
        skip: process.platform !== 'darwin' || !existsSync(path.join(resources, binary)), timeout: 30000,
    }, async t => {
        const directory = await makeProfile(t);
        const urls = [];
        let failBrowser = false, rejectCallback = false;
        let connector;
        const make = (withModels = false) => createMacConnector({
            directory, resources, arch,
            openExternal: async url => {
                urls.push(new URL(url));
                const argumentsForLsof = ['-nP', '-iTCP:1455', '-sTCP:LISTEN', '-Fn'];
                const { stdout } = await run('/usr/sbin/lsof', argumentsForLsof);
                const names = stdout.split('\n').filter(line => line.startsWith('n')).sort();
                assert.deepEqual(names, ['n127.0.0.1:1455', 'n[::1]:1455']);
                if (failBrowser) throw Error('synthetic browser failure');
            },
            localRequest: async (url, { key, method = 'GET', body } = {}) => {
                if (rejectCallback && url.endsWith('/oauth/callback')) return { status: 200, data: { status: 'error' } };
                const response = await fetch(url, { method, body, redirect: 'error', signal: AbortSignal.timeout(3000),
                    headers: { Authorization: 'Bearer ' + key, ...(body ? { 'Content-Type': 'application/json' } : {}) } });
                const data = response.ok ? await response.json() : null;
                if (withModels && url.endsWith('/v1/models') && response.ok)
                    data.data = [{ id: 'fixture-model' }, { id: key }, { id: 'fixture-model' }];
                return { status: response.status, data };
            },
        });
        connector = make();
        t.after(async () => { await connector.close(); });
        assert.equal((await connector.detect()).state, 'stopped');

        const blocker = net.createServer();
        await new Promise((resolve, reject) => blocker.once('error', reject).listen(1455, '127.0.0.1', resolve));
        try {
            assert.match((await connector.start()).reason, /1455.*已被占用/);
            assert.equal(urls.length, 0);
        } finally { await new Promise(resolve => blocker.close(resolve)); }

        failBrowser = true;
        assert.equal((await connector.start()).state, 'unavailable');
        await assert.rejects(fetch('http://127.0.0.1:1455/auth/callback', { signal: AbortSignal.timeout(1000) }));
        failBrowser = false;
        const count = urls.length;
        const [started, same] = await Promise.all([connector.start(), connector.start()]);
        assert.equal(started.state, 'started');
        assert.deepEqual(same, started);
        assert.equal(urls.length, count + 1);
        assert.equal((await connector.detect()).state, 'started');
        const root = path.join(directory, 'codex-connector-mac');
        const stateFile = path.join(root, 'proxy.yaml');
        const pausedPort = JSON.parse(await fs.readFile(stateFile, 'utf8')).server.port;
        await connector.suspend();
        await assert.rejects(fetch('http://127.0.0.1:1455/auth/callback', { signal: AbortSignal.timeout(1000) }));
        await assert.rejects(fetch('http://127.0.0.1:' + pausedPort + '/v1/models', { signal: AbortSignal.timeout(1000) }));
        assert.equal((await fs.readdir(root)).some(name => name.startsWith('runtime-')), false);
        assert.equal((await connector.start()).state, 'started');
        assert.ok(urls.at(-1).searchParams.get('state') !== urls.at(-2).searchParams.get('state'));
        const actual = urls.at(-1);
        assert.equal(actual.origin, 'https://auth.openai.com');
        assert.equal(actual.searchParams.get('redirect_uri'), 'http://localhost:1455/auth/callback');
        assert.equal(actual.searchParams.get('code_challenge_method'), 'S256');

        const wrong = await fetch('http://[::1]:1455/auth/callback?error=access_denied&state=synthetic-invalid');
        assert.equal(wrong.status, 400);
        await wrong.body.cancel();
        const params = new URLSearchParams({ state: actual.searchParams.get('state'), error: 'access_denied' });
        const ambiguous = await fetch('http://127.0.0.1:1455/auth/callback?' + params + '&code=synthetic');
        assert.equal(ambiguous.status, 400);
        assert.doesNotMatch(await ambiguous.text(), /已收到/);
        rejectCallback = true;
        const rejected = await fetch('http://127.0.0.1:1455/auth/callback?' + params);
        assert.equal(rejected.status, 502);
        assert.doesNotMatch(await rejected.text(), /已收到/);
        rejectCallback = false;
        const result = await fetch('http://127.0.0.1:1455/auth/callback?' + params);
        assert.equal(result.status, 200);
        assert.match(await result.text(), /已收到授权回调/);
        let status;
        for (let attempt = 0; attempt < 25; attempt++) {
            status = await connector.detect();
            if (status.state === 'signed-out') break;
            await delay(100);
        }
        assert.equal(status.state, 'signed-out');
        await assert.rejects(fetch('http://127.0.0.1:1455/auth/callback', { signal: AbortSignal.timeout(1000) }));

        // An inert marker and a fabricated list exercise handoff without an external provider call.
        const auths = path.join(root, 'auths');
        assert.equal((await fs.readdir(auths)).filter(file => file.endsWith('.json')).length, 0);
        await fs.writeFile(path.join(auths, 'test-marker.json'), '{}', { mode: 0o600 });
        await connector.close();
        connector = make(true);
        const legacyKey = randomBytes(32).toString('base64url');
        const legacySession = 'mac:' + createHash('sha256').update(pausedPort + ':' + legacyKey).digest('hex');
        await fs.writeFile(stateFile, JSON.stringify({ server: { port: pausedPort }, access: { 'api-keys': [legacyKey] } }), { mode: 0o600 });
        await connector.assertSession(legacySession);
        const legacyBase = 'http://127.0.0.1:' + pausedPort + '/v1';
        const legacyRequest = await fetch(legacyBase + '/models', { headers: { Authorization: 'Bearer ' + legacyKey } });
        assert.equal(legacyRequest.status, 200);
        await legacyRequest.body.cancel();
        const migrated = JSON.parse(await fs.readFile(stateFile, 'utf8'));
        assert.deepEqual(migrated, { server: { port: pausedPort }, legacySession });
        const detected = await connector.detect();
        assert.equal(detected.state, 'ready');
        assert.deepEqual(detected.models, ['fixture-model']);
        const profile = { baseUrl: detected.baseUrl, protocol: 'chat' };
        await assert.rejects(connector.resolveKey(detected.key, { ...profile, baseUrl: 'https://example.invalid' }));
        const grant = await connector.resolveKey(detected.key, profile);
        assert.ok(!JSON.stringify(detected).includes(grant.key));
        await connector.assertSession(grant.session);
        const relayStarted = urls.length;
        assert.equal((await connector.start()).state, 'ready');
        assert.equal(urls.length, relayStarted);
        async function verifyChannel() {
            const state = await fs.readFile(stateFile, 'utf8');
            assert.ok(!state.includes(grant.key) && !state.includes(legacyKey));
            const work = (await fs.readdir(root)).filter(name => name.startsWith('runtime-'));
            assert.equal(work.length, 1);
            const privateYaml = path.join(root, work[0], 'proxy.yaml');
            const privateConfig = await fs.readFile(privateYaml, 'utf8');
            assert.ok(!privateConfig.includes(grant.key) && !privateConfig.includes(legacyKey));
            const config = load(privateConfig, { schema: JSON_SCHEMA });
            const backendKey = config.access['api-keys'][0];
            assert.ok(backendKey && backendKey !== grant.key && backendKey !== legacyKey);
            assert.equal((await fs.stat(privateYaml)).mode & 0o777, 0o600);
            assert.ok(!(await fs.readdir(path.dirname(privateYaml))).some(name => /log/i.test(name)));
            const request = async (route, key, options = {}) => {
                const response = await fetch(profile.baseUrl + route, {
                    ...options, headers: { ...options.headers, ...(key ? { Authorization: 'Bearer ' + key } : {}) },
                });
                await response.body?.cancel();
                return response.status;
            };
            assert.equal(await request('/models', grant.key), 200);
            assert.equal(await request('/models', undefined), 401);
            assert.equal(await request('/models', backendKey), 401);
            assert.equal(await request('/v8/management/credentials', grant.key), 404);
            // Malformed data requests are rejected by the native child without invoking a provider.
            assert.equal(await request('/chat/completions', grant.key, {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{',
            }), 400);
        }
        await verifyChannel();
        await connector.suspend();
        assert.equal((await fs.readdir(root)).some(name => name.startsWith('runtime-')), false);
        await assert.rejects(fetch(profile.baseUrl + '/models', { signal: AbortSignal.timeout(1000) }));
        await connector.assertSession(grant.session);
        await verifyChannel();
        await connector.close();
        assert.equal((await connector.start()).state, 'unsupported');
        assert.equal((await fs.readdir(root)).some(name => name.startsWith('runtime-')), false);
        await assert.rejects(fetch(profile.baseUrl + '/models', { signal: AbortSignal.timeout(1000) }));
        connector = make(true);
        const occupied = net.createServer();
        await new Promise((resolve, reject) => occupied.once('error', reject).listen(detected.port, '127.0.0.1', resolve));
        try {
            await assert.rejects(connector.assertSession(grant.session), /已保存的本机渠道端口被占用/);
            assert.equal(JSON.parse(await fs.readFile(stateFile, 'utf8')).server.port, detected.port);
        } finally { await new Promise(resolve => occupied.close(resolve)); }
        await connector.assertSession(grant.session);
        await verifyChannel();
        const afterRestart = await connector.detect({}, grant);
        assert.equal(afterRestart.baseUrl, profile.baseUrl);
        assert.equal((await connector.resolveKey(afterRestart.key, profile)).key, grant.key);
        await assert.rejects(connector.resolveKey(detected.key, profile));
        await fs.unlink(path.join(auths, 'test-marker.json'));
        await assert.rejects(connector.assertSession(grant.session));
    });
}
