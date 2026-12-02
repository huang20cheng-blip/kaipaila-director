const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const fs = require('node:fs');
const path = require('node:path');
function pluginStore(app) {
    let cacheFile, verifiedRevision;
    function revision() {
        if (!cacheFile) return null;
        try {
            const s = fs.statSync(cacheFile, { bigint: true });
            return [s.dev, s.ino, s.size, s.ctimeNs, s.mtimeNs].join(':');
        } catch { return null; }
    }
    const transaction = async (work, deviceOnly = false) => {
        if (!['win32', 'darwin'].includes(process.platform)) throw Error('原插件的设备授权支持 Windows 和 macOS。');
        const name = process.platform === 'win32' ? 'license-store.exe' : 'license-store';
        const root = app.getAppPath();
        const file = app.isPackaged ? path.join(process.resourcesPath, 'access', name) :
            [path.join(root, 'native-license', name), path.join(root, '.audit/desktop-app/native-license', name)].find(f => fs.existsSync(f));
        if (!file || !fs.existsSync(file)) throw Error('本机授权组件缺失，请重新解压完整测试包。');
        // Private anonymous pipes only. Nothing from the license record is logged or passed on the command line.
        const child = spawn(file, deviceOnly ? ['--device-request'] : [], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
        const closed = new Promise(resolve => {
            child.once('error', () => resolve(-1)); child.once('close', resolve);
        });
        child.stdin.on('error', () => {});
        const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
        const timeout = setTimeout(() => child.kill(), 30000);
        async function receive() {
            const line = await lines.next();
            if (line.done || line.value.length > 262144) throw Error('系统未能读取或保存插件授权，请重试。');
            let value;
            try { value = JSON.parse(line.value); } catch { throw Error('系统授权组件返回了无效结果。'); }
            if (value?.error === 'busy') throw Error('插件正在核验授权，请稍后重试。');
            if (value?.error === 'permissions') throw Error('当前系统账户无法访问插件授权目录，请检查该目录的读写权限。');
            if (value?.error === 'record') throw Error('插件授权记录的格式无法读取。可以先导出设备请求，原记录已保留。');
            if (value?.error === 'protected') throw Error('无法解开插件授权记录。请使用原系统账户，或先导出设备请求联系授权管理员。');
            if (value?.error === 'device') throw Error('无法读取本机设备标识，请检查系统权限后重试。');
            if (value?.error) throw Error('无法打开插件授权记录，请使用原系统账户并解锁其安全存储。');
            return value;
        }
        try {
            const snapshot = await receive();
            if (deviceOnly) {
                if (await closed !== 0) throw Error('无法读取本机设备标识。');
                return (await work(snapshot)).result;
            }
            if (typeof snapshot.value !== 'string' || typeof snapshot.cache !== 'string') throw Error('插件授权记录不可用。');
            const answer = await work(snapshot);
            child.stdin.write(JSON.stringify(Object.hasOwn(answer, 'value') ? { value: answer.value } : {}) + '\n');
            if ((await receive()).ok !== true) throw Error('系统未能保存插件授权。');
            if (Object.hasOwn(answer.result, 'allowed')) {
                cacheFile = snapshot.cache;
                verifiedRevision = revision();
            }
            child.stdin.end();
            if (await closed !== 0) throw Error('系统授权组件未能完成验证。');
            return answer.result;
        } finally {
            clearTimeout(timeout); child.stdin.end(); child.kill();
        }
    };
    transaction.unchanged = () => verifiedRevision != null && revision() === verifiedRevision;
    return transaction;
}
module.exports = { pluginStore };
