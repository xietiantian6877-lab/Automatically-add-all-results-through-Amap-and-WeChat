const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('calibration', {
  recordPoint: (point) => ipcRenderer.invoke('automation:record-point', point),
  onPaused: (callback) => {
    const handler = (_event, paused) => callback(Boolean(paused));
    ipcRenderer.on('calibration:paused', handler);
    return () => ipcRenderer.removeListener('calibration:paused', handler);
  }
});
