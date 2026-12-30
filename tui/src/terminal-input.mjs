import { GatewayClientEvent } from '../../shared/protocol/realtime-events.mjs'
import { normalizeInputParts } from '../../shared/input-parts.mjs'
import { inputPartsFromText } from './input-parts.mjs'

export function voiceOnlyInput(health = {}) {
  const profile = health.realtimeModelProfile
  if (health.realtimeModel && health.realtimeModel !== profile?.id) return false
  const model = profile?.modelCapabilities
  const transport = profile?.transportCapabilities
  return (model?.textInput === false || transport?.textInput === false)
    && (model?.audioInput === true || transport?.audioInput === true)
}

export async function sendTerminalInput(client, text, { health, staged = [], textOnly = false } = {}) {
  if (voiceOnlyInput(health)) {
    throw new Error('当前模型仅支持语音输入，文字和附件未发送。输入 /help 查看可用命令。')
  }
  if (!client?.ready) throw new Error('Gateway 尚未连接')
  const parts = normalizeInputParts(await inputPartsFromText(text, staged))
  // A file read may outlive the original connection. Never replay the draft
  // on a replacement client or echo a message that failed to leave this one.
  if (!client.ready || !client.send({
    type: GatewayClientEvent.INPUT_MESSAGE,
    parts,
    ...(textOnly ? { textOnly: true } : {}),
  })) throw new Error('Gateway 发送失败，请检查连接后重试')
  return parts
}
