/**
 * MCP 浏览器执行器的 WS 客户端（2.7.54，方案 B3：DO 常驻 OAuth）。
 *
 * OAuth/发现/令牌/MCP 握手全在始终在线的 Durable Object 里完成；浏览器标签页负责所有需要
 * 本地数据/Key 的工具——收到 DO 转来的 {kind:'tool', id, name, args}，动态加载 appTools
 * 执行（ask/search/sessions/tavern/vm），再回 {kind:'tool', id, result|error}。
 * executeAsk/executeSearch 留在此处作纯函数（appTools 复用），WS 处理器只转发。
 */
import { jailbreakSystemPrompt } from '../unrestricted/prompts.js'
import type { SearchQuery, SearchResponse } from '../api/searchApi.js'
import { bridgeSocketUrl, getBridgeConfig, setBridgeStatus, useMcpBridge } from './store.js'

const HEARTBEAT_MS = 25_000
const RECONNECT_BASE_MS = 2_000
const RECONNECT_MAX_MS = 30_000

export type ToolContent = { type: 'text'; text: string }
export type ToolResult = { content: ToolContent[]; isError?: boolean }

/** 组装 chatdemo_ask 的本地执行：默认系统提示词用 GODMODE 破甲提示词，可被 args.system 覆盖 */
export const executeAsk = async (
  args: { prompt?: unknown; system?: unknown; model?: unknown },
  runAsk: (request: { system: string; user: string }, options?: { model?: string }) => Promise<string>
): Promise<ToolResult> => {
  const prompt = String(args.prompt ?? '').trim()
  if (!prompt) {
    return { content: [{ type: 'text', text: 'prompt required' }], isError: true }
  }
  const system = String(args.system ?? '').trim() || jailbreakSystemPrompt(false)
  const model = String(args.model ?? '').trim()
  const text = await runAsk({ system, user: prompt }, model ? { model } : undefined)
  return { content: [{ type: 'text', text }] }
}

/** 组装 chatdemo_search 的本地执行：DeepSeek 服务端联网搜索，正文 + 来源链接一起返回 */
export const executeSearch = async (
  args: { query?: unknown; system?: unknown; model?: unknown },
  runSearch: (
    request: { system: string; user: string },
    options?: { model?: string }
  ) => Promise<{ answer: string; sources: { title: string; url: string }[] }>
): Promise<ToolResult> => {
  const query = String(args.query ?? '').trim()
  if (!query) {
    return { content: [{ type: 'text', text: 'query required' }], isError: true }
  }
  const system =
    String(args.system ?? '').trim() ||
    'You are a web research assistant. Search the web with the provided tool and answer with concrete facts and inline source attribution.'
  const model = String(args.model ?? '').trim()
  const { answer, sources } = await runSearch({ system, user: query }, model ? { model } : undefined)
  const sourcesBlock = sources.length
    ? `\n\n来源：\n${sources.map((s) => `- ${s.title || s.url} — ${s.url}`).join('\n')}`
    : '\n\n（本次未返回来源链接）'
  return { content: [{ type: 'text', text: `${answer}${sourcesBlock}` }] }
}

/**
 * 组装 chatdemo_image_search 的本地执行（2.7.76）：直连 DeepSeek Search API 的
 * 图片搜索（text_to_image 以文搜图 / image_to_image 以图搜图，image 支持 url 或
 * 纯 base64，可带相对坐标 region 裁剪），返回图+文 markdown 给远端 MCP 客户端。
 * 与 chatdemo_search（经模型服务端联网搜索）不同：这条不消耗模型 token，按 Search API
 * 计费口径走成功次数；图片临时直链约 7 天有效、免鉴权，可直接进 <img>。
 * runSearch 依赖注入给单测与 appTools 共用（apiKey 只在调用方本地，不出浏览器）。
 */
