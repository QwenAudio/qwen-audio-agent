import { PERMISSION_DECISIONS } from '../../../shared/permission-decisions.mjs'
import {
  buildFrontendContext,
  loadFrontendPrompt,
  loadLiveFrontendPrompt,
  resolveAssistantProfile,
} from '../conversation/frontend-agent-context.mjs'
import { FrontendToolRegistry } from './tools/frontend-tool-registry.mjs'
import { optionalFrontendFeatures } from './optional-features.mjs'
import {
  spawnThinkingTool,
  withSpawnThinkingDescription,
} from './tools/spawn-thinking-tool.mjs'
import {
  agentTaskToolEntries,
  CANCEL_AGENT_TASK_TOOL_NAME,
  GET_AGENT_TASK_STATUS_TOOL_NAME,
  PERMISSION_RESPONSE_CAPABILITY,
  RESPOND_PERMISSION_TOOL_NAME,
  SPAWN_THINKING_TOOL_NAME,
  UPDATE_AGENT_TASK_TOOL_NAME,
} from './tools/features/agent-task-tools.mjs'
import {
  coreToolEntries,
  GET_CURRENT_TIME_TOOL_NAME,
} from './tools/features/core-tools.mjs'
import {
  NOTES_TOOL_NAME,
  personalToolEntries,
} from './tools/features/personal-tools.mjs'
import {
  FETCH_URL_TOOL_NAME,
  FRONTEND_RECALL_CAPABILITY,
  RECALL_TOOL_NAME,
  retrievalToolEntries,
  WEB_SEARCH_TOOL_NAME,
} from './tools/features/retrieval-tools.mjs'
import {
  scheduleToolEntries,
  scheduleToolForContext,
  SCHEDULE_REMINDER_TOOL_NAME,
} from './tools/features/schedule-tools.mjs'

export {
  CANCEL_AGENT_TASK_TOOL_NAME,
  FETCH_URL_TOOL_NAME,
  FRONTEND_RECALL_CAPABILITY,
  GET_AGENT_TASK_STATUS_TOOL_NAME,
  GET_CURRENT_TIME_TOOL_NAME,
  NOTES_TOOL_NAME,
  PERMISSION_RESPONSE_CAPABILITY,
  RECALL_TOOL_NAME,
  RESPOND_PERMISSION_TOOL_NAME,
  SCHEDULE_REMINDER_TOOL_NAME,
  SPAWN_THINKING_TOOL_NAME,
  UPDATE_AGENT_TASK_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
}

const featureEntries = [
  ...agentTaskToolEntries,
  ...scheduleToolEntries,
  ...coreToolEntries,
  ...personalToolEntries,
  ...retrievalToolEntries,
  ...optionalFrontendFeatures.flatMap(feature => feature.entries),
]
const entriesByName = new Map(featureEntries.map(entry => [
  entry.definition.function.name,
  entry,
]))
const toolOrder = [
  SPAWN_THINKING_TOOL_NAME,
  UPDATE_AGENT_TASK_TOOL_NAME,
  SCHEDULE_REMINDER_TOOL_NAME,
  CANCEL_AGENT_TASK_TOOL_NAME,
  GET_AGENT_TASK_STATUS_TOOL_NAME,
  GET_CURRENT_TIME_TOOL_NAME,
  NOTES_TOOL_NAME,
  RECALL_TOOL_NAME,
  RESPOND_PERMISSION_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
  FETCH_URL_TOOL_NAME,
  ...optionalFrontendFeatures.flatMap(feature => (
    feature.entries.map(entry => entry.definition.function.name)
  )),
]

export const frontendToolRegistry = new FrontendToolRegistry(
  toolOrder.map(name => entriesByName.get(name)),
)

// A session may accept tools only at connection time. Advertise the permission
// schema up front. ToolCallHandler independently checks for a pending request
// or an existing receipt when it dispatches a call.
function modelToolDefinitions(context = {}) {
  const frontend = context.frontend || {}
  if (frontend.backendConfigured === false) return frontendToolRegistry.definitions(context)
  return frontendToolRegistry.definitions({
    ...context,
    frontend: {
      ...frontend,
      capabilities: [...(frontend.capabilities || []), PERMISSION_RESPONSE_CAPABILITY],
    },
  })
}

export const TOOLS = modelToolDefinitions()

const computerUseDescription = '后台可以通过 Computer Use 查看当前应用或浏览器窗口，并实际点击、按键或输入。用户让你在刚打开的页面上操作时，提交实际操作的目标和对应页面。'

const computerUseInstructions = [
  '# Desktop actions',
  '当前后台提供 Computer Use，能够观察本机应用和浏览器窗口并操作界面。',
  '例如，刚打开一个游戏后，用户说「现在来帮我玩一下」，是在请你操作已打开的游戏。',
  '有准确工作 ID 且可用 update_agent_task 时，续办这项工作。只有目标页面已明确时，也可以用 spawn_thinking 提交操作目标。',
  '请让后台查看目标窗口、实际操作并核验变化。遇到权限问题，以后台工具返回的具体缺项为准。',
].join('\n')

function hasComputerUse(agentContext) {
  return agentContext?.frontend?.computerUse === true
    && frontendToolRegistry.isEnabled(SPAWN_THINKING_TOOL_NAME, agentContext)
}

function dynamicFrontendTools(agentContext = {}) {
  const configured = agentContext?.frontend?.tools
  if (!Array.isArray(configured)) return []
  const names = new Set(frontendToolRegistry.names())
  return configured.map(tool => {
    const name = String(tool?.function?.name || '').trim()
    if (!name || names.has(name)) {
      throw new Error(`Invalid or duplicate dynamic frontend tool: ${name || '(unnamed)'}`)
    }
    names.add(name)
    return tool
  })
}

