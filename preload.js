const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('loopPartnerWindow', {
  setMidiPanelOpen: (open) => ipcRenderer.send('midi-panel-open', open),
});
