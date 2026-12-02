const tls = require('node:tls');
const { createHash, X509Certificate } = require('node:crypto');

// Preserve the plug-in's signed 64-bit revision numbers, including after a cache rewrite.
function parse(text) {
    const value = JSON.parse(text.replace(/^\uFEFF/, ''), (key, v, context) =>
        typeof v === 'number' && !Number.isSafeInteger(v) && /^-?\d+$/.test(context.source) ? BigInt(context.source) : v);
    const objects = [];
    for (const [token] of text.matchAll(/"(?:\\.|[^"\\])*"\s*:|"(?:\\.|[^"\\])*"|[{}]/gs)) {
        if (token === '{') objects.push(new Set());
        else if (token === '}') objects.pop();
        else if (token.endsWith(':')) {
            const name = JSON.parse(token.slice(0, -1)), keys = objects.at(-1);
            if (keys.has(name)) throw Error('重复的授权字段。');
            keys.add(name);
        }
    }
    return value;
}
const stringify = value => JSON.stringify(value, (_, v) => typeof v === 'bigint' ? JSON.rawJSON(String(v)) : v);

async function request(config, body) {
    const der = Buffer.from(config.tls_certificate_der_base64, 'base64');
    const pin = config.tls_certificate_sha256;
    if (createHash('sha256').update(der).digest('hex') !== pin) throw Error('激活服务证书配置无效。');
    const bytes = Buffer.from(stringify(body)), header = Buffer.alloc(4);
    if (bytes.length > 4096) throw Error('激活请求过大。');
    header.writeUInt32BE(bytes.length);
    return new Promise((resolve, reject) => {
        const socket = tls.connect({ host: config.host, port: config.port, servername: config.tls_server_name,
            ca: new X509Certificate(der).toString(), allowPartialTrustChain: true, rejectUnauthorized: true,
            minVersion: 'TLSv1.2' });
        const fail = () => { socket.destroy(); reject(Error('无法连接原插件的激活服务，请检查网络或使用离线授权文件。')); };
        const timer = setTimeout(fail, 10000);
        let buffer = Buffer.alloc(0);
        socket.on('secureConnect', () => {
            const peer = socket.getPeerCertificate(true);
            if (!socket.authorized || !peer.raw || !peer.raw.equals(der)) return fail();
            socket.write(Buffer.concat([header, bytes]));
        });
        socket.on('data', chunk => {
            buffer = Buffer.concat([buffer, chunk]);
            if (buffer.length > 8196) return fail();
            if (buffer.length < 4) return;
            const length = buffer.readUInt32BE();
            if (length < 1 || length > 8192 || buffer.length > length + 4) return fail();
            if (buffer.length < length + 4) return;
            try {
                const result = parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(4)));
                if (result?.protocol !== config.protocol || !Number.isInteger(result.status)) return fail();
                resolve(result);
                socket.destroy();
            } catch { fail(); }
        });
        socket.on('error', fail);
        socket.on('close', () => { clearTimeout(timer); reject(Error('激活服务未返回完整结果。')); });
    });
}
module.exports = { parse, stringify, request };