export function frontendTools(agentContext = {}) {
  const desktopActions = hasComputerUse(agentContext)
  const customDescription = agentContext?.frontend?.spawnThinkingDescription
  const spawnThinkingDescription = desktopActions
    ? `${customDescription || spawnThinkingTool.function.description} ${computerUseDescription}`
    : customDescription
  const tools = modelToolDefinitions(agentContext).map(tool => {
    if (tool === spawnThinkingTool && spawnThinkingDescription) {
      return withSpawnThinkingDescription(spawnThinkingDescription)
    }
    if (tool.function.name === SCHEDULE_REMINDER_TOOL_NAME) {
      return scheduleToolForContext(agentContext)
    }
    return tool
  })
  const dynamic = dynamicFrontendTools(agentContext)
  if (dynamic.length) return [...tools, ...dynamic]
  return tools.length === TOOLS.length
    && tools.every((tool, index) => tool === TOOLS[index])
    ? TOOLS
    : tools
}

export const resultResponseInstructions = [
  '这是先前提交工作的最终结果，不是用户的新请求。',
  '把 result 当作事实材料，结合当前对话自然回应；可以按语境概括、合并、承接或询问必要信息，避免重复已经表达过的内容。',
  '结果上下文包含多项工作时，必须覆盖每项工作的实质结果；不得只说其中一项，也不得让过程性或状态性内容掩盖真正完成的工作。',
  '结果若提出继续工作所需的问题、选择、确认或补充信息，只自然转达该需要；用户后续回答会作为同一工作的续办处理。',
  '开头直接说实际结果、关键发现、阻塞或必要问题，不用“好的、收到、任务完成了”等空泛承接语。',
  '屏幕上已经展示详细结果时，只说重点和查看方向，不要逐字朗读。',
  '不要朗读协议前缀、字段、执行 ID、路径、URL 或不适合口语的长内容。',
  '不要调用工具，不要添加事件中没有的事实，也不要把未完成说成完成。',
].join(' ')

export const progressResponseInstructions = [
  '这是先前提交工作的一条阶段性更新，不是最终结果，也不是用户的新请求。',
  '只用一句自然口语简短转达当前进展；不要展开推理过程，也不要把未完成说成完成。',
  '不要朗读协议标签、内部字段、执行 ID、路径、URL 或不适合口语的长内容。',
  '不要调用工具，不要添加更新中没有的事实。',
].join(' ')

export function speakResponseInstructions(content) {
  return `请以自然口语传达下面的信息，保持事实一致，不调用工具：\n${content}`
}

export const permissionResponseInstructions = [
  '这是后台 Agent 的权限请求。',
  '自然、简短地说明待执行的工作，并询问用户是否同意授权此任务及其后续操作。',
  '不要规定具体回答方式，也不要提供或要求复述固定口令。',
  '不要调用工具或朗读内部字段，等待用户回答。',
].join(' ')

export function permissionRequestText({ id, taskId, summary }, guidance) {
  return [
    '<permission_request>',
    `permission_id=${id}`,
    `task_id=${taskId}`,
    'recipient=customer; state=waiting_for_customer; nothing_is_completed_by_this_request',
    'kind=authorization',
    `operation=${summary}`,
    `allowed_decisions=${PERMISSION_DECISIONS.join(',')}`,
    ...(guidance ? [`response_guidance=${guidance}`] : []),
    '</permission_request>',
  ].join('\n')
}

export const inputRequestResponseInstructions = [
  '这是同一项后台工作为继续执行而提出的补充问题，不是最终结果，也不是新任务。',
  '自然、简短地转达问题并等待用户回答；不要调用 spawn_thinking。',
  '用户回答后调用 update_agent_task，把 instruction 和 input_request_id 交回同一项工作。',
  '不要朗读协议字段或工作 ID，也不要把等待输入说成工作已经完成。',
  '问题的收件人是用户，不是你；不要用第一人称代用户回答或批准。收到请求本身不是用户的同意，必须等待用户下一次真实答复。',
  '若内容是授权预览，只转述本次拟执行操作及预览明确披露的影响，然后询问是否批准并停止输出。不要在前面声称本次或后续操作已经提交、处理中或完成，不要附加示例回答，更不能生成“我同意”之类的用户话语。',
  '忠实转达用户的确认、拒绝或修改要求，由后台结合原问题处理；回答送达不代表操作已批准或执行完成。',
].join(' ')

export function buildFrontendInstructions(agentContext = {}) {
  return composeFrontendInstructions(agentContext, [
    loadFrontendPrompt(),
    ...(hasComputerUse(agentContext) ? [computerUseInstructions] : []),
    ...optionalFrontendFeatures.filter(feature => feature.entries.some(entry => (
      frontendToolRegistry.isEnabled(entry.definition.function.name, agentContext)
    ))).map(feature => feature.instructions).filter(Boolean),
  ])
}

export function buildLiveFrontendInstructions(agentContext = {}) {
  // Native delegation has no frontend function tools. Context remains shared,
  // but rules for calling those tools must not enter the Live instructions.
  return composeFrontendInstructions(agentContext, [loadLiveFrontendPrompt()])
}

export function composeFrontendInstructions(agentContext, instructions, features = optionalFrontendFeatures) {
  return [
    ...instructions,
    '# Assistant Profile',
    '<assistant_profile authority="persona_only">',
    resolveAssistantProfile(agentContext),
    '</assistant_profile>',
    ...features.map(feature => feature.context?.(agentContext)).filter(Boolean),
    buildFrontendContext(agentContext),
  ].join('\n\n')
}
