// ModelBest selects the wire protocol through the endpoint. Keep custom
// deployments and the default local service on the original 4.5 protocol.
export const MINICPM_55_MODEL = 'MiniCPM-o-5.5'
export const MINICPM_55_LABEL = 'MiniCPM-o 5.5'

export function isMiniCpm55AudioEndpoint(value) {
  try {
    const url = new URL(value)
    return ['wss://api.modelbest.ai', 'wss://api.modelbest.cn'].includes(url.origin)
      && !url.username && !url.password && !url.hash
      && url.pathname === '/v1/realtime'
      && url.searchParams.getAll('model').length === 1
      && url.searchParams.get('model') === MINICPM_55_MODEL
      && url.searchParams.getAll('mode').length === 1
      && url.searchParams.get('mode') === 'audio'
  } catch {
    return false
  }
}