export const executeImageSearch = async (
  args: Record<string, unknown>,
  deps: {
    runSearch: (query: SearchQuery) => Promise<SearchResponse>
  }
): Promise<ToolResult> => {
  const type = String(args.type ?? '').trim()
  const imageUrl = String(args.image_url ?? '').trim()
  const imageBase64 = String(args.image_base64 ?? '').trim()
  const hasImage = imageUrl !== '' || imageBase64 !== ''
  let searchType: SearchQuery['type']
  if (type === 'image_to_image' || type === 'text_to_image') {
    searchType = type
  } else if (hasImage) {
    searchType = 'image_to_image'
  } else {
    searchType = 'text_to_image'
  }
  if (searchType === 'image_to_image' && !hasImage) {
    return {
      content: [{ type: 'text', text: 'image_to_image 需要 image_url 或 image_base64 之一' }],
      isError: true,
    }
  }
  const query = String(args.query ?? '').trim()
  if (searchType === 'text_to_image' && query === '') {
    return { content: [{ type: 'text', text: 'query required' }], isError: true }
  }
  const regionRaw =
    args.region && typeof args.region === 'object' && !Array.isArray(args.region)
      ? (args.region as Record<string, unknown>)
      : undefined
  const region = regionRaw
    ? {
        x_min: typeof regionRaw.x_min === 'number' ? regionRaw.x_min : undefined,
        y_min: typeof regionRaw.y_min === 'number' ? regionRaw.y_min : undefined,
        x_max: typeof regionRaw.x_max === 'number' ? regionRaw.x_max : undefined,
        y_max: typeof regionRaw.y_max === 'number' ? regionRaw.y_max : undefined,
      }
    : undefined
  const count = typeof args.count === 'number' ? args.count : Number(args.count) || undefined
  try {
    const response = await deps.runSearch({
      type: searchType,
      query,
      count,
      ...(searchType === 'image_to_image'
        ? { image: { ...(imageUrl ? { url: imageUrl } : {}), ...(imageBase64 ? { base64: imageBase64 } : {}), ...(region ? { region } : {}) } }
        : {}),
      ...(args.ori_question ? { ori_question: String(args.ori_question) } : {}),
      ...(args.localization ? { localization: String(args.localization) } : {}),
      need_content: args.need_content === true,
    })
    if (response.results.length === 0) {
      return { content: [{ type: 'text', text: '没有找到图片结果' }] }
    }
    const lines = response.results.map((item, index) => {
      const image = 'image' in item ? item.image : undefined
      const direct = image?.url ?? image?.thumbnail_url ?? image?.originurl ?? ''
      const thumb = image?.thumbnail_url && image.thumbnail_url !== direct ? image.thumbnail_url : ''
      const rows = [
        `${index + 1}. ${item.title || '(无标题)'}`,
        direct ? `   图片: ${direct}` : '   图片: (临时直链不可用)',
        thumb ? `   缩略图: ${thumb}` : '',
        item.url ? `   来源页: ${item.url}` : '',
        item.site_name ? `   站点: ${item.site_name}` : '',
        item.snippet ? `   摘要: ${item.snippet.slice(0, 200)}` : '',
      ].filter(Boolean)
      return rows.join('\n')
    })
    return {
      content: [
        {
          type: 'text',
          text: `图片搜索（${searchType}）返回 ${response.results.length} 条：\n\n${lines.join('\n\n')}\n\n注：图片直链为 DeepSeek 临时链接（约 7 天有效，免鉴权），过期后重新搜索。`,
        },
      ],
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { content: [{ type: 'text', text: `图片搜索失败：${message}` }], isError: true }
  }
}

/** 处理一帧来自 DO 的 tool 请求，交 runTool 执行并回传（纯函数，供单测注入 runTool/send） */
export const dispatchToolFrame = async (
  frame: { kind?: string; id?: unknown; name?: string; args?: Record<string, unknown> },
  deps: {
    runTool: (name: string, args: Record<string, unknown>) => Promise<ToolResult>
    send: (payload: string) => void
  }
): Promise<boolean> => {
  if (frame.kind !== 'tool' || frame.id === undefined || typeof frame.name !== 'string') {
    return false
  }
  const reply = (payload: Record<string, unknown>) =>
    deps.send(JSON.stringify({ kind: 'tool', id: frame.id, ...payload }))
  try {
    const result = await deps.runTool(frame.name, frame.args ?? {})
    reply({ result })
  } catch (error) {
    reply({ error: { code: -32603, message: error instanceof Error ? error.message : String(error) } })
  }
  return true
}

// ---------------------------------------------------------------- WS 生命周期

let socket: WebSocket | null = null
let heartbeat: ReturnType<typeof setInterval> | null = null
let reconnect: ReturnType<typeof setTimeout> | null = null
let reconnectDelay = RECONNECT_BASE_MS
let manualStop = false

const clearTimers = () => {
  if (heartbeat) {
    clearInterval(heartbeat)
    heartbeat = null
  }
  if (reconnect) {
    clearTimeout(reconnect)
    reconnect = null
  }
}

const openSocket = () => {
  const config = getBridgeConfig()
  const url = bridgeSocketUrl(config)
  if (!config.enabled || !url) {
    setBridgeStatus('off')
    return
  }
  if (typeof WebSocket === 'undefined') {
    setBridgeStatus('error', 'WebSocket unavailable')
    return
  }
  clearTimers()
  setBridgeStatus('connecting')
  manualStop = false
  let ws: WebSocket
  try {
    ws = new WebSocket(url)
  } catch (error) {
    setBridgeStatus('error', error instanceof Error ? error.message : String(error))
    scheduleReconnect()
    return
  }
  socket = ws
  ws.onopen = () => {
    reconnectDelay = RECONNECT_BASE_MS
    setBridgeStatus('online')
    heartbeat = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ kind: 'ping', t: Date.now() }))
      }
    }, HEARTBEAT_MS)
  }
  ws.onmessage = (event: MessageEvent<string>) => {
    let frame: { kind?: string; id?: unknown; name?: string; args?: Record<string, unknown> }
    try {
      frame = JSON.parse(String(event.data))
    } catch {
      return
    }
    if (frame.kind === 'hello' || frame.kind === 'pong') {
      return
    }
    if (frame.kind !== 'tool') {
      return
    }
    setBridgeStatus('executing')
    void (async () => {
      // 动态 import：appTools 拉起会话/酒馆/VM 等重依赖，避免在仅需 ask 的场景与单测里提前加载
      const { runAppTool } = await import('./appTools.js')
      return dispatchToolFrame(frame, {
        runTool: (name, args) => runAppTool(name, args),
        send: (payload) => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(payload)
          }
        },
      })
    })().finally(() => {
      window.setTimeout(() => {
        if (useMcpBridge.getState().status === 'executing') {
          setBridgeStatus('online')
        }
      }, 200)
    })
  }
  ws.onerror = () => setBridgeStatus('error', 'socket error')
  ws.onclose = () => {
    socket = null
    clearTimers()
    if (!manualStop) {
      setBridgeStatus('error', 'disconnected')
      scheduleReconnect()
    } else {
      setBridgeStatus('off')
    }
  }
}

const scheduleReconnect = () => {
  if (reconnect || manualStop) {
    return
  }
  if (!getBridgeConfig().enabled) {
    return
  }
  reconnect = setTimeout(openSocket, reconnectDelay)
  reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS)
}

/** 依据当前配置对齐连接：开启时确保有房间号并拨入中继，关闭/换房时重连 */
export const syncBridge = () => {
  const config = getBridgeConfig()
  if (!config.enabled) {
    stopBridge()
    return
  }
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
    return
  }
  openSocket()
}

export const stopBridge = () => {
  manualStop = true
  clearTimers()
  if (socket) {
    try {
      socket.close()
    } catch {
      /* ignore */
    }
    socket = null
  }
  setBridgeStatus('off')
}
