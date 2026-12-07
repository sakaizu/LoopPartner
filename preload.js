const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('loopPartnerWindow', {
  setMidiPanelOpen: (open) => ipcRenderer.send('midi-panel-open', open),
});

contextBridge.exposeInMainWorld('loopPartnerMidi', {
  loadPreferences: () => ipcRenderer.invoke('midi-preferences-load'),
  savePreferences: (preferences) => ipcRenderer.invoke('midi-preferences-save', preferences),
});
