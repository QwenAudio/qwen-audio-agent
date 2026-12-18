// OpenClaw ACP / Gateway launcher (node module — cross-platform).
// Replaces scripts/openclaw shell script.
import { spawnAndProxy, commandAvailable, loadDotEnv } from './launcher.mjs'
import { spawnSync } from 'node:child_process'
import { mkdirSync, copyFileSync, existsSync, readFileSync, writeFileSync, renameSync, readdirSync, statSync, symlinkSync } from 'node:fs'
import { resolve, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomInt } from 'node:crypto'
import { resolveRuntimePaths } from '../../shared/runtime-paths.mjs'

const ROOT = resolve(join(fileURLToPath(import.meta.url), '..', '..', '..'))
const IS_WIN = process.platform === 'win32'
const IS_DESKTOP = process.env.QWEN_AUDIO_AGENT_DESKTOP === '1'
const DESKTOP_INSTALLED_ONLY = process.env.QWEN_AUDIO_AGENT_DESKTOP_INSTALLED_ONLY
const FIRST_ARG = process.argv[2] || ''
const CLI_ARGS = process.argv.slice(2)

loadDotEnv(resolve(ROOT))

function fatal(msg) { console.error(msg); process.exit(1) }

// ── run Node helper scripts ──────────────────────────────────────────────────

const SOURCE_ROOT = process.env.QWEN_AUDIO_AGENT_SOURCE_ROOT || ROOT

function runHelper(op, ...args) {
  const isDesktopHelper = SOURCE_ROOT !== ROOT
  const script = isDesktopHelper
    ? resolve(SOURCE_ROOT, 'server/src/process/openclaw-desktop-helper.mjs')
    : (op === 'prepare'
        ? resolve(ROOT, 'scripts/runtime/prepare-openclaw-config.mjs')
        : resolve(ROOT, 'scripts/runtime/sync-openclaw-gateway-token.mjs'))
  const env = IS_DESKTOP ? { ...process.env, ELECTRON_RUN_AS_NODE: '1' } : process.env
  // Desktop helper 接受 op 作为首参数；独立脚本（prepare/sync-token）不接受。
  const scriptArgs = isDesktopHelper ? [op, ...args] : args
  return spawnSync(process.execPath, [script, ...scriptArgs], { env, stdio: 'inherit' })
}

// ── directory setup ──────────────────────────────────────────────────────────

const paths = resolveRuntimePaths({ baseDirectory: ROOT })
const STATE_DIR = process.env.QWEN_AUDIO_AGENT_OPENCLAW_STATE_DIR || join(paths.stateDirectory, 'backends', 'openclaw')
const WORKSPACE = process.env.QWEN_AUDIO_AGENT_OPENCLAW_WORKSPACE || paths.sharedWorkspace
process.env.QWEN_AUDIO_AGENT_OPENCLAW_STATE_DIR = STATE_DIR
process.env.QWEN_AUDIO_AGENT_OPENCLAW_WORKSPACE = WORKSPACE
mkdirSync(STATE_DIR, { recursive: true })
mkdirSync(WORKSPACE, { recursive: true })
// ── managed OpenClaw ─────────────────────────────────────────────

