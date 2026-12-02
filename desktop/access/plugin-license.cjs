const { createPublicKey, verify } = require('node:crypto');
const wire = require('./plugin-wire.cjs');
const released = require('./plugin-public.json');
const revocations = new Set(['LICENSE_DISABLED', 'LICENSE_DELETED', 'LICENSE_EXPIRED', 'BINDING_REVOKED', 'REVISION_REVOKED', 'LEGACY_BINDING_REVOKED']);
const errors = { INVALID_ACTIVATION_CODE: '激活码无效，请核对后重试。', DEVICE_LIMIT_REACHED: '此激活码的设备名额已满。',
    LICENSE_DISABLED: '此授权已停用。', LICENSE_DELETED: '此授权已删除。', LICENSE_EXPIRED: '此授权已到期。' };
const exact = (object, keys) => object && typeof object === 'object' && !Array.isArray(object) &&
    Object.keys(object).length === keys.length && keys.every(k => Object.hasOwn(object, k));
const integer = n => (typeof n === 'bigint' || Number.isSafeInteger(n)) && n >= 0 && n <= 9223372036854775807n;
const nonempty = s => typeof s === 'string' && Boolean(s.trim());
const binding = s => typeof s === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(s) &&
    s !== '00000000-0000-0000-0000-000000000000';
const deniedFields = ['license_id', 'binding_id', 'license_revision'];
function readRecord(value) {
    if (!value.startsWith('{')) return { token: value, denials: [] };
    const c = wire.parse(value);
    if (!exact(c, ['format', 'token', 'denials']) || c.format !== 'muki-license-cache-v2' ||
        typeof c.token !== 'string' || !Array.isArray(c.denials) || c.denials.length > 256 ||
        c.denials.some(d => !exact(d, deniedFields) || !nonempty(d.license_id) || (d.binding_id !== null &&
        typeof d.binding_id !== 'string') || !integer(d.license_revision) || d.license_revision < 1)) throw Error('插件授权记录无法读取。');
    return c;
}
function remember(list, denial) {
    const old = list.find(d => d.license_id === denial.license_id && d.binding_id === denial.binding_id);
    if (!old) list.push({ ...denial });
    else if (denial.license_revision > old.license_revision) old.license_revision = denial.license_revision;
}

