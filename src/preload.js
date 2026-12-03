'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('api', {
  openDialog: () => ipcRenderer.invoke('open-dialog'),
  loadImage: (filePath) => ipcRenderer.invoke('load-image', filePath),
  pasteImage: () => ipcRenderer.invoke('paste-image'),
  segment: (opts) => ipcRenderer.invoke('segment', opts),
  saveImage: (payload) => ipcRenderer.invoke('save-image', payload),
  copyImage: (payload) => ipcRenderer.invoke('copy-image', payload),
  showInFolder: (p) => ipcRenderer.invoke('show-in-folder', p),
  pathForFile: (file) => webUtils.getPathForFile(file),
  getUpdate: () => ipcRenderer.invoke('update-get'),
  checkUpdate: () => ipcRenderer.invoke('update-check'),
  installUpdate: () => ipcRenderer.invoke('update-install'),
  openReleases: () => ipcRenderer.invoke('update-open-page'),
  onUpdate: (cb) => {
    const fn = (_e, data) => cb(data);
    ipcRenderer.on('update-status', fn);
    return () => ipcRenderer.removeListener('update-status', fn);
  },
  onProgress: (cb) => {
    const fn = (_e, data) => cb(data);
    ipcRenderer.on('progress', fn);
    return () => ipcRenderer.removeListener('progress', fn);
  },
});
