import type { Channel, ConnectorStatus } from '../automation/desktop-types.ts';

export function preferredChatModel(models: string[]) {
    const nonChat = /image|dall[-_. ]?e|tts|whisper|embed|video|audio|speech|transcri[bp]|rerank|moderation/i;
    return models.find(id => !nonChat.test(id)) ?? models[0] ?? '';
}

export function mountAIConnector(panel: HTMLElement, profiles: () => Channel[]) {
    const bridge = window.directorDesktop;
    const input = (id: string) => panel.querySelector<HTMLInputElement>('#' + id)!;
    const detect = panel.querySelector<HTMLButtonElement>('#ai-connector-detect');
    const start = panel.querySelector<HTMLButtonElement>('#ai-connector-open');
    const state = panel.querySelector<HTMLElement>('#ai-connector-state');
    const list = panel.querySelector<HTMLDataListElement>('#ai-connector-models')!;
    const key = input('ai-key'), url = input('ai-url');
    const keyHint = key.placeholder, urlHint = url.placeholder;
    let ticket: string | null = null, revision = 0;
    function reset() {
        revision++; ticket = null; list.replaceChildren();
        key.placeholder = keyHint; url.placeholder = urlHint;
    }
    if (detect && start && state && bridge?.detectConnector && bridge.startConnector) {
        const show = (value: ConnectorStatus) => {
            state.textContent = value.reason;
            start.textContent = value.bundled ? '启动随包连接器' : value.installed ? '启动连接器' : value.downloadAvailable === false ? '打开下载说明' : '下载连接器';
        };
        const load = async (launch: boolean) => {
            const current = ++revision;
            const chosen = input('ai-edit-channel');
            detect.disabled = start.disabled = true;
            const local = url.value.trim().startsWith('http://127.0.0.1:');
            try {
                state.textContent = launch ? '正在打开连接器…' : '正在检测连接器…';
                const result = launch ? await bridge.startConnector!() :
                    await bridge.detectConnector!({ profileId: chosen.value || undefined,
                        ...(local ? { baseUrl: url.value.trim(), key: key.value } : {}) });
                if (current !== revision) return;
                if (!result.ok || !result.data) { state.textContent = '连接器操作失败，请重新检测。'; return; }
                const value = result.data;
                show(value);
                if (launch) return;
                ticket = null; list.replaceChildren();
                if (value.state !== 'ready' && value.state !== 'pair') {
                    key.placeholder = keyHint;
                    return;
                }
                const known = profiles().find(p => p.codexConnector && p.id === chosen.value) || profiles().find(p => p.codexConnector);
                chosen.value = known?.id || '';
                input('ai-name').value = 'Codex 本地连接器'; input('ai-protocol').value = 'chat';
                input('ai-remember').checked = true;
                if (value.state === 'pair') {
                    if (!local) { url.value = ''; key.value = ''; input('ai-model').value = ''; }
                    url.placeholder = '粘贴连接器显示的接口地址'; key.placeholder = '粘贴连接器显示的临时密钥';
                    return;
                }
                url.value = value.baseUrl; key.value = ''; key.placeholder = '••••••••';
                ticket = value.key;
                list.replaceChildren(...value.models.map(model => new Option(model, model)));
                input('ai-model').value = preferredChatModel(value.models);
            } catch { if (current === revision) state.textContent = '连接器操作失败，请重新检测。'; }
            finally { detect.disabled = start.disabled = false; }
        };
        detect.onclick = () => { void load(false); };
        start.onclick = () => { void load(true); };
        for (const field of [url, key, input('ai-protocol')]) field.addEventListener('input', reset);
    }
    return { reset, ticket: () => ticket };
}
