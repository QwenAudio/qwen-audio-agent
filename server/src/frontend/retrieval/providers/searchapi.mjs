import { PACKAGE_VERSION } from '../../../core/package-version.mjs'

const SEARCH_ENDPOINT = 'https://www.searchapi.io/api/v1/search'
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024
// SearchApi answers a search with no hits as HTTP 200 and this error text.
const NO_RESULTS_ERROR = "Google didn't return any results."

export class SearchApiWebSearchError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'SearchApiWebSearchError'
    this.code = code
  }
}

function clean(value) {
  return String(value || '').replace(/\s+/g, ' ').trim()
}

function publicUrl(value) {
  try {
    const url = new URL(clean(value))
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      return ''
    }
    return url.toString()
  } catch {
    return ''
  }
}

function hostname(value) {
  try {
    return new URL(value).hostname
  } catch {
    return ''
  }
}

function isGoogleRedirect(url) {
  try {
    const parsed = new URL(url)
    return /(^|\.)google\.[a-z.]+$/iu.test(parsed.hostname)
      && parsed.pathname === '/goto'
  } catch {
    return false
  }
}

// Many Google links, top results included, are opaque `google.com/goto`
// redirects. They still open the page, so the link is kept, but the source
// name comes from SearchApi's `domain` field instead of `www.google.com`.
export function projectSearchApiResults(payload) {
  const results = []
  const seen = new Set()
  for (const item of Array.isArray(payload?.organic_results) ? payload.organic_results : []) {
    if (!item || typeof item !== 'object') continue
    const url = publicUrl(item.link)
    const title = clean(item.title)
    if (!url || !title || seen.has(url)) continue
    seen.add(url)
    const snippet = clean(item.snippet)
    const domain = clean(item.domain)
    const source = domain || (isGoogleRedirect(url) ? '' : hostname(url))
    const publishedAt = clean(item.date)
    results.push({
      title,
      url,
      ...(snippet ? { snippet } : {}),
      ...(source ? { source } : {}),
      ...(publishedAt ? { publishedAt } : {}),
    })
  }
  return results
}

async function boundedJson(response) {
  const declaredLength = Number(response.headers?.get?.('content-length'))
  if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) {
    throw new SearchApiWebSearchError(
      'search_response_too_large',
      'SearchApi 返回内容过大。',
    )
  }
  const text = await response.text()
  if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) {
    throw new SearchApiWebSearchError(
      'search_response_too_large',
      'SearchApi 返回内容过大。',
    )
  }
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

export class SearchApiWebSearchProvider {
  constructor({ apiKey, fetchImpl = fetch } = {}) {
    this.apiKey = clean(apiKey)
    this.fetchImpl = fetchImpl
  }

  describe() {
    return {
      key: 'searchapi',
      label: 'SearchApi Google Search',
    }
  }

  isConfigured() {
    return Boolean(this.apiKey)
  }

  async search(query, { limit = 5, signal } = {}) {
    if (!this.isConfigured()) {
      throw new SearchApiWebSearchError(
        'search_not_configured',
        'SearchApi 未配置 SEARCHAPI_API_KEY。',
      )
    }
    const normalizedQuery = clean(query).slice(0, 400)
    if (!normalizedQuery) {
      throw new SearchApiWebSearchError(
        'missing_search_query',
        '搜索内容不能为空。',
      )
    }
    const boundedLimit = Math.max(1, Math.min(8, Math.trunc(Number(limit) || 5)))
    const url = new URL(SEARCH_ENDPOINT)
    url.searchParams.set('engine', 'google')
    url.searchParams.set('q', normalizedQuery)
    let response
    let payload
    try {
      response = await this.fetchImpl(url, {
        method: 'GET',
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${this.apiKey}`,
          'user-agent': `qwen-audio-agent/${PACKAGE_VERSION}`,
        },
        redirect: 'error',
        signal,
      })
      payload = await boundedJson(response)
    } catch (error) {
      if (error instanceof SearchApiWebSearchError) throw error
      throw new SearchApiWebSearchError(
        signal?.aborted ? 'search_aborted' : 'search_request_failed',
        signal?.aborted ? '搜索已中止。' : 'SearchApi 暂时不可用。',
      )
    }
    const apiError = clean(payload?.error).slice(0, 200)
    if (!response.ok) {
      throw new SearchApiWebSearchError(
        'search_request_failed',
        `SearchApi 返回 HTTP ${response.status}${apiError ? `：${apiError}` : '。'}`,
      )
    }
    if (!payload || typeof payload !== 'object') {
      throw new SearchApiWebSearchError(
        'search_request_failed',
        'SearchApi 返回的不是有效 JSON。',
      )
    }
    if (apiError && apiError !== NO_RESULTS_ERROR) {
      throw new SearchApiWebSearchError(
        'search_request_failed',
        `SearchApi 搜索失败：${apiError}`,
      )
    }
    // Google pages hold up to 10 results; trim to the requested limit here.
    const results = projectSearchApiResults(payload).slice(0, boundedLimit)
    if (!results.length) {
      throw new SearchApiWebSearchError(
        'search_results_missing',
        'SearchApi 没有返回结果。',
      )
    }
    return { results }
  }
}
