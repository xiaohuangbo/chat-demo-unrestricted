import { API_ORIGIN } from './transport.js'

/**
 * DeepSeek Search API（2.7.76，issue 需求「智能搜索 API 现已支持图片搜索」）。
 * POST {origin}/v1/tools/search —— 与聊天同一个 Bearer Key，同一账号 100 QPS、
 * 每 1000 次成功请求 5 元（服务端工具搜索不计费，客户端直查计费）。
 * 支持三种类型：text（网页）、text_to_image（以文搜图）、image_to_image（以图搜图，
 * 图片走 url 或纯 base64，可带相对坐标 region 裁剪区域）。
 * 图片搜索的 image.url / thumbnail_url 是 DeepSeek 临时直链：7 天有效、免 Key、
 * 可直接进 <img>，本模块按不透明字符串原样透传，不解析不拼接。
 */

export type SearchType = 'text' | 'text_to_image' | 'image_to_image'

export const SEARCH_TYPES: SearchType[] = ['text', 'text_to_image', 'image_to_image']

/** 参与搜索的图片区域，相对坐标 [0,1]，缺省整图 */
export type SearchRegion = {
  x_min?: number
  y_min?: number
  x_max?: number
  y_max?: number
}

export type SearchImageInput = {
  /** 含 host 的 HTTP/HTTPS 图片地址，≤8192 字符，不能带用户名/密码 */
  url?: string
  /** 纯 Base64（标准字母表，无 data: 前缀），解码后 ≤32 MiB */
  base64?: string
  region?: SearchRegion
}

export type SearchQuery = {
  /** 缺省 text */
  type?: SearchType
  /** 1～10000 个 Unicode 字符，不能全空白；text 必填，image_to_image 可选 */
  query?: string
  /** 1～50，缺省 10 */
  count?: number
  /** 触发搜索的用户原始问题；null 视为未提供 */
  ori_question?: string | null
  /** 优先返回本地化结果的 IP 地址 */
  localization?: string
  /** text 时 content 是正文字符串；图片搜索时是图文分段数组 */
  need_content?: boolean
  image?: SearchImageInput
}

/** 文本搜索结果项（content 为字符串，need_content=false 时空串） */
export type TextSearchResult = {
  type: 'text'
  rerank_score: number
  title: string
  url: string
  snippet: string
  summary: string
  content: string
  site_name: string | null
  site_icon: string | null
  date: string | null
  authority: number
}

/** 图片搜索 content 的图文交织分段 */
export type ImageContentSegment =
  | { type: 'text'; text: string }
  | { type: 'image'; img_url: string; img_alt: string }

/** 图片搜索结果项：image 子对象带原图/临时直链/缩略图 */
export type ImageSearchResult = {
  type: Exclude<SearchType, 'text'>
  image: {
    /** 原站图片地址，可能缺省也不保证可访问 */
    originurl: string
    image_alt: string
    /** DeepSeek 临时直链（7 天），不可用时 null */
    url: string | null
    thumbnail_url: string | null
  }
  rerank_score: number
  title: string
  url: string
  snippet: string
  summary: string
  content: ImageContentSegment[]
  site_name: string | null
  site_icon: string | null
  date: string | null
  authority: number
}

export type SearchResultItem = TextSearchResult | ImageSearchResult

export type SearchResponse = {
  type: SearchType
  results: SearchResultItem[]
}

export class SearchApiError extends Error {
  status: number
  code: string
  /** 408/429/5xx 按文档属只读可重试；4xx 其它不改请求体重试无意义 */
  retryable: boolean
  constructor(status: number, message: string, code = '') {
    super(message)
    this.name = 'SearchApiError'
    this.status = status
    this.code = code
    this.retryable = status === 408 || status === 429 || status >= 500
  }
}

export const SEARCH_LIMITS = {
  query: 10_000,
  countMin: 1,
  countMax: 50,
  imageBase64Bytes: 32 * 1024 * 1024,
  imageUrlChars: 8192,
}

const cleanText = (value: unknown, max: number): string =>
  typeof value === 'string' ? value.slice(0, max) : ''

const num = (value: unknown, fallback = 0): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback

const clampNum = (value: unknown, min: number, max: number, fallback: number): number => {
  const n = num(value, NaN)
  if (!Number.isFinite(n)) {
    return fallback
  }
  return Math.min(max, Math.max(min, Math.round(n)))
}

/** data: URL / 空白 / URL-safe 变体的宽容归一：只留标准字母表纯 base64 */
export const toPureBase64 = (value: string): string => {
  const stripped = value.trim().replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '')
  // 上游要标准字母表；把 -_ 变体换回来并去掉尾部非法 padding 差异
  return stripped.replace(/-/g, '+').replace(/_/g, '/')
}

