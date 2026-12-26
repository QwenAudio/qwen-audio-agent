import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

// Discovery is side-effect free. Do not load native code, request access or
// create an overlay until the user selects the desktop agent.
export async function loadSkydiveHost({
  platform, packaged, resourcesPath, BrowserWindow, ipcMain,
  requireNative = createRequire(import.meta.url),
}) {
  if (platform !== 'darwin') return null
  const addon = packaged ? join(resourcesPath, 'runtime/native/pixel-input.node') : null
  if (packaged && !existsSync(addon)) return null
  const { nativeInputAvailable, pixelHost } = await import('../../../packages/skydive/desktop/pixel-control.mjs')
  if (!packaged) return nativeInputAvailable() ? pixelHost : null

  // The signed Qwen Audio Agent process must both request access and post the
  // events. Launching process.execPath again would open another app instance.
  const { createHostInput } = await import('../../../packages/skydive/desktop/host-input.mjs')
  return options => {
    const post = requireNative(addon)
    if (typeof post !== 'function') throw Error('Skydive 输入组件无法加载。')
    const { screen, onReady, onOverlayChange } = options
    const input = createHostInput({ BrowserWindow, screen, ipcMain, post, onOverlayChange })
    const host = pixelHost({ ...options, input })
    onReady?.(post(0))
    return host
  }
}
