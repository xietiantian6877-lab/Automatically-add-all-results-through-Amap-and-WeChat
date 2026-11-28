const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('positionPicker',{choose:p=>ipcRenderer.invoke('position:choose',p)});
