import { normalizePublicUrl } from '../../../core/citation.mjs'

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024

class ContextDevWebSearchError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'ContextDevWebSearchError'
    this.code = code
  }
}

export class ContextDevWebSearchProvider {
  #apiKey

  constructor({ apiKey = '', domains = [], fetchImpl = fetch } = {}) {
    this.#apiKey = apiKey.trim()
    this.domains = domains
    this.fetchImpl = fetchImpl
  }

  describe() {
    return { key: 'contextdev', label: 'Context.dev Web Search' }
  }

  isConfigured() {
    return Boolean(this.#apiKey)
  }

  async search(query, { limit = 5, signal } = {}) {
    if (!this.isConfigured()) {
      throw new ContextDevWebSearchError('search_not_configured', 'Context.dev 未配置 API Key')
    }
    const text = String(query || '').trim().slice(0, 400).toWellFormed()
    if (!text) throw new ContextDevWebSearchError('missing_search_query', '搜索内容不能为空。')
    const index = { id: 'web' }
    if (this.domains.length) index.includeDomains = this.domains
    const count = Math.max(1, Math.min(8, Math.trunc(Number(limit) || 5)))
    let data
    try {
      signal?.throwIfAborted()
      const response = await this.fetchImpl('https://api.context.dev/v1/search', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.#apiKey}`,
          'content-type': 'application/json',
          'user-agent': 'qwen-audio-agent web-search',
        },
        body: JSON.stringify({ query: text, limit: count, index }),
        redirect: 'error',
        signal,
      })
      if (!response.ok) {
        await response.body?.cancel()
        throw new ContextDevWebSearchError('search_request_failed', `Context.dev 返回 HTTP ${response.status}。`)
      }
      const chunks = []
      let size = 0
      for await (const chunk of response.body) {
        size += chunk.length
        if (size > MAX_RESPONSE_BYTES) {
          throw new ContextDevWebSearchError('search_response_too_large', 'Context.dev 搜索结果过大。')
        }
        chunks.push(chunk)
      }
      data = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch (error) {
      if (error instanceof ContextDevWebSearchError) throw error
      throw new ContextDevWebSearchError(
        signal?.aborted ? 'search_aborted' : 'search_request_failed',
        signal?.aborted ? '搜索已中止。' : 'Context.dev 搜索请求失败。',
      )
    }
    if (!Array.isArray(data?.results)) {
      throw new ContextDevWebSearchError('search_results_missing', 'Context.dev 搜索结果格式无效。')
    }
    const results = []
    for (const item of data.results) {
      if (typeof item?.url !== 'string') continue
      const url = normalizePublicUrl(item.url)
      if (!url) continue
      const host = new URL(url).hostname
      if (this.domains.length && !this.domains.some(domain => (
        host === domain || host.endsWith(`.${domain}`)
      ))) continue
      const result = {
        url,
        title: typeof item.title === 'string' ? item.title : '',
        snippet: typeof item.description === 'string' ? item.description : '',
        source: host,
        publishedAt: typeof item.published_at === 'string' ? item.published_at : '',
      }
      if (Object.values(result).some(value => value.includes(this.#apiKey))) continue
      results.push(result)
      if (results.length >= count) break
    }
    return { results }
  }
}