function createPluginLicense({ transaction, config = released, request = wire.request, now = () => Math.floor(Date.now() / 1000) }) {
    const key = createPublicKey({ format: 'jwk', key: { kty: 'RSA', n: Buffer.from(config.modulus, 'base64').toString('base64url'),
        e: Buffer.from(config.exponent, 'base64').toString('base64url') } });
    const deniedThisRun = [];
    function claims(token, device) {
        if (typeof token !== 'string' || !token || token.length > 16384) return null;
        try {
            const parts = token.split('.');
            if (parts.length !== 3 || !parts.every(s => /^[\w-]+$/.test(s))) return null;
            const json = p => wire.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(p, 'base64url')));
            const h = json(parts[0]);
            if (h.alg !== 'RS256' || Object.hasOwn(h, 'crit') || !verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]),
                key, Buffer.from(parts[2], 'base64url'))) return null;
            const c = json(parts[1]);
            if (c.iss !== config.issuer || c.aud !== config.product_id || c.device_id !== device || !nonempty(c.license_id) ||
                Object.hasOwn(c, 'nbf') || !integer(c.iat)) return null;
            if (c.license_kind === config.license_kind) return !Object.hasOwn(c, 'exp') && c.iat <= now() ? c : null;
            const fields = ['iss', 'aud', 'license_kind', 'license_id', 'device_id', 'iat', 'binding_id', 'license_revision'];
            if (Object.hasOwn(c, 'exp')) fields.push('exp');
            return c.license_kind === 'managed-v1' && token.length <= 3000 && exact(c, fields) && c.iat <= now() + 300 &&
                binding(c.binding_id) && integer(c.license_revision) && c.license_revision >= 1 &&
                (!Object.hasOwn(c, 'exp') || (integer(c.exp) && c.exp > c.iat)) ? c : null;
        } catch { return null; }
    }
    async function run(action, input) {
        return transaction(async ({ device, value }) => {
            if (typeof device !== 'string' || !/^[0-9a-f]{64}$/.test(device)) throw Error('无法识别本机设备。');
            if (action === 'export')
                return { result: { format: 'muki-device-request-v1', product_id: config.product_id, device_id: device, client_version: '2.1.0' } };
            const record = readRecord(value);
            let current = claims(record.token, device), dirty = false;
            for (const denial of deniedThisRun) remember(record.denials, denial);
            const allowed = c => Boolean(c && (c.exp === undefined || c.exp > now()) && !record.denials.some(d =>
                d.license_id === c.license_id && (c.license_kind === 'managed-v1' ?
                    d.binding_id === c.binding_id && c.license_revision <= d.license_revision : d.binding_id === null)));
            const save = (token, c) => {
                if (c.license_kind === 'managed-v1')
                    remember(record.denials, { license_id: c.license_id, binding_id: null, license_revision: 1 });
                dirty = true; current = c; record.token = token;
            };
            const call = (name, body) => request(config, { protocol: config.protocol, action: name, product_id: config.product_id,
                device_id: device, client_version: '2.1.0', ...body });
            if (action === 'startup' && current) {
                // An unknown network result leaves the original signed expiry and denial history in force.
                const r = await call('check', { token: record.token }).catch(() => null);
                if (exact(r, ['protocol', 'status', 'token']) && r.protocol === config.protocol && r.status === 200) {
                    const c = claims(r.token, device);
                    if (allowed(c) && c.license_kind === 'managed-v1' && c.license_id === current.license_id &&
                        (current.license_kind !== 'managed-v1' || (c.binding_id === current.binding_id &&
                        c.license_revision >= current.license_revision)) && r.token !== record.token) save(r.token, c);
                } else if (exact(r, ['protocol', 'status', 'error', ...deniedFields]) && r.protocol === config.protocol && r.status === 403 &&
                    exact(r.error, ['code']) && revocations.has(r.error.code) && r.license_id === current.license_id &&
                    r.binding_id === (current.license_kind === 'managed-v1' ? current.binding_id : null) && integer(r.license_revision) &&
                    r.license_revision >= (current.license_kind === 'managed-v1' ? current.license_revision : 1)) {
                    const d = { license_id: r.license_id, binding_id: r.binding_id, license_revision: r.license_revision };
                    remember(deniedThisRun, d); remember(record.denials, d); dirty = true;
                }
            } else if (action === 'activate' && !allowed(current)) {
                if (!nonempty(input) || input.trim().length > 256) throw Error('请输入有效的插件激活码。');
                const r = await call('activate', { activation_code: input.trim() });
                const c = claims(r?.token, device);
                if (r?.protocol !== config.protocol || r.status !== 200) throw Error(Object.hasOwn(errors, r?.error?.code) ?
                    errors[r.error.code] : '激活未通过，请核对激活码和设备名额。');
                if (!exact(r, ['protocol', 'status', 'token']) || !allowed(c) || c.license_kind !== 'managed-v1') throw Error('未取得本机的有效签名授权。');
                save(r.token, c);
            } else if (action === 'import') {
                const c = claims(input?.token, device);
                if (!exact(input, ['format', 'product_id', 'token']) || input.format !== 'muki-offline-license-v1' ||
                    input.product_id !== config.product_id || !allowed(c)) throw Error('离线授权无效、已到期或属于其他设备。');
                save(input.token, c);
            }
            const active = allowed(current);
            if (record.denials.length > 256) throw Error('授权历史已满，请联系管理员。');
            return { result: { allowed: active, expires: active && current.exp !== undefined ? Number(current.exp) : null,
                message: !active && record.token ? '原插件授权已失效、已到期或与本机不匹配。' : '' },
                ...(dirty ? { value: wire.stringify({ format: 'muki-license-cache-v2', token: record.token, denials: record.denials }) } : {}) };
        }, action === 'export');
    }
    return { run };
}
module.exports = { createPluginLicense };
