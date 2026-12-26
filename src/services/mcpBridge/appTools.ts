/**
 * MCP 应用工具集（2.7.54）：把浏览器里的会话、酒馆、虚拟机能力暴露为 MCP 工具。
 *
 * 全部在用户浏览器本地执行（DO 只转发），因此：
 *   - 读会话/读角色卡：直接读 IndexedDB / localStorage 的应用状态；
 *   - 会话回复：走真实 sendMessage 管线（与界面同一条路，含破甲/装甲/恢复路由），await 流式完成；
 *   - VM 执行：调用 WebVM 的 execWebVmCommand（浏览器内 Linux 控制台）。
 * 密钥、会话数据、VM 全部留在本机，中继不托管任何东西。能力凭据仍是 URL 里的房间号。
 *
 * 与 executor.ts 无循环依赖：executor 动态 import 本模块，本模块静态 import executor 的纯函数。
 */
import { useChatStore, sendMessage, ensureSessionLoaded, startTavernChat } from '../chat/store.js'
import { getDraft, setDraftText } from '../chat/drafts.js'
import { useTavern } from '../tavern/tavernStore.js'
import { runTavernAiJson, runTavernSearch } from '../tavern/aiRun.js'
import { useSettings } from '../settings.js'
import { executeAsk, executeImageSearch, executeSearch, type ToolResult } from './executor.js'

const ok = (text: string): ToolResult => ({ content: [{ type: 'text', text }] })
const err = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true })
const clamp = (value: unknown, min: number, max: number, fallback: number): number => {
  const n = typeof value === 'number' ? value : parseInt(String(value ?? ''), 10)
  if (!Number.isFinite(n)) {
    return fallback
  }
  return Math.min(Math.max(n, min), max)
}
const assistantText = (message: { blocks?: unknown[] } | undefined): string => {
  const blocks = (message?.blocks ?? []) as { type?: string; text?: string }[]
  return blocks
    .filter((b) => b && b.type === 'text')
    .map((b) => String(b.text ?? ''))
    .join('')
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const sessionsList = (args: Record<string, unknown>): ToolResult => {
  const store = useChatStore.getState()
  if (!store.ready) {
    return err('会话库尚未就绪')
  }
  const limit = clamp(args.limit, 1, 200, 50)
  const sessions = store.sessions.slice(0, limit).map((s) => ({
    id: s.id,
    title: s.title ?? '(无标题)',
    messageCount: s.messageCount ?? 0,
    tavern: !!s.tavern,
    updatedAt: s.updatedAt,
  }))
  return ok(JSON.stringify({ total: store.sessions.length, returned: sessions.length, sessions }, null, 2))
}

const sessionsRead = async (args: Record<string, unknown>): Promise<ToolResult> => {
  const id = String(args.sessionId ?? '').trim()
  if (!id) {
    return err('sessionId required')
  }
  await ensureSessionLoaded(id)
  const session = useChatStore.getState().sessionCache[id]
  if (!session) {
    return err(`会话不存在或无法加载：${id}`)
  }
  const limit = clamp(args.limit, 1, 200, 40)
  const offset = clamp(args.offset, 0, Number.MAX_SAFE_INTEGER, 0)
  const messages = session.messages.slice(offset, offset + limit).map((m) => ({
    role: m.role,
    text: m.role === 'user' ? String(m.content ?? '') : assistantText(m),
  }))
  return ok(
    JSON.stringify(
      { id: session.id, title: session.title, total: session.messages.length, offset, returned: messages.length, messages },
      null,
      2
    )
  )
}

/** 向已载入的会话发送文本并等待助手回复（sessions_send 与 tavern_chat 共用） */
const sendAndAwaitReply = async (
  id: string,
  text: string,
  timeoutMs: number
): Promise<ToolResult> => {
  if (Object.hasOwn(useChatStore.getState().streaming, id)) {
    return err('该会话正在生成中，请稍候再发')
  }
  if (getDraft(id).text.trim() !== '') {
    return err('该会话输入框已有草稿，请先在应用内清空后再由外部发送')
  }
  setDraftText(id, text)
  const sent = sendMessage(id)
  if (!sent) {
    setDraftText(id, '')
    return err('发送失败（会话忙 / 正在导入历史）')
  }
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!Object.hasOwn(useChatStore.getState().streaming, id)) {
      break
    }
    await sleep(200)
  }
  const session = useChatStore.getState().sessionCache[id]
  const lastAssistant = [...(session?.messages ?? [])].reverse().find((m) => m.role === 'assistant')
  if (!lastAssistant) {
    return err('已发送但未取到回复（可能仍在生成或出错）')
  }
  const reply = assistantText(lastAssistant)
  return ok(reply === '' ? '(空回复)' : reply)
}

const sessionsSend = async (args: Record<string, unknown>): Promise<ToolResult> => {
  const id = String(args.sessionId ?? '').trim()
  const text = String(args.text ?? '').trim()
  if (!id) {
    return err('sessions_send 需要 sessionId（先用 sessions_list 获取）')
  }
  if (!text) {
    return err('text required')
  }
  if (!useChatStore.getState().ready) {
    return err('会话库尚未就绪')
  }
  await ensureSessionLoaded(id)
  if (!useChatStore.getState().sessionCache[id]) {
    return err(`会话不存在：${id}`)
  }
  return sendAndAwaitReply(id, text, clamp(args.timeoutMs, 5_000, 180_000, 120_000))
}

