import { apiProfile, defineProviderModels } from './profile.mjs'

export const DEFAULT_DOUBAO_SEEDUPLEX_REALTIME_MODEL = '1.2.6.1'
export const DOUBAO_SEED_REALTIME_MODEL = '1.3.0.0'
export const DEFAULT_DOUBAO_SEEDUPLEX_REALTIME_VOICE = 'zh_female_vv_jupiter_bigtts'
export const volcengineModels = defineProviderModels(DEFAULT_DOUBAO_SEEDUPLEX_REALTIME_MODEL, {
  'doubao-seeduplex': apiProfile('doubao-seeduplex', 'server_vad', { adapter: 'doubao-seeduplex' }),
  'doubao-seed-realtime': apiProfile('doubao-seed-realtime', null, {
    adapter: 'doubao-seed-realtime', endpoint: 'wss://openspeech.bytedance.com/api/v3/realtime',
    // Speech synthesis and tool results are not user text turns.
    textInput: false,
  }),
}, {
  [DEFAULT_DOUBAO_SEEDUPLEX_REALTIME_MODEL]: {
    label: 'Doubao Seeduplex 3.0 Realtime', api: 'doubao-seeduplex',
    voice: DEFAULT_DOUBAO_SEEDUPLEX_REALTIME_VOICE,
  },
  [DOUBAO_SEED_REALTIME_MODEL]: {
    label: 'Doubao Seed Realtime 1.0', api: 'doubao-seed-realtime',
    voice: DEFAULT_DOUBAO_SEEDUPLEX_REALTIME_VOICE,
  },
})
