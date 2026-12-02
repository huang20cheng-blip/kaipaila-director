'use strict';
const get = id => document.getElementById(id);
async function run(action, value) {
    const controls = Array.from(document.querySelectorAll('button, #code'));
    controls.forEach(e => { e.disabled = true; });
    try {
        const s = await window.directorAccess.request(action, value);
        const date = s.expires && new Date(s.expires * 1000);
        const validity = date && Number.isFinite(date.getTime()) ? '，有效至 ' + date.toLocaleString() : '';
        get('status').textContent = s.message || (s.allowed ? '这台机器的插件授权有效' + validity + '。' :
            '输入开拍啦插件的激活码，在本机完成绑定。');
        get('enter').hidden = !s.allowed;
        get('activation').hidden = s.allowed;
        if (s.allowed) get('code').value = '';
    } catch { get('status').textContent = '无法核验插件授权，请重试。'; }
    finally { controls.forEach(e => { e.disabled = false; }); }
}
get('activation').onsubmit = e => { e.preventDefault(); void run('activate', get('code').value); };
get('enter').onclick = () => run('enter');
get('refresh').onclick = () => run('status');
get('export').onclick = () => run('export');
get('import').onclick = () => run('import');
void run('status');
