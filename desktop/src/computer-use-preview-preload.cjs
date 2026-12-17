const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('computerUsePreview', {
  onFrame: callback => ipcRenderer.on('qwen-audio-agent:computer-use-preview-frame', (_event, frame) => callback(frame)),
  onCapture: callback => ipcRenderer.on('qwen-audio-agent:computer-use-preview-capture', (_event, capture) => callback(capture)),
  captured: (id, sourceId, data) => ipcRenderer.send('qwen-audio-agent:computer-use-preview-captured', id, sourceId, data),
  ready: () => ipcRenderer.send('qwen-audio-agent:computer-use-preview-ready'),
  close: () => ipcRenderer.send('qwen-audio-agent:computer-use-preview-close'),
})
