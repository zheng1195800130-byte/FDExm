'use strict';

const {contextBridge, ipcRenderer} = require('electron');

contextBridge.exposeInMainWorld('fdeRecorderArchive', {
  append: bytes => ipcRenderer.invoke('fde:meeting-recorder', {type: 'pcm', bytes}),
  failed: reason => ipcRenderer.invoke('fde:meeting-recorder', {type: 'failed', reason}),
});