let managed = false
const MODEL = (process.env.QWEN_AUDIO_AGENT_BACKEND_MODEL || '').toLowerCase()
const reuseProvider = process.env.QWEN_AUDIO_AGENT_OPENCLAW_REUSE_PROVIDER
const reuseKey = process.env.QWEN_AUDIO_AGENT_BACKEND_REUSE_API_KEY
const hasVoiceModel = Boolean(reuseKey && reuseProvider && process.env.QWEN_AUDIO_AGENT_OPENCLAW_REUSE_BASE_URL)
const managedModelKey = hasVoiceModel || Boolean(process.env.DASHSCOPE_API_KEY)
const EXTERNAL_SERVICE = (
  process.env.QWEN_AUDIO_AGENT_BACKEND_OWNERSHIP === 'external'
)
if (
  !EXTERNAL_SERVICE
  && !process.env.OPENCLAW_CONFIG_PATH
  && managedModelKey
  && MODEL
  && MODEL !== 'auto'
) {
  managed = true
  const cfgDir = join(STATE_DIR, 'config')
  const templatePath = join(ROOT, 'config', 'backends', 'openclaw', 'openclaw.json5')
  const configPath = join(cfgDir, 'openclaw.json5')
  mkdirSync(cfgDir, { recursive: true })
  const provider = hasVoiceModel ? reuseProvider : 'bailian'
  if (hasVoiceModel) {
    const template = readFileSync(templatePath, 'utf8')
    writeFileSync(configPath, template
      .replace('bailian: {', `${JSON.stringify(provider)}: {`)
      .replace('QWEN_AUDIO_AGENT_OPENCLAW_BAILIAN_BASE_URL', 'QWEN_AUDIO_AGENT_OPENCLAW_REUSE_BASE_URL')
      .replace('DASHSCOPE_API_KEY', 'QWEN_AUDIO_AGENT_BACKEND_REUSE_API_KEY')
      .replace('anthropic-messages', 'openai-completions')
      .replace('compat: { thinkingFormat: "openai" },', ''))
  } else if (templatePath !== configPath) copyFileSync(templatePath, configPath)
  process.env.OPENCLAW_CONFIG_PATH = configPath
  const modelId = process.env.QWEN_AUDIO_AGENT_BACKEND_MODEL.includes('/')
    ? process.env.QWEN_AUDIO_AGENT_BACKEND_MODEL.split('/')[1] : process.env.QWEN_AUDIO_AGENT_BACKEND_MODEL
  process.env.QWEN_AUDIO_AGENT_OPENCLAW_MODEL = `${provider}/${modelId}`
  process.env.QWEN_AUDIO_AGENT_OPENCLAW_MODEL_ID = modelId
  process.env.QWEN_AUDIO_AGENT_OPENCLAW_BAILIAN_BASE_URL ||= 'https://dashscope.aliyuncs.com/apps/anthropic'
}

// ── gateway-specific setup ───────────────────────────────────────────────────

if (FIRST_ARG === 'gateway') {
  if (!managed && !process.env.OPENCLAW_CONFIG_PATH) {
    const home = process.env.HOME || process.env.USERPROFILE
    if (home && existsSync(join(home, '.openclaw', 'openclaw.json'))) {
      process.env.OPENCLAW_CONFIG_PATH = join(home, '.openclaw', 'openclaw.json')
    }
  }
  const port = process.env.OPENCLAW_PORT || '18789'
  const runtimeDir = join(STATE_DIR, `gateway-${port}`)
  mkdirSync(runtimeDir, { recursive: true })
  process.env.OPENCLAW_STATE_DIR = runtimeDir
  if (!managed && process.env.OPENCLAW_CONFIG_PATH) {
    const userCfg = process.env.OPENCLAW_CONFIG_PATH
    const userState = dirname(userCfg)
    const runtimeCfg = join(runtimeDir, 'openclaw.json')
    runHelper('prepare', userCfg, runtimeCfg)
    process.env.OPENCLAW_CONFIG_PATH = runtimeCfg
    for (const cap of ['extensions', 'skills', 'plugin-skills', 'service-env']) {
      const src = join(userState, cap), dst = join(runtimeDir, cap)
      if (existsSync(src) && !existsSync(dst)) {
        try { if (IS_WIN) copyDir(src, dst); else symlinkSync(src, dst, 'dir') } catch { /* ok */ }
      }
    }
  }
}

// ── gateway token ────────────────────────────────────────────────────────────

let token = process.env.OPENCLAW_GATEWAY_TOKEN || process.env.AGENT_API_KEY || ''
process.env.OPENCLAW_GATEWAY_TOKEN = token
const tokenFile = process.env.OPENCLAW_GATEWAY_TOKEN_FILE || join(STATE_DIR, 'gateway-token')
if (token) {
  const tmp = `${tokenFile}.tmp.${randomInt(0, 99999)}`
  writeFileSync(tmp, `${token}\n`, { mode: 0o600 })
  renameSync(tmp, tokenFile)
} else if (FIRST_ARG === 'gateway') {
  runHelper('sync-token', tokenFile)
}
process.env.OPENCLAW_GATEWAY_TOKEN_FILE = tokenFile

// ── runtime routing ──────────────────────────────────────────────────────────

