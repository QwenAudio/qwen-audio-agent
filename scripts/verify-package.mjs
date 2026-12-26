#!/usr/bin/env node

import { spawnSync } from 'node:child_process'
import { dirname, posix, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { readFileSync } from 'node:fs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * Parse `npm pack --dry-run --json` stdout into a list of package entries.
 *
 * npm <=10 emits an array:      [ { id, name, files, ... }, ... ]
 * npm >=11 emits an object map: { "<pkgName>": { id, name, files, ... }, ... }
 * Both shapes carry identical per-package fields, so we normalise to an array
 * and let callers treat them uniformly.
 *
 * @param {string} stdout Raw stdout from `npm pack --dry-run --json`.
 * @returns {Array<object>} Package entries (one per packed package).
 */
export function parsePackOutput(stdout) {
  const trimmed = stdout.trim()
  if (!trimmed) {
    throw new Error('npm pack 输出为空')
  }
  const jsonText = extractLastJsonBlock(trimmed)
  if (!jsonText) {
    throw new Error('无法解析 npm pack 输出的 JSON：未找到 JSON 块')
  }
  let parsed
  try {
    parsed = JSON.parse(jsonText)
  } catch (error) {
    throw new Error(`无法解析 npm pack 输出的 JSON：${error.message}`)
  }
  const entries = Array.isArray(parsed) ? parsed : Object.values(parsed)
  return entries.filter(Boolean)
}

/**
 * Return exported package targets that are absent from an npm pack file list.
 * Exact exports must name one packaged file; pattern exports must match at
 * least one packaged file.
 *
 * @param {object} exportsMap The package.json exports map.
 * @param {Set<string>} files Paths emitted by npm pack.
 * @returns {string[]} Missing export targets.
 */
export function findMissingExportTargets(exportsMap, files) {
  const targets = new Set()
  const collect = (value) => {
    if (typeof value === 'string') {
      targets.add(value.replace(/^\.\//, ''))
      return
    }
    if (Array.isArray(value)) {
      value.forEach(collect)
      return
    }
    if (value && typeof value === 'object') {
      Object.values(value).forEach(collect)
    }
  }
  collect(exportsMap)

  return [...targets].filter((target) => {
    const wildcard = target.indexOf('*')
    if (wildcard === -1) return !files.has(target)
    const prefix = target.slice(0, wildcard)
    const suffix = target.slice(wildcard + 1)
    return ![...files].some(file => (
      file.startsWith(prefix)
      && file.endsWith(suffix)
      && file.length >= prefix.length + suffix.length
    ))
  })
}

// npm 10 在 `npm pack` 时会触发 `prepare` 生命周期脚本,构建工具(vite 等)的
// 日志会混入 stdout,污染 pack 的 JSON 输出(`--ignore-scripts` 不阻止 prepare)。
// 这里从 stdout 末尾按括号配对提取最后一个 JSON 块,以兼容前导/尾部噪声,同时
// 兼容 npm <=10 的数组与 npm >=11 的对象两种结构。
function extractLastJsonBlock(text) {
  let end = -1
  let endChar = ''
  for (let i = text.length - 1; i >= 0; i--) {
    const char = text[i]
    if (char === '}' || char === ']') {
      end = i
      endChar = char
      break
    }
  }
  if (end === -1) return null
  const startChar = endChar === '}' ? '{' : '['
  let depth = 1
  let start = -1
  for (let i = end - 1; i >= 0; i--) {
    const char = text[i]
    if (char === endChar) depth++
    else if (char === startChar) {
      depth--
      if (depth === 0) {
        start = i
        break
      }
    }
  }
  if (start === -1) return null
  return text.slice(start, end + 1)
}

const isMain = process.argv[1]
  && import.meta.url === pathToFileURL(process.argv[1]).href

if (isMain) {
  const npmExecutable = process.env.npm_execpath
  const command = npmExecutable ? process.execPath : (
    process.platform === 'win32' ? 'npm.cmd' : 'npm'
  )
  const args = [
    ...(npmExecutable ? [npmExecutable] : []),
    'pack',
    '--dry-run',
    '--json',
    '--ignore-scripts',
  ]
  const result = spawnSync(command, args, {
    cwd: root,
    env: process.env,
    encoding: 'utf8',
    shell: !npmExecutable && process.platform === 'win32',
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    process.stderr.write(result.stderr)
    throw new Error('npm pack 自检失败')
  }

  let packages
  try {
    packages = parsePackOutput(result.stdout)
  } catch (error) {
    process.stderr.write(result.stdout)
    throw error
  }
  if (packages.length !== 1) throw new Error('npm pack 返回了意外的包数量')
  const files = new Set(packages[0].files.map(file => file.path))
  const manifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
  const missingExports = findMissingExportTargets(manifest.exports, files)
  if (missingExports.length) {
    throw new Error(`npm 成品缺少公开导出目标：${missingExports.join(', ')}`)
  }
  const required = [
    'cli/bin/qwenaudio.mjs',
    'examples/webrtc/README.md',
    'examples/webrtc/README_ZH.md',
    'examples/webrtc/package.json',
    'examples/webrtc/start.mjs',
    'examples/webrtc/index.html',
    'examples/webrtc/client.mjs',
    'examples/webrtc/styles.css',
    'shared/gateway/webrtc.mjs',
    'shared/gateway/webrtc-browser.mjs',
    'shared/gateway/webrtc-message.mjs',
    'config/backends/openclaw/openclaw.json5',
    'CONTRIBUTING.md',
    'docs/architecture/deep-dive.md',
    'docs/architecture-overview.png',
    'NOTICE',
    'PRIVACY.md',
    'SECURITY.md',
    'THIRD_PARTY_NOTICES.md',
    'scripts/audit-dependencies.mjs',
    'scripts/check-desktop-release-env.mjs',
    'scripts/runtime/claude-code-acp.mjs',
    'scripts/runtime/codex-acp.mjs',
    'scripts/runtime/launcher.mjs',
    'scripts/runtime/openclaw-gateway.mjs',
    'scripts/runtime/openclaw.mjs',
    'scripts/runtime/opencode-server.mjs',
    'scripts/runtime/opencode.mjs',
    'scripts/runtime/pi-acp.mjs',
    'scripts/runtime/prepare-openclaw-config.mjs',
    'scripts/runtime/sync-openclaw-gateway-token.mjs',
    'scripts/install-global.mjs',
    'scripts/prepare-build.mjs',
    'server/src/backend/adapters/acp/backend-adapter.mjs',
    'server/src/backend/adapters/acp/process-client.mjs',
    'server/src/backend/adapters/acp/session-registry.mjs',
    'server/src/backend/adapters/acp/session-tools.mjs',
    'server/src/backend/backend-adapter-sdk.mjs',
    'server/src/backend/backend-adapter-conformance.mjs',
    'server/src/core/package-version.mjs',
    'config/frontend-agent/PROMPT.md',
    'config/frontend-agent/LIVE_PROMPT.md',
    'config/frontend-agent/SKYDIVE_PROMPT.md',
    'config/frontend-agent/ASSISTANT.md',
    'server/src/index.mjs',
    'shared/runtime-environment.mjs',
    'tui/src/index.mjs',
    'tui/src/input-parts.mjs',
    'tui/src/playback.mjs',
    'tui/src/runtime-configuration.mjs',
    'tui/src/terminal-renderers.mjs',
    'tui/src/macos-voice-io.mjs',
    'tui/src/pcm-audio.mjs',
    'tui/src/portaudio-voice-io.mjs',
    'web/dist/index.html',
  ]
  // Custom distributions may omit optional domains and their public exports.
  // For distributions retaining memory, verify its non-exported runtime assets.
  if (manifest.exports?.['./memory-provider']) {
    required.push(
      'server/src/memory/provider-factory.mjs',
      'server/src/memory/PROMPT.md',
      'shared/memory-provider-catalog.mjs',
    )
  }
  if (manifest.exports?.['./web-retrieval']) {
    required.push(
      'shared/web-search-configuration.mjs',
      'server/src/frontend/retrieval/frontend-retrieval-runtime.mjs',
      'server/src/frontend/retrieval/safe-url-fetcher.mjs',
      'server/src/frontend/retrieval/providers/factory.mjs',
    )
  }
  const missing = required.filter(file => !files.has(file))
  if (missing.length) {
    throw new Error(`npm 成品缺少必要文件：${missing.join(', ')}`)
  }
  const bundledVoiceMemPython = [...files].filter(file => (
    file.toLowerCase().includes('voicemem')
    && (file.endsWith('.py') || file.endsWith('requirements.txt'))
  ))
  if (bundledVoiceMemPython.length) {
    throw new Error(
      `npm 成品不应包含 VoiceMem Python 实现或依赖：${bundledVoiceMemPython.join(', ')}`,
    )
  }
  // desktop/src 默认不发布；下列纯 Node 模块随包交付给嵌入宿主
  // （对应 package.json exports 的 ./settings、./skin-store、./orb/*）。
  const publishedDesktopModules = new Set([
    'desktop/src/settings-store.mjs',
    'desktop/src/settings-config.mjs',
    'desktop/src/i18n.mjs',
    'desktop/src/skin-store.mjs',
    'desktop/src/orb-shell.mjs',
    'desktop/src/orb-window.mjs',
    'desktop/src/orb-placement.mjs',
    'desktop/src/orb-url.mjs',
    'desktop/src/security.mjs',
    'desktop/src/preload.cjs',
    'desktop/src/desktop-presence.mjs',
    'desktop/src/desktop-surface-layout.mjs',
  ])
  const forbidden = [...files].filter(file => (
    file.includes('/__pycache__/')
    || file.endsWith('.pyc')
    || file.includes('/node_modules/')
    || file.startsWith('node_modules/')
    || file.endsWith('.test.mjs')
    || file.split('/').includes('test')
    || /(^|\/)\.env(?:\.[^/]*)?$/.test(file) && !file.endsWith('/.env.example')
    || file.endsWith('.log')
    || (file.startsWith('examples/')
      && !file.startsWith('examples/webrtc/')
      && !file.startsWith('examples/ai-passport/')
      && !['examples/README.md', 'examples/README_ZH.md'].includes(file))
    || file.startsWith('scripts/manual/')
    || file.startsWith('packages/webrtc/')
    || file.startsWith('server/src/transport/webrtc/native/')
    || (file.startsWith('desktop/src/') && !publishedDesktopModules.has(file))
  ))
  if (forbidden.length) {
    throw new Error(`npm 成品包含不应发布的文件：${forbidden.join(', ')}`)
  }
  const brokenMarkdownLinks = []
  for (const file of files) {
    if (!file.endsWith('.md')) continue
    const content = readFileSync(resolve(root, file), 'utf8')
    for (const match of content.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
      const target = match[1].trim().replace(/^<|>$/g, '').split('#')[0]
      if (!target || /^[a-z][a-z\d+.-]*:/i.test(target)) continue
      const packagedTarget = posix.normalize(posix.join(posix.dirname(file), target))
      if (!files.has(packagedTarget)) {
        brokenMarkdownLinks.push(`${file} -> ${packagedTarget}`)
      }
    }
  }
  if (brokenMarkdownLinks.length) {
    throw new Error(
      `npm 成品包含失效的 Markdown 链接：${brokenMarkdownLinks.join(', ')}`,
    )
  }

  process.stdout.write(
    `npm 成品自检通过：${packages[0].filename}，共 ${files.size} 个文件。\n`,
  )
}
