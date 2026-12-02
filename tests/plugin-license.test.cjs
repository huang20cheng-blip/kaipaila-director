const { test } = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPairSync, sign, createHash } = require('node:crypto');
const { createPluginLicense } = require('../desktop/access/plugin-license.cjs');
const { parse, stringify } = require('../desktop/access/plugin-wire.cjs');
const { createCodexConnector } = require('../desktop/codex-connector.cjs');
const fs = require('node:fs/promises'), os = require('node:os'), path = require('node:path');

// Ephemeral issuer scoped to each test process. Production trust is never configurable from the UI.
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const { n, e } = publicKey.export({ format: 'jwk' });
const config = { modulus: n, exponent: e, issuer: 'sample-issuer', product_id: 'sample-product',
    license_kind: 'perpetual-v1', protocol: 'muki-license-tcp-v2' };
const time = 1800000000, device = 'd'.repeat(64);
const base = { iss: config.issuer, aud: config.product_id, device_id: device, iat: time, license_id: 'sample' };
const managed = { ...base, license_kind: 'managed-v1', binding_id: '12121212-1212-1212-1212-121212121212', license_revision: 4, exp: time + 300 };
function ticket(fields) {
    const b64 = s => Buffer.from(stringify(s)).toString('base64url');
    const data = b64({ alg: 'RS256' }) + '.' + b64(fields);
    return data + '.' + sign('RSA-SHA256', Buffer.from(data), privateKey).toString('base64url');
}
function fixture(value = '') {
    const f = { value, time, device, calls: [], writes: 0 };
    f.start = () => createPluginLicense({ config, now: () => f.time,
        request: async (cfg, body) => { f.calls.push(body.action); if (!f.reply) throw Error(); return f.reply; },
        transaction: async fn => { const result = await fn({ value: f.value, device: f.device });
            if ('value' in result) { if (f.diskFailure) throw Error('store'); f.value = result.value; f.writes++; }
            return result.result; } });
    return f;
}
const ok = token => ({ protocol: config.protocol, status: 200, token });

test('a device request remains available with a locked store and cannot grant entry', async () => {
    const modes = [];
    const api = createPluginLicense({ config, request: assert.fail, transaction: async (fn, deviceOnly) => {
        modes.push(deviceOnly);
        if (!deviceOnly) throw Error('locked');
        const answer = await fn({ device });
        assert.deepEqual(Object.keys(answer), ['result']);
        return answer.result;
    } });
    await assert.rejects(api.run('status'), /locked/);
    assert.deepEqual(await api.run('export'), { format: 'muki-device-request-v1', product_id: config.product_id, device_id: device, client_version: '2.1.0' });
    await assert.rejects(api.run('enter'), /locked/);
    assert.deepEqual(modes, [false, true, false]);
});

test('a previously activated machine opens offline and does not rebind or shorten its original term', async () => {
    const f = fixture(ticket({ ...base, license_kind: 'perpetual-v1' }));
    assert.deepEqual(await f.start().run('startup'), { allowed: true, expires: null, message: '' });
    f.time += 30 * 86400;
    assert.equal((await f.start().run('activate', 'unused')).allowed, true);
    assert.deepEqual(f.calls, ['check']); assert.equal(f.writes, 0);
    f.device = 'a'.repeat(64);
    assert.equal((await f.start().run('status')).allowed, false);
});
test('new activation shares a record with the plug-in, observes device limits and expires at the original second', async () => {
    const f = fixture(), api = f.start();
    assert.equal((await api.run('startup')).allowed, false);
    f.reply = { protocol: config.protocol, status: 403, error: { code: 'DEVICE_LIMIT_REACHED' } };
    await assert.rejects(api.run('activate', 'sample'), /名额/);
    assert.equal(f.writes, 0);
    f.reply = ok(ticket(managed));
    assert.equal((await api.run('activate', 'sample')).expires, time + 300);
    assert.equal(parse(f.value).format, 'muki-license-cache-v2');
    assert.equal((await f.start().run('status')).allowed, true);
    f.time += 300;
    assert.equal((await f.start().run('status')).allowed, false);
    await assert.rejects(api.run('activate', 'sample'), /有效签名/);
});
test('authenticated server revoke survives offline restart; unrelated denials and lower revisions do not replace a grant', async () => {
    const f = fixture(ticket(managed)), api = f.start();
    f.reply = ok(ticket({ ...managed, license_revision: 3, exp: time + 800 }));
    assert.equal((await api.run('startup')).expires, time + 300); assert.equal(f.writes, 0);
    const denial = { protocol: config.protocol, status: 403, error: { code: 'BINDING_REVOKED' }, license_id: base.license_id,
        binding_id: managed.binding_id, license_revision: 5 };
    f.reply = { ...denial, license_id: 'another' }; assert.equal((await api.run('startup')).allowed, true);
    f.reply = denial; assert.equal((await api.run('startup')).allowed, false);
    f.reply = null; assert.equal((await f.start().run('startup')).allowed, false);
    const wrapper = { format: 'muki-offline-license-v1', product_id: config.product_id, token: ticket(managed) };
    await assert.rejects(api.run('import', wrapper), /无效/);
    wrapper.token = ticket({ ...managed, license_revision: 6 });
    assert.equal((await api.run('import', wrapper)).allowed, true);
    assert.deepEqual(await api.run('export'), { format: 'muki-device-request-v1', product_id: config.product_id, device_id: device, client_version: '2.1.0' });
});
test('revocation still blocks the current process on a write failure; invalid signatures and products fail closed', async () => {
    const f = fixture(ticket(managed)), api = f.start();
    f.reply = { protocol: config.protocol, status: 403, error: { code: 'LICENSE_DISABLED' }, license_id: base.license_id,
        binding_id: managed.binding_id, license_revision: 4 };
    f.diskFailure = true;
    await assert.rejects(api.run('startup')); assert.equal((await api.run('status')).allowed, false);
    f.value = ticket({ ...managed, aud: 'other' }); assert.equal((await f.start().run('status')).allowed, false);
    const parts = ticket(managed).split('.'); parts[2] = 'AA';
    f.value = parts.join('.'); assert.equal((await f.start().run('status')).allowed, false);
    assert.throws(() => parse('{"exp":1,"\\u0065xp":2}'));
    assert.equal(stringify(parse('{"license_revision":9223372036854775807}')), '{"license_revision":9223372036854775807}');
});
test('the preview starts only its checked local connector and never contacts the public download', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'preview-connector-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'sample.exe'), bytes = Buffer.from('fixture');
    await fs.writeFile(file, bytes);
    const opened = [];
    const connector = createCodexConnector({ platform: 'win32', localAppData: dir,
        bundledInstaller: { path: file, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') },
        guiOpen: async () => false, openInstaller: async f => { opened.push(f); return ''; }, request: assert.fail });
    assert.equal((await connector.detect()).bundled, true);
    assert.equal((await connector.start()).state, 'started');
    await fs.writeFile(file, Buffer.from('changed'));
    assert.equal((await connector.start()).state, 'unavailable');
    assert.deepEqual(opened, [file]);
});