/** base64 字符串的解码后字节数估算（长度×3/4 减 padding） */
const base64Bytes = (value: string): number =>
  Math.floor((value.length * 3) / 4) - (value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0)

const validHttpUrl = (raw: string): boolean => {
  try {
    const u = new URL(raw)
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname !== '' && !u.username && !u.password
  } catch {
    return false
  }
}

/**
 * 归一化并校验请求体：本地先挡一遍文档硬限制（错误信息中文、给面板直接展示），
 * 省一次 400 往返。未知字段不透传——文档说会忽略，我们连发都不发。
 */
export const buildSearchBody = (input: SearchQuery): Record<string, unknown> => {
  const type: SearchType = SEARCH_TYPES.includes(input.type ?? 'text') ? (input.type ?? 'text') : 'text'
  const body: Record<string, unknown> = { type }
  const query = typeof input.query === 'string' ? input.query.slice(0, SEARCH_LIMITS.query) : ''
  if (type === 'image_to_image') {
    // query 可选；提供时不能全空白
    if (query.trim() !== '') {
      body.query = query
    }
    const image = input.image ?? {}
    const url = cleanText(image.url, SEARCH_LIMITS.imageUrlChars).trim()
    const base64 = image.base64 ? toPureBase64(image.base64) : ''
    if (url !== '' && base64 !== '') {
      throw new SearchApiError(400, '查询图片只能提供 url 或 base64 之一', 'invalid_request_error')
    }
    if (url === '' && base64 === '') {
      throw new SearchApiError(400, '以图搜图缺少查询图片（url 或 base64 必填其一）', 'invalid_request_error')
    }
    const imageBody: Record<string, unknown> = {}
    if (url !== '') {
      if (!validHttpUrl(url)) {
        throw new SearchApiError(400, '查询图片 url 需为含 host 的 HTTP/HTTPS 地址，且不带用户名密码', 'invalid_request_error')
      }
      imageBody.url = url
    } else {
      if (base64Bytes(base64) > SEARCH_LIMITS.imageBase64Bytes) {
        throw new SearchApiError(400, '查询图片解码后超过 32 MiB 上限', 'invalid_request_error')
      }
      imageBody.base64 = base64
    }
    if (image.region) {
      const pick = (value: unknown): number | undefined =>
        typeof value === 'number' && Number.isFinite(value) ? value : undefined
      const xMin = pick(image.region.x_min) ?? 0
      const yMin = pick(image.region.y_min) ?? 0
      const xMax = pick(image.region.x_max) ?? 1
      const yMax = pick(image.region.y_max) ?? 1
      const inRange = (v: number) => v >= 0 && v <= 1
      if (!inRange(xMin) || !inRange(yMin) || !inRange(xMax) || !inRange(yMax) || xMax <= xMin || yMax <= yMin) {
        throw new SearchApiError(400, 'region 需满足 0≤x_min<x_max≤1 且 0≤y_min<y_max≤1', 'invalid_request_error')
      }
      imageBody.region = { x_min: xMin, y_min: yMin, x_max: xMax, y_max: yMax }
    }
    body.image = imageBody
  } else {
    // text 与 text_to_image：query 必填且不能全空白；text_to_image 传 image 会被服务端 400
    if (query.trim() === '') {
      throw new SearchApiError(400, type === 'text' ? '搜索词不能为空' : '以文搜图需要输入文本', 'invalid_request_error')
    }
    if (type === 'text_to_image' && input.image) {
      throw new SearchApiError(400, 'text_to_image 不接受查询图片，请改用 image_to_image', 'invalid_request_error')
    }
    body.query = query
  }
  body.count = clampNum(input.count, SEARCH_LIMITS.countMin, SEARCH_LIMITS.countMax, 10)
  if (input.ori_question !== undefined) {
    const ori = input.ori_question === null ? null : cleanText(input.ori_question, SEARCH_LIMITS.query)
    if (ori !== null) {
      body.ori_question = ori
    }
    // null 视为未提供：字段直接不出现
  }
  if (typeof input.localization === 'string' && input.localization.trim() !== '') {
    body.localization = input.localization.trim().slice(0, 64)
  }
  if (input.need_content === true) {
    body.need_content = true
  }
  return body
}

const nullish = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null)

