const assert = require('node:assert/strict')
const { resolve } = require('node:path')

module.exports = async function onboardingSmoke({ BrowserWindow, ipcMain }) {
  const { parseSettings } = await import('../src/settings-config.mjs')
  const { backendDefinition } = await import('../../shared/backend/catalog.mjs')
  const { BUILTIN_REALTIME_MODEL_CATALOGS: realtimeModelCatalogs } = await import('../../shared/realtime-model-catalog.mjs')
  const { encodeGatewayPairingCode } = await import('../../shared/gateway/remote-access.mjs')
  const defaults = { ...parseSettings('', {}), language: 'en' }
  const pairingLink = encodeGatewayPairingCode({
    version: 1, gateway_url: 'https://gateway.example', pairing_code: 'test-code', expires_at: Date.now() + 60_000,
  })
  const saves = []
  const installs = []
  const configurationActions = []
  let loadedSettings = defaults
  let setupRequired = true
  let microphone = { status: 'not-determined', action: 'request' }
  let screen = { status: 'denied', action: 'request' }
  let accessibility = { status: 'granted', action: null }
  let accessibilityRequests = 0
  let screenRetryRequests = 0
  let accessibilityHelperRevealed = false
  let opened = false
  let qwenInstalled = false
  let deepseekInstalled = false
  let finishDeepseekInstall
  let finishDeepseekSave
  let deferDeepseekSave = false
  let openCodeAuthenticated = false
  let runtimeBackend = null
  const permissions = () => ({
    microphone,
    screen,
    accessibility,
  })
  const runtime = () => ({
    gatewayConnected: Boolean(runtimeBackend), gatewayUrl: defaults.gatewayUrl, backend: runtimeBackend,
    voiceConfigured: true,
  })
  const backendReport = () => ({ backends: [
    {
      id: 'qwen', label: 'Qwen Code', ready: qwenInstalled,
      install: { supported: true, steps: qwenInstalled ? [] : [{ component: 'backend' }] },
      onboarding: { configuration: { required: true, action: { kind: 'terminal', label: 'Configure' } } },
    },
    {
      id: 'opencode', label: 'OpenCode', ready: true,
      onboarding: { configuration: {
        required: !openCodeAuthenticated,
        status: openCodeAuthenticated ? 'authenticated' : 'unauthenticated',
        action: { kind: 'terminal', label: 'Configure' },
      } },
    },
    {
      id: 'qoder', label: 'Qoder', ready: true,
      onboarding: { configuration: {
        required: true, status: 'unauthenticated', action: { kind: 'terminal', label: 'Configure' },
      } },
    },
    {
      id: 'deepseek', label: backendDefinition('deepseek').label, ready: deepseekInstalled,
      install: { supported: true, steps: deepseekInstalled ? [] : [{ component: 'backend' }] },
      issues: deepseekInstalled ? [] : ['未找到 DeepSeek Harness'],
    },
    { id: 'llm', label: 'LLM', ready: false },
  ] })
  const handlers = {
    'settings-load': () => ({
      settings: loadedSettings, firstRun: true, setupRequired, realtimeModelCatalogs, runtime: runtime(),
      orbAppearance: { skin: 'goo', skinColor: null },
    }),
    'settings-runtime-status': runtime,
    'settings-detect-backends': backendReport,
    'backend-install': (_event, { backend }) => {
      installs.push(backend)
      if (backend === 'deepseek') {
        return new Promise(resolve => { finishDeepseekInstall = resolve })
      }
      assert.equal(backend, 'qwen')
      qwenInstalled = true
      return { ok: true, report: backendReport() }
    },
    'backend-configure': (_event, action) => {
      configurationActions.push(action)
      if (action.backend === 'opencode') openCodeAuthenticated = true
      return { action: { hint: 'Native provider login opened' } }
    },
    'updater-status': () => ({ phase: 'idle' }),
    'settings-permissions': permissions,
    'settings-permission-request': (_event, kind) => {
      if (kind === 'microphone') microphone = { status: 'granted', action: null }
      else if (kind === 'screen') screen = { status: 'denied', action: 'request' }
      else if (kind === 'accessibility') accessibilityRequests += 1
      else assert.fail(`Unexpected permission: ${kind}`)
      return permissions()
    },
    'settings-screen-permission-retry': () => {
      screenRetryRequests += 1
      screen = { status: 'granted', action: null }
      return permissions()
    },
    'settings-reveal-accessibility-helper': () => { accessibilityHelperRevealed = true },
    'settings-save': (_event, draft) => {
      saves.push(draft)
      const remote = draft.gatewayUrl === pairingLink
      const saved = {
        settings: { ...draft, gatewayUrl: remote ? 'https://gateway.example' : draft.gatewayUrl },
        realtimeModelCatalogs,
        // A paired Gateway can operate over WebSocket without an HTTP health endpoint.
        runtime: { gatewayConnected: !remote },
        wakeShortcutRegistered: true,
      }
      if (draft.agentProtocol === 'deepseek' && deferDeepseekSave) {
        return new Promise((resolve, reject) => {
          finishDeepseekSave = error => error ? reject(error) : resolve(saved)
        })
      }
      return saved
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
  const load = systemLanguage => window.loadFile(resolve(__dirname, '../src/settings.html'),
    systemLanguage ? { query: { systemLanguage } } : undefined)
  const click = selector => run(`document.querySelector(${JSON.stringify(selector)}).click()`)
  const fill = (selector, value) => run(`(() => {
    const input = document.querySelector(${JSON.stringify(selector)})
    input.value = ${JSON.stringify(value)}
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  const active = step => `!document.querySelector('[data-setup-panel=${step}]').hidden`
  try {
    loadedSettings = { ...defaults, language: 'auto' }
    await load('zh-CN')
    await waitFor(active('permissions'))
    assert.equal(await run('document.documentElement.lang'), 'zh-CN')
    assert.equal(await run('document.querySelector("#setup-permissions-title").textContent'), '开启语音对话')
    await waitFor('!document.querySelector("[data-desktop-permission=accessibility]").hidden')
    assert.equal(await run('document.querySelector("[data-desktop-permission=accessibility] h3").textContent'), '辅助功能 · Qwen Audio Agent')
    assert.equal(await run('document.querySelector("#accessibility-recovery").hidden'), true,
      'An existing grant needs no upgrade prompt')
    accessibility = { status: 'not-determined', action: 'settings' }
    await run('window.dispatchEvent(new Event("focus"))')
    await waitFor('document.querySelector("[data-desktop-permission=accessibility] button").textContent === "开启辅助功能"')
    assert.equal(await run('document.querySelector("#accessibility-recovery").hidden'), true)
    accessibility = { status: 'granted', action: null }

    loadedSettings = defaults
    await load('zh-CN')
    await waitFor(active('permissions'))
    assert.equal(await run('document.documentElement.lang'), 'en', 'A saved English choice overrides the system locale')

    accessibility = { status: 'not-determined', action: 'settings' }
    await load()
    await waitFor('!document.querySelector("#setup-guide").hidden')
    assert.equal(await run('getComputedStyle(document.body).getPropertyValue("--orb-skin-color").trim()'), '#6b8def')
    const bannerBackground = await run('getComputedStyle(document.querySelector(".setup-banner")).backgroundColor')
    window.webContents.send('qwen-audio-agent:settings-orb-appearance', { skin: 'test-pet', skinColor: '#ca7048' })
    await waitFor('document.body.dataset.orbSkin === "test-pet"')
    assert.notEqual(await run('getComputedStyle(document.querySelector(".setup-banner")).backgroundColor'), bannerBackground)
    await waitFor('!document.querySelector("[data-desktop-permission=microphone] button").hidden')
    assert.match(await run('document.querySelector("[data-desktop-permission=screen] h3").textContent'), /Screen Recording · Qwen Audio Agent/)
    assert.equal(await run('document.querySelector("[data-desktop-permission=accessibility] h3").textContent'), 'Accessibility · Qwen Audio Agent')
    const accessibilityButton = '[data-desktop-permission=accessibility] button'
    assert.equal(await run(`document.querySelector('${accessibilityButton}').textContent`), 'Enable Accessibility')
    assert.equal(await run('document.querySelector("#accessibility-recovery").hidden'), true)
    await click(accessibilityButton)
    await waitFor('!document.querySelector("#accessibility-recovery").hidden')
    assert.equal(accessibilityRequests, 1)
    assert.equal(await run('document.querySelector("#accessibility-recovery").open'), false)
    assert.equal(await run('document.querySelector("#reveal-accessibility-helper").checkVisibility()'), false)
    assert.equal(accessibilityHelperRevealed, false)
    await click('#accessibility-recovery summary')
    await waitFor('document.querySelector("#accessibility-recovery").open')
    assert.match(await run('document.querySelector("#accessibility-recovery").textContent'), /Open Computer Use/)
    await click('#reveal-accessibility-helper')
    assert.equal(accessibilityHelperRevealed, true)
    accessibility = { status: 'granted', action: null }
    await run('window.dispatchEvent(new Event("focus"))')
    await waitFor('document.querySelector("#accessibility-recovery").hidden')
    assert.equal(await run('document.querySelector("#accessibility-recovery").open'), false)
    assert.equal(await run(`document.querySelector('${accessibilityButton}').hidden`), true)
    assert.equal(await run('document.querySelector("[data-desktop-permission=screen] button").textContent'), 'Allow screen recording')
    assert.equal(await run('document.querySelector("#screen-recovery").hidden'), true)
    await click('[data-desktop-permission=screen] button')
    await waitFor('!document.querySelector("#screen-recovery").hidden')
    assert.equal(await run('document.querySelector("#screen-recovery").open'), false)
    await click('#screen-recovery summary')
    await click('#retry-screen-permission')
    await waitFor('document.querySelector("[data-desktop-permission=screen] .permission-state").dataset.status === "granted"')
    assert.equal(screenRetryRequests, 1)
    assert.equal(await run('document.querySelector("#screen-recovery").hidden'), true)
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

    await load()
    await waitFor(active('permissions'))
    await click('#setup-continue')
    await fill('[data-realtime-slot=credential]', 'demo-key')
    await click('#setup-continue')
    const layoutBounds = () => run(`Object.fromEntries([
      ['card', '.backend-settings-card'], ['hint', '#backend-voice-reuse'],
      ['menu', '#backend-picker-popover'], ['footer', 'footer'],
      ['firstName', '#backend-list .backend-name'],
    ].map(([name, selector]) => {
      const node = document.querySelector(selector)
      const { width, height, top, bottom } = node.getBoundingClientRect()
      return [name, { width, height, top, bottom, scrollWidth: node.scrollWidth }]
    }))`)
    const closed = await layoutBounds()
    assert.ok(closed.hint.width > closed.card.width * 0.7 && closed.hint.height < 50,
      'The reuse hint spans the card when the picker is closed')
    await click('#backend-picker-trigger')
    await waitFor('document.querySelector("[data-backend=opencode].backend-configure")')
    const expanded = await layoutBounds()
    assert.ok(expanded.menu.width > expanded.card.width * 0.85, 'The menu uses the card width')
    assert.ok(expanded.menu.bottom <= expanded.footer.top, 'The menu does not overlay the footer')
    assert.ok(expanded.footer.bottom <= await run('innerHeight') + 1, 'The footer remains visible while selecting a backend')
    assert.ok(expanded.firstName.scrollWidth <= expanded.firstName.width + 1, 'Long backend names fit the row')
    assert.ok(expanded.card.height > closed.card.height, 'The card grows with its content')
    await fill('#backend-search', 'deepseek')
    assert.equal(await run('document.querySelectorAll("#backend-list .backend-row").length'), 1)
    assert.equal(await run('document.querySelector("#backend-picker-trigger").dataset.backend'), 'none')
    assert.equal(await run(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter', bubbles: true, cancelable: true
    }))`), false, 'Enter in the search field does not submit onboarding')
    await run(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'ArrowDown', bubbles: true, cancelable: true
    }))`)
    assert.equal(await run('document.activeElement.matches(".backend-install[data-backend=deepseek]")'), true)
    await run(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Escape', bubbles: true, cancelable: true
    }))`)
    assert.equal(await run('document.querySelector("#backend-picker-popover").hidden'), true)
    assert.equal(await run('document.activeElement.id'), 'backend-picker-trigger')
    await click('#backend-picker-trigger')
    const setupBadge = id => run(`[...document.querySelectorAll('#backend-list .backend-row')]
      .find(row => row.querySelector('input').value === '${id}')?.querySelector('.backend-status').textContent`)
    const firstBackend = () => run(`(() => {
      const row = document.querySelector('#backend-list .backend-row')
      return [row.querySelector('input').value, row.querySelector('.backend-name').textContent]
    })()`)
    assert.deepEqual(await firstBackend(), ['deepseek', 'DeepSeek Harness'])
    assert.equal(await run('document.querySelectorAll("#backend-list input[value=deepseek]").length'), 1)
    assert.equal(await run('document.querySelector("[data-backend=deepseek].backend-install").textContent'), 'Install and use')
    assert.equal(await setupBadge('opencode'), 'Reuses DashScope by default')
    assert.equal(await setupBadge('qoder'), 'Sign-in or authentication required')
    await click('input[name=agent-protocol][value=qoder]')
    await waitFor('document.querySelector("#setup-continue").disabled')
    assert.equal(saves.length, 2, 'Picking an unauthenticated backend leaves the user on the configuration step')
    assert.deepEqual(configurationActions, [], 'A selection alone does not open Terminal')
    await click('#backend-picker-trigger')
    await click('input[name=agent-protocol][value=opencode]')
    await waitFor(active('done'))
    assert.equal(saves[2].agentProtocol, 'opencode')
    assert.equal(saves[2].backendVoiceReuse, 'opencode:dashscope')
    assert.equal(saves[2].backendModel, 'qwen3.7-plus')
    assert.equal(saves[2].realtimeApiKey, 'demo-key')
    assert.deepEqual(configurationActions, [], 'Automatic reuse does not open Terminal')

    await load()
    await waitFor(active('permissions'))
    await click('#setup-continue')
    await fill('[data-realtime-slot=credential]', 'demo-key')
    await click('#setup-continue')
    await click('#backend-picker-trigger')
    const installQwen = '[data-backend=qwen].backend-install'
    await waitFor(`document.querySelector('${installQwen}')?.textContent === 'Install and use'`)
    await click(installQwen)
    await waitFor(active('done'))
    assert.deepEqual(installs, ['qwen'])
    assert.equal(saves[3].agentProtocol, 'qwen')
    assert.equal(saves[3].backendVoiceReuse, 'qwen:dashscope')
    assert.deepEqual(configurationActions, [], 'Install and use does not open Terminal')

    qwenInstalled = false
    await load()
    await waitFor(active('permissions'))
    await click('#setup-continue')
    await fill('[data-realtime-slot=credential]', 'demo-key')
    await click('#setup-continue')
    await click('#backend-picker-trigger')
    const installAndConfigureQwen = '[data-backend=qwen][data-install-first]'
    await waitFor(`document.querySelector('${installAndConfigureQwen}')?.textContent === 'Install and configure'`)
    await click(installAndConfigureQwen)
    await waitFor('document.querySelector("#backend-picker-name").textContent === "Qwen Code"')
    assert.deepEqual(installs, ['qwen', 'qwen'])
    assert.deepEqual(configurationActions, [{ backend: 'qwen', native: true }])
    assert.equal(saves.length, 4, 'Installing for manual configuration does not apply reuse')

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
    await click('#backend-tab')
    await click('#backend-picker-trigger')
    await click('[data-backend=opencode].backend-configure')
    await waitFor('document.body.textContent.includes("Native provider login opened")')
    assert.deepEqual(configurationActions, [
      { backend: 'qwen', native: true }, { backend: 'opencode', native: true },
    ])
    await click('#backend-picker-trigger')
    await click('[data-backend=qwen].backend-configure')
    await waitFor('document.querySelector("#backend-picker-name").textContent === "Qwen Code"')
    assert.deepEqual(configurationActions, [
      { backend: 'qwen', native: true }, { backend: 'opencode', native: true }, { backend: 'qwen', native: true },
    ])
    await click('#backend-picker-trigger')
    await click('[data-backend=llm].backend-configure')
    await waitFor('!document.querySelector(".backend-url-row").hidden && !document.querySelector(".backend-credential-row").hidden')
    assert.match(await run('document.querySelector(".backend-credential-row label").textContent'), /Model API key/)
    assert.equal(configurationActions.length, 3, 'Manual LLM configuration stays in the app')
    await fill('[data-realtime-slot=credential]', 'demo-key')
    await fill('#backend-model', 'my-chat-model')
    await fill('#backend-url', 'https://model-gateway.example/v1')
    await fill('#backend-credential', 'custom-model-key')
    await click('#apply-settings')
    await waitFor('document.querySelector("#message").textContent === "Applied."')
    assert.equal(saves[4].agentProtocol, 'llm')
    assert.equal(saves[4].backendVoiceReuse, '')
    assert.equal(saves[4].backendUrl, 'https://model-gateway.example/v1')
    assert.equal(saves[4].backendCredential, 'custom-model-key')

    setupRequired = true
    await load()
    await waitFor(active('permissions'))
    await click('#setup-continue')
    await click('#realtime-provider-trigger')
    await click('#realtime-provider [data-value=openai]')
    await fill('[data-realtime-slot=credential]', 'openai-example-key')
    await click('#setup-continue')
    await click('#backend-picker-trigger')
    await waitFor('document.querySelector("[data-backend=opencode].backend-configure")')
    assert.equal(await setupBadge('opencode'), 'Reuses OpenAI by default')
    assert.equal(await setupBadge('qoder'), 'Sign-in or authentication required')
    await click('input[name=agent-protocol][value=opencode]')
    await waitFor(active('done'))
    assert.equal(saves[5].backendVoiceReuse, 'opencode:openai')
    assert.equal(saves[5].backendModel, 'gpt-5-mini')
    assert.equal(saves[5].realtimeApiKey, 'openai-example-key')
    assert.equal(configurationActions.length, 3)
    runtimeBackend = { protocol: 'opencode', connected: false, error: 'Backend process unavailable' }
    await waitFor('!document.querySelector("#backend-recovery").hidden')
    assert.equal(await run(active('done')), true)
    assert.equal(await run('document.querySelector("#backend-voice-only").disabled'), false)

    setupRequired = false
    runtimeBackend = null
    loadedSettings = saves[5]
    await load()
    await waitFor('!document.querySelector("#open-setup-guide").disabled')
    await click('#voice-tab')
    await click('#realtime-provider-trigger')
    await click('#realtime-provider [data-value=google]')
    await fill('[data-realtime-slot=credential]', 'google-example-key')
    await click('#backend-tab')
    await click('#backend-picker-trigger')
    assert.equal(await setupBadge('opencode'), 'Reuses Google by default')
    assert.equal(await run('document.querySelector("#backend-model").value'), 'gemini-3.5-flash-lite')

    await click('input[name=agent-protocol][value=qwen]')
    assert.equal(saves.length, 6, 'Changing backends in Settings only prepares a draft')
    assert.equal(await run('document.querySelector("#backend-model").value'), 'gemini-3.5-flash-lite')
    await click('#backend-picker-trigger')
    await click('[data-backend=opencode].backend-configure')
    await waitFor('document.body.textContent.includes("Native provider login opened")')
    await click('#refresh-backends')
    await waitFor('document.querySelector("#backend-picker-status").textContent === "Uses backend configuration"')
    assert.deepEqual(configurationActions.at(-1), { backend: 'opencode', native: true })
    assert.equal(saves.length, 6)
    await click('#apply-settings')
    await waitFor('document.querySelector("#message").textContent === "Applied."')
    assert.equal(saves[6].backendVoiceReuse, '')
    assert.equal(saves[6].backendNativePreferences, 'opencode')
    assert.equal(saves[6].realtimeApiKey, 'google-example-key')

    loadedSettings = saves[6]
    await load()
    await waitFor('!document.querySelector("#open-setup-guide").disabled')
    await click('#backend-tab')
    await click('#backend-picker-trigger')
    await waitFor('document.querySelector("[data-backend=opencode].backend-configure")')
    assert.equal(await setupBadge('opencode'), 'Uses backend configuration')
    await click('input[name=agent-protocol][value=qwen]')
    await click('#backend-picker-trigger')
    await click('input[name=agent-protocol][value=opencode]')
    assert.equal(await setupBadge('opencode'), 'Uses backend configuration')
    assert.equal(saves.length, 7)
    await click('#backend-use-voice')
    assert.equal(saves.length, 7, 'Returning to voice reuse also waits for Apply')
    assert.equal(await run('document.querySelector("#backend-model").value'), 'gemini-3.5-flash-lite')
    await click('#apply-settings')
    await waitFor('document.querySelector("#message").textContent === "Applied."')
    assert.equal(saves[7].backendVoiceReuse, 'opencode:google')
    assert.equal(saves[7].backendNativePreferences, '')
    assert.equal(saves[7].backendModel, 'gemini-3.5-flash-lite')

    runtimeBackend = { protocol: 'opencode', connected: true, modelVerification: { state: 'untested' } }
    await waitFor('document.querySelector("#current-backend").textContent.includes("Model will be verified on the first task")')
    runtimeBackend = { ...runtimeBackend, modelVerification: { state: 'verified' } }
    await waitFor('document.querySelector("#current-backend").textContent.includes("Model verified")')
    runtimeBackend = { ...runtimeBackend, modelVerification: { state: 'failed', reason: 'model' } }
    await waitFor('!document.querySelector("#backend-recovery").hidden')
    assert.equal(await run('document.querySelector("#backend-recovery-message").textContent'), 'The current credential cannot access the selected model.')
    assert.equal(await run('document.querySelector("#backend-manual-recovery").hidden'), false)
    await click('#backend-change-model')
    assert.equal(await run('document.activeElement.id'), 'backend-model')
    assert.equal(saves.length, 8)

    openCodeAuthenticated = false
    await click('#refresh-backends')
    await waitFor('!document.querySelector("#refresh-backends").disabled')
    await click('#voice-tab')
    await click('#realtime-provider-trigger')
    await click('#realtime-provider [data-value=volcengine]')
    await fill('[data-realtime-slot=credential]', 'volcengine-example-key')
    await waitFor('document.querySelector("#backend-recovery-message").textContent.includes("save your voice settings")')
    assert.equal(await run('document.querySelector("#apply-settings").disabled'), true)
    await click('#backend-voice-only')
    await waitFor('document.querySelector("#message").textContent === "Applied."')
    assert.equal(saves[8].agentProtocol, 'none')
    assert.equal(saves[8].backendVoiceReuse, '')
    assert.equal(saves[8].realtimeProvider, 'volcengine')
    assert.equal(saves[8].realtimeApiKey, 'volcengine-example-key')
    await click('#backend-tab')
    await click('#backend-picker-trigger')

    deepseekInstalled = true
    await click('#refresh-backends')
    await waitFor('!document.querySelector("[data-backend=deepseek].backend-install")')
    assert.deepEqual(await firstBackend(), ['deepseek', 'DeepSeek Harness'])
    assert.equal(await run('document.querySelectorAll("#backend-list input[value=deepseek]").length'), 1)

    deepseekInstalled = false
    setupRequired = true
    runtimeBackend = null
    loadedSettings = { ...defaults, language: 'auto' }
    await load('zh-CN')
    await waitFor(active('permissions'))
    await click('#setup-continue')
    await fill('[data-realtime-slot=credential]', 'voice-test-key')
    await click('#setup-continue')
    await click('#backend-picker-trigger')
    const installDeepseek = '[data-backend=deepseek].backend-install'
    const pickerHidden = 'document.querySelector("#backend-picker-popover").hidden'
    const selection = 'document.querySelector("#backend-picker-trigger").dataset.backend'
    const pickerText = 'document.querySelector("#backend-picker-name").textContent'
    const installState = 'document.querySelector("#backend-install-status").dataset.state'
    const installTitle = 'document.querySelector("#backend-install-title").textContent'
    const installDetail = 'document.querySelector("#backend-install-detail").textContent'
    const deepseekBadge = 'document.querySelector(".backend-row.installing .backend-progress")?.textContent'
    const progress = (phase, extra) => window.webContents.send('qwen-audio-agent:backend-install-progress', {
      backend: 'deepseek', phase, ...extra,
    })
    const previouslySaved = saves.length
    await waitFor(`document.querySelector('${installDeepseek}')?.textContent === '安装并使用'`)
    await click(installDeepseek)
    await waitFor(`${installState} === 'preparing'`)
    assert.equal(await run(pickerHidden), false, 'Starting an install keeps the picker open')
    assert.equal(await run(selection), 'none', 'Pending installation does not change settings')
    assert.equal(await run(pickerText), 'DeepSeek Harness')
    assert.equal(await run(deepseekBadge), '准备安装…')
    assert.equal(await run(installTitle), '正在准备安装 DeepSeek Harness')
    assert.equal(await run('document.querySelector("#setup-continue").disabled'), true)
    await run('document.querySelector("#settings-form").requestSubmit()')
    assert.equal(saves.length, previouslySaved)

    await click('#backend-picker-trigger')
    assert.equal(await run(pickerHidden), true)
    progress('start', { step: 0, totalSteps: 2 })
    await waitFor(`${installState} === 'installing'`)
    assert.match(await run(installDetail), /第 1 步，共 2 步。/)
    progress('output', { chunk: 'Unformatted npm log' })
    await click('#backend-picker-trigger')
    assert.equal(await run(deepseekBadge), '正在安装…')
    assert.match(await run(installDetail), /请保持应用打开/)
    assert.equal(await run('document.querySelector("#backend-install-status").textContent.includes("Unformatted npm log")'), false)
    await click('#backend-picker-trigger')

    finishDeepseekInstall({ ok: false, error: { code: 'STEP_TIMEOUT' } })
    await waitFor(`${installState} === 'failed'`)
    assert.match(await run(installDetail), /安装超时/)
    assert.equal(await run(selection), 'none')
    assert.match(await run(pickerText), /不使用后台 Agent/)
    assert.equal(await run('document.querySelector("#backend-install-retry").hidden'), false)
    assert.equal(saves.length, previouslySaved)
    await click('#backend-install-retry')
    await waitFor(`${installState} === 'preparing'`)
    finishDeepseekInstall({ ok: false, error: { code: 'DECLINED' } })
    await waitFor(`${installState} === 'cancelled'`)
    assert.equal(await run(selection), 'none')
    await click('#backend-install-retry')
    await waitFor(`${installState} === 'preparing'`)
    progress('start', { step: 0, totalSteps: 1 })
    progress('verify')
    await waitFor(`${installState} === 'verifying'`)
    assert.equal(await run(pickerText), 'DeepSeek Harness')
    assert.equal(saves.length, previouslySaved)
    deepseekInstalled = true
    deferDeepseekSave = true
    finishDeepseekInstall({ ok: true, report: backendReport() })
    await waitFor(`${installState} === 'applying'`)
    assert.equal(await run(installTitle), 'DeepSeek Harness 已安装，正在应用设置')
    assert.equal(saves.at(-1).agentProtocol, 'deepseek')
    assert.equal(saves.at(-1).backendVoiceReuse, 'deepseek:dashscope')
    finishDeepseekSave(new Error('Test settings save failure'))
    await waitFor(`${installState} === 'apply-failed' && !document.querySelector("#setup-continue").disabled`)
    assert.equal(await run(active('backend')), true)
    assert.equal(await run('document.querySelector("#backend-install-retry").hidden'), true)
    await click('#setup-continue')
    await waitFor(`${installState} === 'applying'`)
    finishDeepseekSave()
    await waitFor(active('done'))
    assert.equal(saves.length, previouslySaved + 2)
    assert.equal(await run('document.querySelector("#setup-installed-backend").textContent'), '已将 DeepSeek Harness 设为后台 Agent。')
    assert.deepEqual(installs, ['qwen', 'qwen', 'deepseek', 'deepseek', 'deepseek'])

    deepseekInstalled = false
    deferDeepseekSave = false
    setupRequired = false
    loadedSettings = { ...defaults, realtimeApiKey: 'voice-test-key' }
    await load()
    await waitFor('!document.querySelector("#settings-header").hidden')
    await click('#backend-tab')
    await click('#backend-picker-trigger')
    await waitFor(`document.querySelector('${installDeepseek}')?.textContent === 'Install'`)
    await click(installDeepseek)
    await waitFor(`${installState} === 'preparing'`)
    const savedBeforeSettingsInstall = saves.length
    deepseekInstalled = true
    finishDeepseekInstall({ ok: true, report: backendReport() })
    await waitFor(`${installState} === 'installed' && ${selection} === 'deepseek'`)
    assert.equal(await run(installDetail), 'Click Apply to use it.')
    assert.equal(saves.length, savedBeforeSettingsInstall)
    await click('#apply-settings')
    await waitFor(`${installState} === 'applied'`)
    assert.equal(saves.at(-1).agentProtocol, 'deepseek')
  } finally {
    window.destroy()
    for (const name of Object.keys(handlers)) ipcMain.removeHandler(`qwen-audio-agent:${name}`)
  }
}
