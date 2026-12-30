import { apiProfile, defineProviderModels } from './profile.mjs'

export const DEFAULT_MINICPM_O_REALTIME_URL = 'ws://127.0.0.1:8006/v1/realtime?mode=audio'
export const DEFAULT_MINICPM_O_MODEL = 'openbmb/MiniCPM-o-4_5'
export const MINICPM_O_55_MODEL = 'MiniCPM-o-5.5'

export const modelbestModels = defineProviderModels(DEFAULT_MINICPM_O_MODEL, {
  'minicpm-o': apiProfile('minicpm-o', null, {
    adapter: 'minicpm-o', endpoint: DEFAULT_MINICPM_O_REALTIME_URL,
    visual: true, textInput: false, functionCalling: false,
  }),
  'minicpm-o-55': apiProfile('minicpm-o-55', null, {
    adapter: 'minicpm-o-55', endpoint: 'wss://api.modelbest.cn/v1/realtime?model=MiniCPM-o-5.5&mode=audio',
    textInput: false, sessionConstraints: { requiresApiKey: true, isolateCredentials: true },
  }),
}, {
  [DEFAULT_MINICPM_O_MODEL]: { label: 'MiniCPM-o 4.5', api: 'minicpm-o', voice: null },
  [MINICPM_O_55_MODEL]: { label: 'MiniCPM-o 5.5', api: 'minicpm-o-55', voice: null },
})