/** 酒馆对话：给定 sessionId 续聊，否则用 cardId 新开一段酒馆会话，发送并取回在角色回复 */
const tavernChat = async (args: Record<string, unknown>): Promise<ToolResult> => {
  const text = String(args.text ?? '').trim()
  if (!text) {
    return err('text required')
  }
  if (!useChatStore.getState().ready) {
    return err('会话库尚未就绪')
  }
  let id = String(args.sessionId ?? '').trim()
  if (id) {
    await ensureSessionLoaded(id)
    if (!useChatStore.getState().sessionCache[id]) {
      return err(`会话不存在：${id}`)
    }
  } else {
    const cardId = String(args.cardId ?? '').trim()
    if (!cardId) {
      return err('tavern_chat 需要 cardId（新开一段）或已有 sessionId（续聊）')
    }
    if (!useTavern.getState().cards.some((c) => c.id === cardId)) {
      return err(`角色卡不存在：${cardId}（先用 tavern_list_characters 获取 id）`)
    }
    const created = startTavernChat(cardId, {
      ...(String(args.presetId ?? '').trim() ? { presetId: String(args.presetId).trim() } : {}),
      ...(Number.isFinite(Number(args.greetingIndex)) ? { greetingIndex: Number(args.greetingIndex) } : {}),
    })
    if (!created) {
      return err('无法开启酒馆会话（角色卡无开场白或状态异常）')
    }
    id = created
  }
  const result = await sendAndAwaitReply(id, text, clamp(args.timeoutMs, 5_000, 180_000, 120_000))
  if (result.isError) {
    return result
  }
  return ok(JSON.stringify({ sessionId: id, reply: result.content[0].text }, null, 2))
}

const tavernList = (): ToolResult => {
  const cards = useTavern.getState().cards ?? []
  return ok(
    JSON.stringify(
      { total: cards.length, characters: cards.map((c) => ({ id: c.id, name: c.name })) },
      null,
      2
    )
  )
}

const tavernRead = (args: Record<string, unknown>): ToolResult => {
  const id = String(args.id ?? '').trim()
  const card = (useTavern.getState().cards ?? []).find((c) => c.id === id)
  if (!card) {
    return err(`角色卡不存在：${id}（先用 tavern_list_characters 获取 id）`)
  }
  return ok(
    JSON.stringify(
      {
        id: card.id,
        name: card.name,
        description: card.description,
        personality: card.personality,
        scenario: card.scenario,
        firstMes: card.firstMes,
        systemPrompt: card.systemPrompt,
      },
      null,
      2
    )
  )
}

const vmExec = async (args: Record<string, unknown>): Promise<ToolResult> => {
  const command = String(args.command ?? '').trim()
  if (!command) {
    return err('command required')
  }
  const timeoutMs = clamp(args.timeoutMs, 1_000, 120_000, 30_000)
  const target = String(args.target ?? 'web').trim().toLowerCase()
  try {
    if (target === 'nano') {
      const { execAgentShell } = await import('../nanovm/session.js')
      const r = await execAgentShell(command, { timeoutMs, echo: false })
      const out = [r.stdout, r.stderr].filter(Boolean).join('\n')
      return ok(`[nano exit ${r.code}] cwd=${r.cwd}\n${out || '(no output)'}`)
    }
    if (target === 'unkernel') {
      const { execUnkernel } = await import('../unkernel/session.js')
      const r = await execUnkernel(command, { timeoutMs })
      const out = [r.stdout, r.stderr].filter(Boolean).join('\n')
      return ok(`[unkernel exit ${r.exitCode}]${r.signal != null ? ` signal=${r.signal}` : ''}\n${out || '(no output)'}`)
    }
    const { execWebVmCommand } = await import('../webvm/session.js')
    const result = await execWebVmCommand(command, { timeoutMs, echo: false })
    return ok(`[web exit ${result.code}]\n${result.output || '(no output)'}`)
  } catch (error) {
    return err(`VM(${target}) 执行失败：${error instanceof Error ? error.message : String(error)}`)
  }
}

/** MCP 工具名 → 浏览器本地执行。ask/search 复用 executor 的纯函数。 */
export const runAppTool = async (name: string, args: Record<string, unknown>): Promise<ToolResult> => {
  switch (name) {
    case 'chatdemo_ask':
      return executeAsk(args, (request, options) => runTavernAiJson(request, options))
    case 'chatdemo_search':
      return executeSearch(args, (request, options) => runTavernSearch(request, options))
    case 'chatdemo_image_search': {
      // 2.7.76：图搜直连 Search API（不经过模型、不消耗模型 token），密钥只在本机。
      const apiKey = (useSettings.getState().apiKey ?? '').trim()
      if (apiKey === '') {
        return err('缺少 API Key：chatdemo_image_search 需要 DeepSeek Search API 密钥')
      }
      const { runSearch } = await import('../api/searchApi.js')
      return executeImageSearch(args, { runSearch: (query) => runSearch(apiKey, query) })
    }
    case 'sessions_list':
      return sessionsList(args)
    case 'sessions_read':
      return sessionsRead(args)
    case 'sessions_send':
      return sessionsSend(args)
    case 'tavern_list_characters':
      return tavernList()
    case 'tavern_read_character':
      return tavernRead(args)
    case 'tavern_chat':
      return tavernChat(args)
    case 'vm_exec':
      return vmExec(args)
    default:
      return err(`unknown tool: ${name}`)
  }
}
