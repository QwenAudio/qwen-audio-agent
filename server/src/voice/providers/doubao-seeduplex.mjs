import { PERMISSION_DECISIONS } from '../../../../shared/permission-decisions.mjs'
import { speakResponseInstructions } from '../../frontend/frontend-tools.mjs'
import { createDoubaoProvider } from './doubao.mjs'
import { createDoubaoSeeduplexProtocol } from './doubao-seeduplex-protocol.mjs'

export const doubaoSeeduplexProvider = {
  ...createDoubaoProvider({
    key: 'doubao-seeduplex',
    aliases: ['doubao', 'seeduplex', 'volcengine'],
    createProtocol: createDoubaoSeeduplexProtocol,
    outputFormat: 'pcm',
    capabilities: { singleResponseSlot: true },
  }),

  buildSpeakResponse: content => ({
    instructions: speakResponseInstructions(content),
  }),

  buildResultInjection: content => ({
    item: {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: content }],
    },
    response: {
      instructions: content,
    },
  }),

  buildPermissionInjection: permission => ({
    item: {
      type: 'message',
      role: 'user',
      content: [{
        type: 'input_text',
        text: [
          '<permission_request>',
          `permission_id=${permission.id}`,
          `task_id=${permission.taskId}`,
          `operation=${permission.summary}`,
          `allowed_decisions=${PERMISSION_DECISIONS.join(',')}`,
          '</permission_request>',
        ].join('\n'),
      }],
    },
    response: {
      instructions: `请简短询问用户是否同意授权：${permission.summary}`,
    },
  }),
}
