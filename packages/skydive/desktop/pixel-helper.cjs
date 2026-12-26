// Development builds launch a separate Electron.app through Launch Services.
// Packaged builds use the same input adapter in the application process.
const { app, BrowserWindow, screen, ipcMain } = require('electron')
const { createConnection } = require('node:net')
const { createInterface } = require('node:readline')
const post = require('../dist/pixel-input.node')
const socket = createConnection(process.argv.at(-1))
let input

app.setActivationPolicy('accessory')
socket.once('error', () => socket.destroy())
socket.once('close', () => {
  input?.close()
  app.quit()
})

function send(message) {
  if (!socket.destroyed) socket.write(JSON.stringify(message) + '\n')
}

app.whenReady().then(async () => {
  const { createHostInput } = await import('./host-input.mjs')
  if (socket.destroyed) return
  input = createHostInput({
    BrowserWindow, screen, ipcMain, post, owner: 'Electron',
    onOverlayChange: change => send({ id: change.requestId, overlayChange: change }),
  })
  createInterface({ input: socket }).on('line', async line => {
    const { id, a, view } = JSON.parse(line)
    try {
      if (a.op === 'reset') return input.release(a.keepPointer)
      if (a.op === 'permission') return send({ id, granted: await input.permission(a.request) === 'granted' })
      send({ id, value: await input.execute(a, view, 'model', id) })
    } catch (error) {
      send({ id, error: error.message, errorCode: error.code })
    }
  })
  send({ ready: true, granted: post(0) })
}).catch(() => app.quit())
