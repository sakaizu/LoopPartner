const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('loopPartnerWindow', {
  setMidiPanelOpen: (open) => ipcRenderer.send('midi-panel-open', open),
});

contextBridge.exposeInMainWorld('loopPartnerMidi', {
  loadPreferences: () => ipcRenderer.invoke('midi-preferences-load'),
  savePreferences: (preferences) => ipcRenderer.invoke('midi-preferences-save', preferences),
});

contextBridge.exposeInMainWorld('loopPartnerYouTubeTools', {
  check: () => ipcRenderer.invoke('youtube-tools-check'),
  install: () => ipcRenderer.invoke('youtube-tools-install'),
});
