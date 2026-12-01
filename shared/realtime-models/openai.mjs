import { apiProfile, defineProviderModels } from './profile.mjs'

export const DEFAULT_OPENAI_REALTIME_MODEL = 'gpt-realtime-2.1'
export const DEFAULT_GPT_LIVE_1_REALTIME_MODEL = 'gpt-live-1'
export const DEFAULT_OPENAI_REALTIME_URL = 'wss://api.openai.com/v1/realtime'
export const DEFAULT_GPT_LIVE_1_REALTIME_URL = 'wss://api.openai.com/v1/live/sessions'

// Models belong to the service; each API binding selects its own wire adapter.
export const openaiModels = defineProviderModels(DEFAULT_OPENAI_REALTIME_MODEL, {
  realtime: apiProfile('openai-realtime', 'server_vad', {
    adapter: 'openai-realtime', endpoint: DEFAULT_OPENAI_REALTIME_URL,
  }),
  live: apiProfile('openai-live', null, {
    adapter: 'openai-live', endpoint: DEFAULT_GPT_LIVE_1_REALTIME_URL,
    functionCalling: false,
  }),
}, {
  [DEFAULT_OPENAI_REALTIME_MODEL]: {
    label: 'GPT Realtime 2.1', api: 'realtime', voice: null,
  },
  [DEFAULT_GPT_LIVE_1_REALTIME_MODEL]: {
    label: 'GPT-Live 1', api: 'live', voice: null,
  },
})
