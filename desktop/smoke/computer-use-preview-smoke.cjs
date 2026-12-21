const assert = require('node:assert/strict')
const { once } = require('node:events')
const { resolve } = require('node:path')

// Exercise the production IPC and renderer without macOS recording permission.
module.exports = async function computerUsePreviewSmoke({ BrowserWindow, ipcMain }) {
  const window = new BrowserWindow({
    show: false,
    webPreferences: {
      sandbox: true,
      backgroundThrottling: false,
      preload: resolve(__dirname, '../src/computer-use-preview-preload.cjs'),
    },
  })
  try {
    await window.loadFile(resolve(__dirname, '../src/computer-use-preview.html'))
    await window.webContents.executeJavaScript(`(() => {
      window.captureSources = [];
      navigator.mediaDevices.getUserMedia = async ({ audio, video }) => {
        if (audio !== false) throw new Error('Window capture must be silent');
        window.captureSources.push(video.mandatory.chromeMediaSourceId);
        const canvas = document.createElement('canvas');
        canvas.width = 240;
        canvas.height = 120;
        const paint = () => {
          const context = canvas.getContext('2d');
          context.fillStyle = '#4586cc';
          context.fillRect(0, 0, canvas.width, canvas.height);
        };
        setInterval(paint, 30);
        return canvas.captureStream(15);
      };
    })()`)
    const sourceId = 'window:42:0'
    window.webContents.send('qwen-audio-agent:computer-use-preview-frame', {
      sourceId, label: 'Viewing window', liveLabel: 'Live window', snapshotLabel: 'Waiting',
    })
    for (const requestId of [1, 2]) {
      const response = once(ipcMain, 'qwen-audio-agent:computer-use-preview-captured', {
        signal: AbortSignal.timeout(3_000),
      })
      window.webContents.send('qwen-audio-agent:computer-use-preview-capture', { id: requestId, sourceId })
      const [event, id, source, data] = await response
      assert.equal(event.sender, window.webContents)
      assert.equal(id, requestId)
      assert.equal(source, sourceId)
      assert.ok(Buffer.from(data, 'base64').subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])))
    }
    assert.deepEqual(await window.webContents.executeJavaScript('window.captureSources'), [sourceId])
    assert.equal(await window.webContents.executeJavaScript('document.querySelector("#live").hidden'), false)
  } finally {
    window.destroy()
  }
}
