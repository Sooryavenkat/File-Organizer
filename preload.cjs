const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('organizer', {
  defaultDir: () => ipcRenderer.invoke('default-dir'),
  chooseDir: () => ipcRenderer.invoke('choose-dir'),
  preflight: dir => ipcRenderer.invoke('preflight', String(dir)),
  organize: dir => ipcRenderer.invoke('organize', String(dir)),
  respond: (id, value) => ipcRenderer.invoke('respond', String(id), value),
  cancel: () => ipcRenderer.invoke('cancel'),
  onEvent: cb => { const h = (_e, msg) => cb(msg); ipcRenderer.on('organizer-event', h); return () => ipcRenderer.removeListener('organizer-event', h); },
});
