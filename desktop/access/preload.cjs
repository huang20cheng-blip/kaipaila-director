const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('directorAccess', {
    request: (action, value) => ipcRenderer.invoke('director-access', action, value),
});
