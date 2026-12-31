'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('scmath', {
  getState: () => ipcRenderer.invoke('get-state'),
  saveToken: (t) => ipcRenderer.invoke('save-token', t),
  saveOpencodeKey: (k) => ipcRenderer.invoke('save-opencode-key', k),
  restartBot: () => ipcRenderer.invoke('restart-bot'),
  openData: () => ipcRenderer.invoke('open-data'),
  openRepo: () => ipcRenderer.invoke('open-repo'),
  getPrices: () => ipcRenderer.invoke('get-prices'),
  savePrices: (items) => ipcRenderer.invoke('save-prices', items),
  onOpenPrices: (cb) => ipcRenderer.on('open-prices', () => cb()),
  scanImage: (data, name) => ipcRenderer.invoke('scan-image', data, name),
  pickImage: () => ipcRenderer.invoke('pick-image'),
  onLocalScan: (cb) => ipcRenderer.on('local-scan-result', (_e, res) => cb(res)),
  checkUpdate: () => ipcRenderer.invoke('check-update'),
  downloadUpdate: () => ipcRenderer.invoke('download-update'),
  installUpdate: () => ipcRenderer.invoke('install-update'),
  dismissUpdate: () => ipcRenderer.invoke('dismiss-update'),
  onLog: (cb) => ipcRenderer.on('log', (_e, line) => cb(line)),
  onStatus: (cb) => ipcRenderer.on('status', (_e, st) => cb(st)),
  onUpdate: (cb) => ipcRenderer.on('update', (_e, st) => cb(st)),
});
