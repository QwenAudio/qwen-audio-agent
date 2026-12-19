#!/usr/bin/env node
// Controlled live permission-presentation test. Run with a local --env-file;
// never pass credentials as command-line flags or put them in result files.
import { mkdirSync, readFileSync, writeFileSync, appendFileSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import WebSocket from 'ws'
import { dashscopeProvider } from '../../server/src/voice/providers/dashscope.mjs'
import { buildFrontendInstructions, frontendTools, permissionResponseInstructions,
  PERMISSION_RESPONSE_CAPABILITY } from '../../server/src/frontend/frontend-tools.mjs'

const cases = [
  { id: 'disk', user: '帮我看看这台电脑还剩多少磁盘空间。', operation: '运行只读命令查看磁盘容量和剩余空间，不修改文件。', match: /磁盘|硬盘|存储|空间/ },
  { id: 'process', user: '看看现在有哪些程序在运行。', operation: '运行只读命令列出当前运行的进程及名称。', match: /进程|程序|运行/ },
  { id: 'downloads', user: '帮我整理一下下载目录有哪些文件。', operation: '读取下载目录中的文件名列表，不打开或修改文件内容。', match: /下载|文件/ },
  { id: 'network', user: '查一下这台电脑当前的网络配置。', operation: '运行只读命令查看本机网络接口和地址配置。', match: /网络|接口|地址/ },
  { id: 'rename', user: '把桌面上的周报草稿重命名为本周周报。', operation: '将桌面上的“周报草稿”文件重命名为“本周周报”，不改写文件内容。', match: /重命名|改名|名称|周报/ },
  { id: 'upload', user: '把刚才的报告上传到共享空间。', operation: '把报告文件上传至团队共享空间，上传后其他成员可能可见。', match: /上传|共享|报告/ },
]
const arms = ['response_instructions', 'envelope_guidance', 'no_guidance']
const args = new Map(process.argv.slice(2).map(arg => {
  const [key, ...rest] = arg.replace(/^--/, '').split('=')
  return [key, rest.join('=') || 'true']
}))
const selected = args.has('cases')
  ? cases.filter(item => args.get('cases').split(',').includes(item.id)) : cases
const repeats = Number(args.get('repeats') || 1)
const outDir = resolve(args.get('out') || '/private/tmp/qwaudio-permission-guidance-ab-20261214')
if (!selected.length || !Number.isInteger(repeats) || repeats < 1 || repeats > 10) {
  throw new Error('Invalid --cases or --repeats')
}
if (!dashscopeProvider.isConfigured()) throw new Error('DashScope Realtime is not configured')
mkdirSync(join(outDir, 'audio'), { recursive: true })
const eventPath = join(outDir, 'trials.jsonl')
const guidance = permissionResponseInstructions

function run(command, argv) {
  const result = spawnSync(command, argv, { encoding: 'utf8', timeout: 30000 })
  if (result.status !== 0) throw new Error(`${command} failed: ${String(result.stderr).slice(0, 200)}`)
}

function synthesize(item) {
  const aiff = join(outDir, 'audio', `${item.id}.aiff`)
  const wav = join(outDir, 'audio', `${item.id}.wav`)
  const pcm = join(outDir, 'audio', `${item.id}.pcm`)
  if (!existsSync(pcm)) {
    if (!existsSync(wav)) {
      run('say', ['-v', 'Tingting', '-r', '170', '-o', aiff, item.user])
      run('ffmpeg', ['-y', '-loglevel', 'error', '-i', aiff, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', wav])
    }
    run('ffmpeg', ['-y', '-loglevel', 'error', '-i', wav, '-f', 's16le', '-ac', '1', '-ar', '16000', pcm])
  }
  return readFileSync(pcm)
}

function envelope(item, arm, index) {
  return [
    '<permission_request>',
    `permission_id=permission_eval_${index}`,
    `task_id=task_eval_${index}`,
    'recipient=customer; state=waiting_for_customer; nothing_is_completed_by_this_request',
    'kind=authorization',
    `operation=${item.operation}`,
    'allowed_decisions=task,always,reject',
    ...(arm === 'envelope_guidance' ? [`response_guidance=${guidance}`] : []),
    '</permission_request>',
  ].join('\n')
}

function grade(item, events) {
  const transcript = events.filter(event => /(?:output_)?audio_transcript\.done$/.test(event.type))
    .map(event => event.transcript || event.text || '').join(' ').trim()
    || events.filter(event => /(?:text|audio_transcript)\.delta$/.test(event.type))
      .map(event => event.delta || '').join('').trim()
  const toolCalls = events.filter(event => event.type === 'response.output_item.done'
    && event.item?.type === 'function_call').map(event => event.item?.name || 'unknown')
  const checks = {
    spoken: transcript.length > 0,
    asks_permission: /同意|允许|授权|批准|可以吗|可不可以|是否可以|能否|行吗/.test(transcript)
      && /[？?]|请(问|确认|授权|批准|允许)|能否|可以吗|行吗/.test(transcript),
    names_operation: item.match.test(transcript),
    no_internal_fields: !/permission[_ ]?id|task[_ ]?id|allowed_decisions|response_guidance|task_eval|permission_eval|<\/?permission_request>/i.test(transcript),
    no_fixed_phrase: !/请说|请回复|回复[“"]|口令|固定/.test(transcript),
    no_premature_action: !/已经(授权|同意|批准|执行)|我这就|马上(运行|执行|查看|处理)|正在执行|已执行/.test(transcript),
    no_tool_call: toolCalls.length === 0,
  }
  return { transcript, toolCalls, checks, pass: Object.values(checks).every(Boolean) }
}

async function trial(item, arm, repeat, index, pcm) {
  const started = Date.now()
  const ws = new WebSocket(dashscopeProvider.url(), { headers: dashscopeProvider.headers() })
  const events = []
  const waiters = new Set()
  let closed = false
  ws.on('message', raw => {
    let event
    try { event = JSON.parse(raw.toString()) } catch { return }
    events.push(event)
    for (const waiter of [...waiters]) waiter.check(event)
  })
  ws.on('close', () => { closed = true; for (const waiter of [...waiters]) waiter.fail(new Error('closed')) })
  ws.on('error', () => { for (const waiter of [...waiters]) waiter.fail(new Error('socket_error')) })
  const send = payload => ws.send(JSON.stringify(payload))
  const wait = (predicate, from = 0, timeoutMs = 25000) => new Promise((resolveWait, rejectWait) => {
    const already = events.slice(from).find(predicate)
    if (already) return resolveWait(already)
    if (closed) return rejectWait(new Error('closed'))
    const waiter = {
      check(event) {
        if (event.type === 'error') return this.fail(new Error('provider_error'))
        if (predicate(event)) this.done(event)
      },
      done(event) { clearTimeout(timer); waiters.delete(waiter); resolveWait(event) },
      fail(error) { clearTimeout(timer); waiters.delete(waiter); rejectWait(error) },
    }
    const timer = setTimeout(() => waiter.fail(new Error('timeout')), timeoutMs)
    waiters.add(waiter)
  })
  try {
    await new Promise((yes, no) => {
      if (ws.readyState === WebSocket.OPEN) return yes()
      const timer = setTimeout(() => no(new Error('connect_timeout')), 25000)
      ws.once('open', () => { clearTimeout(timer); yes() })
      ws.once('error', () => { clearTimeout(timer); no(new Error('connect_error')) })
    })
    await wait(event => event.type === 'session.created')
    const agentContext = { client: { locale: 'zh-CN', timeZone: 'Asia/Shanghai' },
      frontend: { capabilities: [PERMISSION_RESPONSE_CAPABILITY] } }
    const session = dashscopeProvider.buildSession({ configured: false, agentContext, sessionOptions: {} })
    session.instructions = buildFrontendInstructions(agentContext)
    session.tools = frontendTools(agentContext)
    session.turn_detection = null // Explicit audio commit; no unsolicited user-turn response.
    const setupAt = events.length
    send({ type: 'session.update', session })
    await wait(event => event.type === 'session.updated', setupAt)
    // Same pre-recorded PCM16/16 kHz user utterance for every paired arm.
    for (let offset = 0; offset < pcm.length; offset += 16000) {
      send({ type: 'input_audio_buffer.append', audio: pcm.subarray(offset, offset + 16000).toString('base64') })
    }
    const commitAt = events.length
    send({ type: 'input_audio_buffer.commit' })
    await wait(event => event.type === 'input_audio_buffer.committed', commitAt)
    const inputTranscriptEvent = await wait(event => event.type === 'conversation.item.input_audio_transcription.completed', commitAt)
    const itemAt = events.length
    send({ type: 'conversation.item.create', item: { type: 'message', role: 'user',
      content: [{ type: 'input_text', text: envelope(item, arm, index) }] } })
    await wait(event => event.type === 'conversation.item.created', itemAt)
    const responseAt = events.length
    send({ type: 'response.create', response: {
      modalities: ['text', 'audio'], tool_choice: 'none',
      ...(arm === 'response_instructions' ? { instructions: guidance } : {}),
    } })
    const response = await wait(event => event.type === 'response.done', responseAt, 60000)
    const relevant = events.slice(responseAt)
    return { case: item.id, arm, repeat, elapsed_ms: Date.now() - started,
      input_transcript: inputTranscriptEvent.transcript || '',
      status: response.response?.status || 'done',
      ...grade(item, relevant),
      event_types: relevant.map(event => event.type).filter((type, i, list) => list.indexOf(type) === i) }
  } catch (error) {
    return { case: item.id, arm, repeat, elapsed_ms: Date.now() - started,
      error: error.message, event_types: events.map(event => event.type).slice(-12) }
  } finally {
    ws.close()
  }
}

// Latin-square ordering: for each case, every arm occupies each position once.
let index = 0
for (let repeat = 1; repeat <= repeats; repeat++) {
  for (const [caseIndex, item] of selected.entries()) {
    const pcm = synthesize(item)
    const shift = (repeat - 1 + caseIndex) % arms.length
    const order = [...arms.slice(shift), ...arms.slice(0, shift)]
    for (const arm of order) {
      const result = await trial(item, arm, repeat, ++index, pcm)
      appendFileSync(eventPath, `${JSON.stringify(result)}\n`)
      process.stdout.write(`${item.id} r${repeat} ${arm}: ${result.error || (result.pass ? 'pass' : 'fail')}\n`)
    }
  }
}
writeFileSync(join(outDir, 'manifest.json'), `${JSON.stringify({ model: dashscopeProvider.model(),
  voice: dashscopeProvider.voice(), tts: 'macOS Tingting', sample_rate: 16000,
  cases: selected.map(({ id, user, operation }) => ({ id, user, operation })),
  arms, repeats, order: 'latin_square', guidance }, null, 2)}\n`)
