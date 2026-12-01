const { ipcMain } = require('electron');
const {desktopLanguage}=require('../src/i18n/initial-language.ts');
const languageKey = Symbol.for('director.ui.language');
const english = {
    '导入 Blender 工程':'Import Blender Scene','选择 Blender':'Select Blender','开拍啦AI导演台': 'KaipailaDirector', '开发测试版': 'Development Build',
    '文件位置不可用': 'File location unavailable', '请检查默认目录或本机文件位置配置。': 'Check the default folders or local file location settings.', '加入讨论群': 'Join the discussion group', '无法打开默认浏览器。': 'Could not open the default browser.',
    '默认工程目录': 'Default Project Folder', '默认导出目录': 'Default Export Folder',
    '保存项目': 'Save Project', '开拍啦AI导演台工程': 'KaipailaDirector Project', '保存位置': 'Save Location',
    '保存开拍啦AI导演台文件': 'Save KaipailaDirector File', '退出开拍啦AI导演台': 'Quit KaipailaDirector',
    '请先完成或取消当前操作': 'Finish or cancel the current operation first.', '返回编辑': 'Back to Editor',
    '检测到未保存更改': 'You have unsaved changes.', '确定要退出吗': 'Are you sure you want to quit?', '确认': 'Confirm',
    '保存并退出': 'Save and Quit', '不保存并退出': 'Quit Without Saving', '取消': 'Cancel',
    '导入插件': 'Import Plugin', '开拍啦AI导演台插件': 'KaipailaDirector Plugin',
    '选择包含 SKILL.md 的技能目录': 'Choose a Skill Folder Containing SKILL.md', '选择技能说明': 'Choose Skill Instructions',
};
function attachLanguage(window,systemLanguage='en') {
    window[languageKey]=systemLanguage;
    const receive = (event, language) => {
        if (event.sender === window.webContents && event.senderFrame?.url === 'director://app/' && ['en', 'zh-CN'].includes(language)) window[languageKey] = language;
    };
    ipcMain.on('director-language', receive);
    window.once('closed', () => ipcMain.removeListener('director-language', receive));
}
const text = (window, source) => window[languageKey] === 'en' ? english[source] ?? source : source;
module.exports = { attachLanguage, text, desktopLanguage };