const RUNTIME = process.env.OPENCLAW_RUNTIME || 'auto'
const PKG = process.env.OPENCLAW_PACKAGE || 'openclaw@latest'
const BUNDLE_BIN = process.env.OPENCLAW_BUNDLE_BIN
  || join(process.env.HOME || process.env.USERPROFILE || '.', '.openclaw-bundle', 'wrapper', 'openclaw')

async function runBinary() {
  if (!process.env.OPENCLAW_BIN) fatal('OPENCLAW_RUNTIME=binary requires OPENCLAW_BIN.')
  await spawnAndProxy(process.env.OPENCLAW_BIN, CLI_ARGS)
}
async function runInstalled() {
  if (!commandAvailable('openclaw')) fatal('OPENCLAW_RUNTIME=installed requires openclaw on PATH.')
  await spawnAndProxy('openclaw', CLI_ARGS)
}
async function runBundle() {
  if (!existsSync(BUNDLE_BIN)) fatal('OPENCLAW_RUNTIME=bundle requires the enterprise bundle.')
  await spawnAndProxy(BUNDLE_BIN, CLI_ARGS)
}
async function runSource() {
  const dir = process.env.OPENCLAW_SOURCE_DIR
  if (!dir || !existsSync(join(dir, 'package.json'))) fatal('OPENCLAW_RUNTIME=source requires OPENCLAW_SOURCE_DIR.')
  if (!commandAvailable('corepack')) fatal('OpenClaw source mode requires corepack.')
  await spawnAndProxy('corepack', ['pnpm', 'openclaw', ...CLI_ARGS], { cwd: dir })
}
async function resolvePackageBinary(pkg, binaryName) {
  let stdout = ''
  // cmd.exe has no `which`. findExecutable resolves an extensionless result
  // from `where` to the corresponding Windows shim through PATHEXT.
  const lookup = IS_WIN ? 'where' : 'which'
  const code = await spawnAndProxy('npx', ['--yes', '--package', pkg, '--', lookup, binaryName], {
    inheritStdio: false,
    onStdout: chunk => { stdout += chunk },
  })
  if (code !== 0) return ''
  return stdout.trim().split(/\r?\n/)[0] || ''
}

async function runPackage() {
  if (DESKTOP_INSTALLED_ONLY === '1') fatal('OpenClaw is not installed. Install OpenClaw first.')
  if (!commandAvailable('npx')) fatal('OpenClaw package mode requires npx.')
  const binary = await resolvePackageBinary(PKG, 'openclaw')
  if (!binary) fatal(`Failed to resolve ${PKG}.`)
  await spawnAndProxy(binary, CLI_ARGS)
}
async function runManaged() {
  if (!managedModelKey) fatal('Automatic OpenClaw setup requires DASHSCOPE_API_KEY or a compatible voice reuse configuration.')
  if (!process.env.QWEN_AUDIO_AGENT_BACKEND_MODEL || MODEL === 'auto') {
    fatal('Automatic OpenClaw setup requires QWEN_AUDIO_AGENT_BACKEND_MODEL.')
  }
  await runPackage()
}

switch (RUNTIME) {
  case 'binary': await runBinary(); break
  case 'installed': await runInstalled(); break
  case 'bundle': await runBundle(); break
  case 'source': await runSource(); break
  case 'package': await runPackage(); break
  case 'auto': break
  default: fatal(`Unknown OPENCLAW_RUNTIME: ${RUNTIME}`)
}

if (RUNTIME === 'auto') {
  if (process.env.OPENCLAW_BIN) await runBinary()
  else if (process.env.OPENCLAW_SOURCE_DIR) await runSource()
  else if (process.env.OPENCLAW_BUNDLE_BIN && existsSync(BUNDLE_BIN)) await runBundle()
  else if (commandAvailable('openclaw')) await runInstalled()
  else if (existsSync(BUNDLE_BIN)) await runBundle()
  else await runManaged()
}

process.exit(0)

// ── recursive dir copy (Windows capability sharing) ──────────────────────────

function copyDir(src, dst) {
  mkdirSync(dst, { recursive: true })
  for (const e of readdirSync(src)) {
    const s = join(src, e), d = join(dst, e)
    statSync(s).isDirectory() ? copyDir(s, d) : copyFileSync(s, d)
  }
}
