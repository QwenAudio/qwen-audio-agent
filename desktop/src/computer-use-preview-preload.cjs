const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('computerUsePreview', {
  onFrame: callback => ipcRenderer.on('qwen-audio-agent:computer-use-preview-frame', (_event, frame) => callback(frame)),
  ready: () => ipcRenderer.send('qwen-audio-agent:computer-use-preview-ready'),
  close: () => ipcRenderer.send('qwen-audio-agent:computer-use-preview-close'),
})
