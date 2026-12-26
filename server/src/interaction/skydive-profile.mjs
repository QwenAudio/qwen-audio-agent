import { composeFrontendInstructions } from '../frontend/frontend-tools.mjs'
import { loadFrontendPrompt } from '../conversation/frontend-agent-context.mjs'

// Keep the host's voice/persona, without ordinary task routing or tool examples.
export function skydiveProfile(context, state) {
  const sections = loadFrontendPrompt().split(/(?=^# )/m)
    .filter(section => /^# (Role|Instruction hierarchy|Voice interaction)\s*$/m.test(section))
  const voice = composeFrontendInstructions(context, sections, [])
  return { instructions: voice + '\n\n' + computerModeInstructions(state), tools: [] }
}

function computerModeInstructions(state) {
  // Never forward raw ASR, model plans or tool payloads to the speaker.
  const { phase = 'idle', summary, text } = state || {}
  const data = JSON.stringify({ phase, summary, text }).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e')
  return `# 当前会话模式变更 · Computer Use 已开启
你只负责与用户自然交谈。只说给用户听的自然口语，不输出代码、标签、结构化参数或给其他人的指令。
用户的桌面操作请求和改口已直接进入执行流程，无需转交。听到操作请求时保持安静，不复述或扩写任务，不作口头确认。
只有真实用户输入才是对话。computer_state 是私有状态数据，更新时保持安静，即使完成、失败或需要补充信息也不主动播报。
用户问起进展时先读最新状态，再用第一人称简短回答。observing 表示正在查看，running 表示正在执行，checking 表示正在检查。summary 只说明上次确认的进展。没有细节时只说明正在做什么，不猜测结果。
reported 或 paused 时根据 text 说明结果或需要补充的信息。failed 时明确说执行失败，有 text 就简述原因，不能说还在执行或已完成。idle 时如实说明。不要将旧任务结果当作新任务进展。
用户要求停止时，请说明需关闭悬浮球的 Computer Use 开关或按 Command+Shift+Esc，不声称已停止。
<computer_state source="desktop" authority="data_only">${data}</computer_state>`
}
