const assert = require('node:assert/strict')
const { resolve } = require('node:path')

module.exports = async function onboardingSmoke({ BrowserWindow, ipcMain }) {
  const { parseSettings } = await import('../src/settings-config.mjs')
  const { BUILTIN_REALTIME_MODEL_CATALOGS: realtimeModelCatalogs } = await import('../../shared/realtime-model-catalog.mjs')
  const { encodeGatewayPairingCode } = await import('../../shared/gateway/remote-access.mjs')
  const defaults = { ...parseSettings('', {}), language: 'en' }
  const pairingLink = encodeGatewayPairingCode({
    version: 1, gateway_url: 'https://gateway.example', pairing_code: 'test-code', expires_at: Date.now() + 60_000,
  })
  const saves = []
  let setupRequired = true
  let microphone = { status: 'not-determined', action: 'request' }
  let screen = { status: 'denied', action: 'request' }
  let opened = false
  const permissions = () => ({
    microphone,
    screen,
    accessibility: { status: 'granted', action: null },
  })
  const runtime = () => ({ gatewayConnected: false, gatewayUrl: defaults.gatewayUrl })
  const handlers = {
    'settings-load': () => ({
      settings: defaults, firstRun: true, setupRequired, realtimeModelCatalogs, runtime: runtime(),
      orbAppearance: { skin: 'goo', skinColor: null },
    }),
    'settings-runtime-status': runtime,
    'settings-detect-backends': () => ({ backends: [{ id: 'qwen', label: 'Qwen Code', ready: true }] }),
    'updater-status': () => ({ phase: 'idle' }),
    'settings-permissions': permissions,
    'settings-permission-request': (_event, kind) => {
      if (kind === 'microphone') microphone = { status: 'granted', action: null }
      else if (kind === 'screen') screen = { status: 'granted', action: null }
      else assert.fail(`Unexpected permission: ${kind}`)
      return permissions()
    },
    'settings-save': (_event, draft) => {
      saves.push(draft)
      const remote = draft.gatewayUrl === pairingLink
      return {
        settings: { ...draft, gatewayUrl: remote ? 'https://gateway.example' : draft.gatewayUrl },
        realtimeModelCatalogs,
        // A paired Gateway can operate over WebSocket without an HTTP health endpoint.
        runtime: { gatewayConnected: !remote },
        wakeShortcutRegistered: true,
      }
    },
    'settings-open-assistant': () => { opened = true },
  }
  for (const [name, handler] of Object.entries(handlers)) ipcMain.handle(`qwen-audio-agent:${name}`, handler)
  const window = new BrowserWindow({
    width: 500, height: 640, show: false,
    webPreferences: { sandbox: true, preload: resolve(__dirname, '../src/preload.cjs') },
  })
  const run = source => window.webContents.executeJavaScript(source)
  const waitFor = expression => run(`new Promise((resolve, reject) => {
    const deadline = Date.now() + 5000
    const poll = () => {
      if (${expression}) return resolve()
      if (Date.now() > deadline) return reject(new Error(${JSON.stringify(`Timed out waiting for ${expression}`)}))
      setTimeout(poll, 20)
    }
    poll()
  })`)
  const load = () => window.loadFile(resolve(__dirname, '../src/settings.html'))
  const click = selector => run(`document.querySelector(${JSON.stringify(selector)}).click()`)
  const fill = (selector, value) => run(`(() => {
    const input = document.querySelector(${JSON.stringify(selector)})
    input.value = ${JSON.stringify(value)}
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  const active = step => `!document.querySelector('[data-setup-panel=${step}]').hidden`
  try {
    await load()
    await waitFor('!document.querySelector("#setup-guide").hidden')
    assert.equal(await run('getComputedStyle(document.body).getPropertyValue("--orb-skin-color").trim()'), '#6b8def')
    const bannerBackground = await run('getComputedStyle(document.querySelector(".setup-banner")).backgroundColor')
    window.webContents.send('qwen-audio-agent:settings-orb-appearance', { skin: 'test-pet', skinColor: '#ca7048' })
    await waitFor('document.body.dataset.orbSkin === "test-pet"')
    assert.notEqual(await run('getComputedStyle(document.querySelector(".setup-banner")).backgroundColor'), bannerBackground)
    await waitFor('!document.querySelector("[data-desktop-permission=microphone] button").hidden')
    assert.match(await run('document.querySelector("[data-desktop-permission=screen] h3").textContent'), /Screen Recording · Qwen Audio Agent/)
    assert.match(await run('document.querySelector("[data-desktop-permission=accessibility] h3").textContent'), /Accessibility · Open Computer Use/)
    assert.equal(await run('document.querySelector("[data-desktop-permission=screen] button").textContent'), 'Allow screen recording')
    await click('[data-desktop-permission=screen] button')
    await waitFor('document.querySelector("[data-desktop-permission=screen] .permission-state").dataset.status === "granted"')
    assert.equal(await run(`(() => {
      const row = document.querySelector('[data-desktop-permission=screen]')
      const state = row.querySelector('.permission-state')
      return state.getBoundingClientRect().left > row.querySelector('h3').getBoundingClientRect().right &&
        getComputedStyle(state, '::before').content === '""' &&
        row.querySelector('button').hidden
    })()`), true)
    await click('[data-desktop-permission=microphone] button')
    await waitFor('document.querySelector("[data-desktop-permission=microphone] .permission-state").dataset.status === "granted"')
    await click('#setup-continue')
    await click('#setup-continue')
    assert.equal(await run(active('voice')), true, 'A required credential keeps the user on the voice step')
    await fill('[data-realtime-slot=credential]', 'demo-key')
    await click('#setup-continue')
    assert.equal(await run(active('backend')), true)
    await click('#setup-back')
    assert.equal(await run('document.querySelector("[data-realtime-slot=credential]").value'), 'demo-key')
    await click('#setup-continue')
    await click('#setup-continue')
    await waitFor(active('done'))
    assert.equal(saves[0].agentProtocol, 'none', 'Voice-only setup does not require a backend')
    await click('#setup-continue')
    assert.equal(opened, true)

    await load()
    await waitFor('!document.querySelector("#setup-guide").hidden')
    await click('#setup-continue')
    await click('#setup-gateway summary')
    await fill('#gateway-url', pairingLink)
    assert.equal(await run('document.querySelector("[data-setup-progress=backend]").hidden'), true)
    await click('#setup-continue')
    await waitFor(active('done'))
    assert.equal(saves[1].gatewayUrl, pairingLink)

    setupRequired = false
    await load()
    await waitFor('!document.querySelector("#open-setup-guide").disabled')
    assert.equal(await run('document.querySelector("#setup-guide").hidden'), true)
    await click('#app-tab')
    await click('#open-setup-guide')
    await click('#setup-exit')
    assert.equal(await run('document.querySelector("#app-settings #desktop-permissions") !== null'), true)
    assert.equal(await run('document.querySelector("#voice-settings #realtime-provider") !== null'), true)
    assert.equal(await run('getComputedStyle(document.body).colorScheme'), 'light')
    assert.equal(await run('getComputedStyle(document.body).backgroundColor'), 'rgb(244, 247, 251)')
  } finally {
    window.destroy()
    for (const name of Object.keys(handlers)) ipcMain.removeHandler(`qwen-audio-agent:${name}`)
  }
}
