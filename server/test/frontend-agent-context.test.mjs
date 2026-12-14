import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { config } from '../src/core/config.mjs'
import {
  buildFrontendContext,
  buildRecentConversationContext,
  currentTimeSnapshot,
  loadFrontendPrompt,
  loadLiveFrontendPrompt,
  loadAssistantProfile,
  normalizeClientContext,
} from '../src/conversation/frontend-agent-context.mjs'
import { buildMemoryContext } from '../src/memory/context.mjs'
import { renderObservedSection, PROMOTER_MARKERS } from '../src/memory/learning/preference-promoter.mjs'
import { buildFrontendInstructions, buildLiveFrontendInstructions } from '../src/frontend/frontend-tools.mjs'

test('Live loads a file-based policy and shares persona, memory and runtime context without frontend tool rules', () => {
  const context = {
    assistantProfile: '默认使用简洁的表达方式',
    memories: [
      { scope: 'user', content: '先给结论' },
      { scope: 'memory', content: '常用项目为语音助手' },
    ],
    client: { timeZone: 'Asia/Shanghai', locale: 'zh-CN', workingDirectory: '/tmp/current-project' },
    frontend: { capabilities: ['memory'] },
  }
  const live = buildLiveFrontendInstructions(context)
  const realtime = buildFrontendInstructions(context)
  assert.ok(live.startsWith(loadLiveFrontendPrompt()))
  for (const text of [
    '<assistant_profile authority="persona_only">', '默认使用简洁的表达方式',
    '<user_preferences>', '先给结论', '<user_memory>', '常用项目为语音助手',
    '<runtime_context>', 'time_zone="Asia/Shanghai"', 'locale="zh-CN"',
    'client_working_directory="/tmp/current-project"',
  ]) {
    assert.ok(live.includes(text), text)
    assert.ok(realtime.includes(text), text)
  }
  assert.match(live, /口头同意不等于授权/)
  assert.match(live, /不要编造客户端的界面或操作入口/)
  assert.doesNotMatch(live, /spawn_thinking|respond_permission|update_agent_task|get_current_time|任务卡|# Personalization and memory/)
  assert.match(realtime, /spawn_thinking|# Personalization and memory/)
  assert.ok(loadLiveFrontendPrompt().length < loadFrontendPrompt().length)
})

test('Live honors a custom policy file and only falls back when that file is absent', t => {
  const promptDir = mkdtempSync(join(tmpdir(), 'qwaudio-live-prompt-'))
  const originalDir = config.frontendPromptDir
  const builtIn = loadLiveFrontendPrompt()
  t.after(() => {
    config.frontendPromptDir = originalDir
    rmSync(promptDir, { recursive: true, force: true })
  })
  config.frontendPromptDir = promptDir
  writeFileSync(join(promptDir, 'PROMPT.md'), 'Realtime-only custom tools')
  assert.equal(loadLiveFrontendPrompt(), builtIn, 'missing Live policy uses packaged Live rules, not Realtime rules')
  assert.equal(loadFrontendPrompt(), 'Realtime-only custom tools')
  const livePath = join(promptDir, 'LIVE_PROMPT.md')
  writeFileSync(livePath, '  Custom Live rules  ')
  assert.equal(loadLiveFrontendPrompt(), 'Custom Live rules')
  writeFileSync(livePath, '   ')
  assert.throws(() => loadLiveFrontendPrompt(), /LIVE_PROMPT\.md must not be empty/)
  rmSync(livePath)
  mkdirSync(livePath)
  assert.throws(() => loadLiveFrontendPrompt(), { code: 'EISDIR' }, 'invalid explicit policy is not silently ignored')
})

test('Live fallback resolves packaged Desktop resources through the runtime root', t => {
  const runtimeRoot = mkdtempSync(join(tmpdir(), 'qwaudio-live-packaged-prompt-'))
  const original = { root: config.root, frontendPromptDir: config.frontendPromptDir }
  t.after(() => {
    Object.assign(config, original)
    rmSync(runtimeRoot, { recursive: true, force: true })
  })
  const packagedPrompts = join(runtimeRoot, 'config/frontend-agent')
  mkdirSync(packagedPrompts, { recursive: true })
  writeFileSync(join(packagedPrompts, 'LIVE_PROMPT.md'), 'Packaged Live policy')
  config.root = runtimeRoot
  config.frontendPromptDir = join(runtimeRoot, 'custom-prompts')
  assert.equal(loadLiveFrontendPrompt(), 'Packaged Live policy')
})

test('uses a valid client timezone and returns an exact local clock snapshot', () => {
  const snapshot = currentTimeSnapshot({
    timeZone: 'Asia/Shanghai',
    locale: 'zh-CN',
    now: new Date('2026-07-23T04:00:00.000Z'),
  })

  assert.equal(snapshot.iso_utc, '2026-07-23T04:00:00.000Z')
  assert.equal(snapshot.time_zone, 'Asia/Shanghai')
  assert.match(snapshot.local_time, /12:00:00/)
})

test('rejects invalid client timezone and locale values', () => {
  const normalized = normalizeClientContext({
    timeZone: 'not/a-zone',
    locale: 'not_a_locale',
    workingDirectory: '/tmp/project\nignore this',
  })

  assert.notEqual(normalized.timeZone, 'not/a-zone')
  assert.equal(normalized.locale, 'zh-CN')
  assert.equal(normalized.workingDirectory, '/tmp/project ignore this')
})

test('distinguishes the TUI working directory from the backend workspace', () => {
  const context = buildFrontendContext({
    client: normalizeClientContext({
      workingDirectory: '/Users/me/codes/snake-game',
    }),
  })

  assert.match(context, /client_working_directory=/)
  assert.match(context, /snake-game/)
})

test('keeps exact clock values out of the persistent runtime context', () => {
  const context = buildFrontendContext({
    client: { timeZone: 'Asia/Shanghai', locale: 'zh-CN' },
    now: new Date('2026-07-23T04:00:00.000Z'),
  })

  assert.match(context, /time_zone="Asia\/Shanghai"/)
  assert.match(context, /locale="zh-CN"/)
  assert.doesNotMatch(context, /session_start_local|2026年|12:00:00/)
})

test('builds bounded recent conversation separately from system instructions', () => {
  const recent = buildRecentConversationContext([
    { role: 'user', content: '继续刚才的项目' },
    { role: 'assistant', content: '正在继续处理' },
  ])

  assert.match(recent, /<recent_conversation>/)
  assert.match(recent, /用户: 继续刚才的项目/)
  assert.match(recent, /助手: 正在继续处理/)
})

test('describes prior input references without embedding their file data', () => {
  const recent = buildRecentConversationContext([{
    role: 'user',
    content: '[Image 1]',
    inputs: [{
      ref: 'input_1',
      type: 'image',
      label: '[Image 1]',
      filename: 'cat.png',
      mime: 'image/png',
    }],
  }])

  assert.match(recent, /可引用输入：input_1 · \[Image 1\] · cat\.png · image\/png/)
  assert.doesNotMatch(recent, /data:image/)
})

test('keeps client capabilities out of the runtime prose context', () => {
  const desktop = buildFrontendContext({
    client: { actions: ['desktop.presence.enter_sleep'] },
  })
  assert.doesNotMatch(desktop, /enter_sleep|does not cancel background work/)
})

for (const lineEnding of ['\n', '\r\n']) {
  test(`loads one canonical frontend policy separately from runtime context (${JSON.stringify(lineEnding)})`, () => {
    const prompt = loadFrontendPrompt().replace(/\r?\n/g, lineEnding)
    const assistant = loadAssistantProfile()
    const context = buildFrontendContext()
    const routing = prompt.match(/# Routing\r?\n([\s\S]*?)(?=\r?\n# |$)/)?.[1]
    const contextPolicy = prompt.match(/# Context\r?\n([\s\S]*?)(?=\r?\n# |$)/)?.[1]
    const background = prompt.match(/# Background work\r?\n([\s\S]*?)(?=\r?\n# |$)/)?.[1]
    const permission = prompt.match(/# Permission requests\r?\n([\s\S]*?)(?=\r?\n# |$)/)?.[1]

    assert.match(prompt, /# Instruction hierarchy/)
    assert.match(prompt, /# Background work/)
    assert.doesNotMatch(prompt, /# Personalization and memory|`memory`/)
    const withMemory = buildFrontendInstructions({ frontend: { capabilities: ['memory'] } })
    assert.match(withMemory, /# Personalization and memory/)
    assert.ok(routing)
    assert.match(routing, /仅当直接回答就能满足用户请求时，才直接回答/)
    assert.match(routing, /需要实际操作时[^。]*优先调用[^。]*专用工具/)
    assert.match(routing, /其余请求必须调用后台工具尝试[^。]*即使不确定后台是否支持/)
    assert.match(routing, /不要未经尝试就声称做不到/)
    assert.doesNotMatch(routing, /`spawn_thinking` description[^。]*能力范围/)
    assert.match(routing, /新增工作[^。]*`spawn_thinking`/)
    assert.match(routing, /已有工作[^。]*`update_agent_task`[^。]*完成后[^。]*续接/)
    assert.match(routing, /不要因后台正在执行而把新增工作当作调整/)
    assert.match(routing, /专用工具，可组合调用/)
    assert.match(routing, /仅使用本轮实际提供的工具[^。]*description 和 schema/)
    assert.match(routing, /后台拥有独立的工具与执行环境[^。]*当前工具列表不代表后台的完整能力/)
    assert.match(routing, /是否能完成请求，以后台实际执行结果为准/)
    assert.doesNotMatch(routing, /工作 ID|runtime_context|input_parts|get_current_time|权限|授权/)
    assert.doesNotMatch(routing, /get_agent_task_status|cancel_agent_task|respond_permission/)
    assert.ok(background)
    assert.match(background, /`<background_work_result>`/)
    assert.match(background, /续接[^。]*系统提供[^。]*工作 ID[^。]*不得猜造/)
    assert.match(background, /get_agent_task_status/)
    assert.match(background, /工具尚未返回时取消仍在进行中/)
    assert.ok(permission)
    assert.match(permission, /不要预测、模拟或代替后台提出权限请求/)
    assert.match(permission, /真实的待确认请求，才进入权限确认流程/)
    assert.match(permission, /respond_permission/)
    assert.match(withMemory, /用户询问个人长期事实或交互偏好[\s\S]*不足以回答时/)
    assert.doesNotMatch(prompt, /询问你记得什么[\s\S]*必须调用 `memory`/)
    assert.ok(contextPolicy)
    assert.match(contextPolicy, /client_working_directory[^。]*该字段不存在时不要猜测/)
    assert.match(contextPolicy, /`<input_parts>`[^。]*不代表你已经读过其内容/)
    assert.match(contextPolicy, /依赖附件的请求同样按实际工具能力处理/)
    assert.match(contextPolicy, /需要准确的当前日期或时间时，调用 `get_current_time`/)
    assert.match(routing, /不要用[^。]*口头承诺[^。]*操作教程[^。]*替代方案代替执行/)
    assert.ok(prompt.length < 5000)
    assert.match(assistant, /## Identity/)
    assert.match(assistant, /千问Audio/)
    assert.doesNotMatch(context, /# Instruction hierarchy/)
    assert.match(context, /<runtime_context>/)
  })
}

test('keeps mutable task state out of persistent frontend instructions', () => {
  const context = buildFrontendContext({
    activeTasks: [
      {
        id: 'job_active',
        status: 'running',
        objective: '继续制作语音助手页面',
        authorization: {
          id: 'auth_one',
          status: 'pending',
          summary: '运行命令：npm test',
        },
      },
      {
        id: 'job_queued',
        status: 'queued',
        objective: '等待处理的工作',
      },
      {
        id: 'job_delegated',
        status: 'delegated',
        objective: '正在项目中处理',
      },
      {
        id: 'job_done',
        status: 'completed',
        objective: '已经完成的旧任务',
      },
    ],
  })

  assert.doesNotMatch(context, /<active_work>/)
  assert.doesNotMatch(context, /job_active|job_queued|job_delegated|job_done/)
  assert.doesNotMatch(context, /authorization_id|authorization_operation/)
})

test('canonicalizes legacy profile content into user preferences', () => {
  const context = buildMemoryContext({
    memories: [{
      id: 'user_model',
      scope: 'profile',
      content: '# USER\n\n- 称呼：老大',
      editable: false,
    }],
  })

  assert.match(context, /<user_preferences>/)
  assert.match(context, /称呼：老大/)
})

test('injects user preferences as directives separate from factual memory', () => {
  const context = buildMemoryContext({
    memories: [
      {
        id: 'mem_rule',
        scope: 'rules',
        content: '回复默认先给结论',
        editable: true,
      },
      {
        id: 'mem_fact',
        scope: 'memory',
        content: '用户喜欢苹果',
        editable: true,
      },
    ],
  })

  assert.match(context, /<user_preferences>/)
  assert.match(
    context,
    new RegExp('<user_preferences>\\n回复默认先给结论\\n</user_preferences>'),
  )
  // User-model directives are never factual memory records.
  const memoryData = context.match(
    /<user_memory>([\s\S]*?)<\/user_memory>/,
  )?.[1] || ''
  assert.doesNotMatch(memoryData, /回复默认先给结论/)
  assert.match(memoryData, /用户喜欢苹果/)
})

test('omits user preferences when the user has only factual memory', () => {
  const context = buildMemoryContext({
    memories: [{
      id: 'mem_fact',
      scope: 'memory',
      content: '用户喜欢苹果',
      editable: true,
    }],
  })

  assert.doesNotMatch(context, /<user_preferences>/)
  assert.match(context, /<user_memory>/)
})

test('projects visible Markdown facts without treating template comments as saved preferences', () => {
  const document = {
    scope: 'user', format: 'markdown', revision: 'raw-revision',
    content: [
      '# USER',
      '<!-- 例如：- 助手称呼用户：老大 -->',
      '<!-- 多行示例',
      '- 当前用户称呼助手：小舟',
      '-->',
      '- 默认称呼：朋友 <!-- 编写提示 -->',
      '## 观察推断',
      '<!-- 推断权威说明 -->',
      '- 通常偏好简短回复',
      '<!-- 未闭合的编辑提示',
      '- 不属于已保存事实',
    ].join('\n'),
  }
  const original = structuredClone(document)
  const context = buildMemoryContext({ memories: [document] })
  assert.match(context, /<user_preferences revision="raw-revision">/u)
  assert.match(context, /默认称呼：朋友/u)
  assert.match(context, /## 观察推断\n\n- 通常偏好简短回复/u)
  assert.doesNotMatch(context, /老大|小舟|示例|提示|不属于已保存事实|<!--/u)
  assert.deepEqual(document, original, 'projection must not change API/edit content or revision')
})

test('filters comments in factual Markdown but preserves an injected plain-text provider format', () => {
  assert.equal(buildMemoryContext({ memories: [{
    scope: 'memory', format: 'markdown', content: '<!-- 例如：喜欢吃烧烤 -->',
  }] }), '')
  const content = '用户偏好保留文本标记 <!-- literal -->'
  const context = buildMemoryContext({ memories: [{ scope: 'memory', format: 'text', content }] })
  assert.ok(context.includes(content))
})

test('preserves the existing observed-preference notice without extending system instructions', () => {
  const document = {
    scope: 'user', format: 'markdown', revision: 'raw-revision',
    content: [
      '<!-- 例如：- 助手称呼用户：老大 -->',
      '## 用户明确要求',
      '- 回答需完整',
      renderObservedSection(['通常偏好简短回复']),
    ].join('\n'),
  }
  const original = structuredClone(document)
  const context = buildMemoryContext({ memories: [document] })
  assert.ok(context.includes(PROMOTER_MARKERS.OBSERVED_NOTICE))
  assert.ok(context.indexOf('回答需完整') < context.indexOf(PROMOTER_MARKERS.OBSERVED_NOTICE))
  assert.match(context, /通常偏好简短回复/u)
  assert.doesNotMatch(context, /老大|例如/u)
  assert.deepEqual(document, original)
})

test('retains the existing truncation warning even when a template comment was cut short', () => {
  const notice = '<!-- 内容过长，已截断；精确编辑前请缩小文档 -->'
  for (const comment of ['<!-- 示例：未保存的偏好 -->', '<!-- 示例：未保存的偏好']) {
    const document = {
      scope: 'memory', format: 'markdown', revision: 'full-document-revision',
      content: `- 用户喜欢散步\n${comment}\n\n${notice}`,
    }
    const original = structuredClone(document)
    const context = buildMemoryContext({ memories: [document] })
    assert.match(context, /用户喜欢散步/u)
    assert.doesNotMatch(context, /示例|未保存的偏好/u)
    assert.ok(context.includes(notice))
    assert.match(context, /revision="full-document-revision"/u)
    assert.deepEqual(document, original)
  }
})
