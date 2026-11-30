const { contextBridge, ipcRenderer } = require('electron');

const subscribe = (channel) => (callback) => ipcRenderer.on(channel, (_event, data) => callback(data));
contextBridge.exposeInMainWorld('remoteConsole', { action: (name, choices) => ipcRenderer.invoke('console:action', name, choices), state: subscribe('console:state') });
contextBridge.exposeInMainWorld('remoteCapture', { start: subscribe('capture:start'), answer: subscribe('capture:answer'), send: (payload) => ipcRenderer.send('capture:event', payload) });