const parseTextItem = (row: Record<string, unknown>, type: SearchType): TextSearchResult | ImageSearchResult => {
  const common = {
    rerank_score: num(row.rerank_score),
    title: cleanText(row.title, 600),
    url: cleanText(row.url, SEARCH_LIMITS.imageUrlChars),
    snippet: cleanText(row.snippet, 4000),
    summary: cleanText(row.summary, 8000),
    site_name: nullish(row.site_name),
    site_icon: nullish(row.site_icon),
    date: nullish(row.date),
    authority: num(row.authority, -1),
  }
  if (type === 'text') {
    return { type: 'text', ...common, content: cleanText(row.content, 200_000) }
  }
  const imageType = type as Exclude<SearchType, 'text'>
  const rawImage = (row.image && typeof row.image === 'object' ? row.image : {}) as Record<string, unknown>
  const content = Array.isArray(row.content)
    ? row.content.flatMap((seg): ImageContentSegment[] => {
        if (!seg || typeof seg !== 'object') {
          return []
        }
        const s = seg as Record<string, unknown>
        if (s.type === 'image') {
          const img = cleanText(s.img_url, SEARCH_LIMITS.imageUrlChars)
          return img === '' ? [] : [{ type: 'image', img_url: img, img_alt: cleanText(s.img_alt, 600) }]
        }
        if (s.type === 'text') {
          return [{ type: 'text', text: cleanText(s.text, 40_000) }]
        }
        return []
      })
    : []
  return {
    type: imageType,
    ...common,
    image: {
      originurl: cleanText(rawImage.originurl, SEARCH_LIMITS.imageUrlChars),
      image_alt: cleanText(rawImage.image_alt, 600),
      url: nullish(rawImage.url),
      thumbnail_url: nullish(rawImage.thumbnail_url),
    },
    content,
  }
}

/** 响应归一：字段宽容解析，坏行跳过；type 回显请求类型 */
export const parseSearchResponse = (payload: unknown): SearchResponse => {
  const root = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>
  const type: SearchType = SEARCH_TYPES.includes(root.type as SearchType) ? (root.type as SearchType) : 'text'
  const rows = Array.isArray(root.results) ? root.results : []
  const results = rows
    .filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === 'object' && !Array.isArray(row))
    .map((row) => parseTextItem(row, type))
    .filter((item) => item.url !== '' || (item.type !== 'text' && item.image.url !== null))
  return { type, results }
}

export type SearchFetch = typeof fetch

/**
 * 一次 Search API 调用。fetchImpl 注入点给单测与未来代理；
 * 非 200 抛 SearchApiError（OpenAI 兼容错误体取 error.message/code）。
 */
export const runSearch = async (
  apiKey: string,
  input: SearchQuery,
  options?: { signal?: AbortSignal; fetchImpl?: SearchFetch }
): Promise<SearchResponse> => {
  const key = apiKey.trim()
  if (key === '') {
    throw new SearchApiError(401, '缺少 DeepSeek API Key', 'authentication_error')
  }
  const body = buildSearchBody(input)
  const doFetch = options?.fetchImpl ?? globalThis.fetch
  let response: Response
  try {
    response = await doFetch(`${API_ORIGIN}/v1/tools/search`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: options?.signal,
    })
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw error
    }
    throw new SearchApiError(0, error instanceof Error ? error.message : String(error), 'network')
  }
  let payload: unknown = null
  try {
    payload = await response.json()
  } catch {
    payload = null
  }
  if (!response.ok) {
    const err = (payload as { error?: { message?: string; code?: string } } | null)?.error
    const message =
      err?.message ??
      (response.status === 402
        ? '账号余额不足（Search 按成功请求计费）'
        : response.status === 429
          ? '超过 Search QPS 限制（账号级 100），稍后重试'
          : `搜索请求失败（HTTP ${response.status}）`)
    throw new SearchApiError(response.status, message, err?.code ?? '')
  }
  return parseSearchResponse(payload)
}

/** 结果给模型的紧凑文本（MCP / 注入工具共用）：图片搜索带临时直链 markdown */
export const formatSearchForModel = (response: SearchResponse): string => {
  if (response.results.length === 0) {
    return '（没有搜索结果）'
  }
  return response.results
    .map((item, index) => {
      const head = `${index + 1}. ${item.title || item.url}\n   链接：${item.url}`
      const imageLine =
        item.type !== 'text' && 'image' in item
          ? `\n   图片：${item.image.url ?? item.image.thumbnail_url ?? item.image.originurl}${
              item.image.image_alt ? `（${item.image.image_alt}）` : ''
            }`
          : ''
      const body = item.summary || item.snippet
      return `${head}${imageLine}${body ? `\n   摘要：${body}` : ''}`
    })
    .join('\n')
}
