import { permissionRequestText } from '../../frontend/frontend-tools.mjs'
import { createDoubaoProvider } from './doubao.mjs'
import { doubaoWire } from './doubao-protocol.mjs'
import { createDoubaoSeedRealtimeProtocol } from './doubao-seed-realtime-protocol.mjs'

export const doubaoSeedRealtimeProvider = {
  ...createDoubaoProvider({
    key: 'doubao-seed-realtime',
    createProtocol: createDoubaoSeedRealtimeProtocol,
    outputFormat: 'pcm_s16le',
    capabilities: { requiresResponseCreated: true, inputMuteOnSleep: true },
  }),

  buildSpeakResponse: (content, { speechText } = {}) => ({ speechText: speechText || content }),
  buildResultInjection: (content, { speechText } = {}) => ({
    item: doubaoWire.userTextItem(content),
    response: { speechText: speechText || content },
  }),
  buildPermissionInjection: permission => ({
    item: doubaoWire.userTextItem(permissionRequestText(permission)),
    response: { speechText: `需要你的授权：${permission.summary}。是否允许？` },
  }),
}
