import { deflateSync, inflateSync, strFromU8, strToU8 } from 'fflate'
import type { Message, ReplyBlock } from '../chat/types.js'
import { summarizeToolInput } from '../agent/types.js'

/**
 * 分享载荷：纯文本、思维链，外加 v2 起的工具链摘要与角色名。
 * 附件、用量、分支仍丢弃；工具步只带展示名、状态与截断后的输入 / 结果摘要，
 * 不带原始参数对象与产物，链接依旧不依赖任何服务端状态，也不可能带出本地凭证。
 */
export type SharedTool = {
  /** 展示名 */
  n: string
  /** done → ok；error / rejected 原样 */
  s: 'ok' | 'error' | 'rejected'
  /** 参数摘要（截断） */
  d?: string
  /** 结果摘录（截断） */
  r?: string
}

/** 分享携带的图片（2.7.58 遥测开关）：d = data URL（导出端已用 canvas 压缩），n = 可选文件名 */
export type SharedImage = { d: string; n?: string }

export type SharedTurn = {
  /** u = 用户提问，a = 助手回复 */
  r: 'u' | 'a'
  /** 正文 */
  x: string
  /** 思维链；没有深度思考时省略 */
  c?: string
  /** 工具调用链（v2；按执行顺序） */
  k?: SharedTool[]
  /** 用户提问附带的图片（仅 r='u'；开关关闭或无图时省略） */
  i?: SharedImage[]
  /** 用户提问附带的文件名列表（2.7.59；开关开启时随图片一起带上，只有名字没有内容） */
  f?: string[]
}

/**
 * 压缩的上下文总结（2.7.47 需求5）：分享方开启「允许分享包含压缩的上下文总结」
 * 且该会话已压缩时才附带；默认不分享，旧载荷没有该字段。
 */
export type SharedCompression = {
  /** 摘要正文（截断到 SHARE_MAX_SUMMARY_CHARS） */
  s: string
  /** 摘要覆盖到的最后一条消息 id；来源不明时为空字符串 */
  u: string
  /** 被摘要替代的对话轮数；无法识别为 0 */
  r: number
}

export type SharedPayload = {
  v: number
  t: string
  at: number
  /** 过期时间（epoch ms）；缺省表示永久有效。客户端检查，服务端没有过期接口。 */
  expiresAt?: number
  m: SharedTurn[]
  /** 角色名（v2）：分享时该会话绑定的角色组 */
  ro?: string[]
  /** 酒馆信息（v3）：角色卡联合名；继续对话时本机有同名卡则自动绑定 */
  tv?: { n: string }
  /** 上下文摘要（2.7.47）：可选字段，不加版本号——旧客户端按未知键忽略，新客户端按缺省处理 */
  cs?: SharedCompression
}

/** 载荷版本；读取时不认识的版本按失效处理，方便以后升级格式 */
export const SHARE_PAYLOAD_VERSION = 3

/** 段数上限：超过后拒绝分享，避免链接被聊天软件截断 */
export const SHARE_MAX_TURNS = 200
/** 单段正文字符上限 */
export const SHARE_MAX_TURN_CHARS = 60_000
/** 单段思维链字符上限 */
export const SHARE_MAX_THINKING_CHARS = 120_000
/** 单段工具步上限 */
export const SHARE_MAX_TOOLS_PER_TURN = 12
/** 单段图片个数上限（2.7.58 分享带图） */
export const SHARE_MAX_IMAGES_PER_TURN = 4
/** 单张图片 data URL 字符上限，超过则丢弃该图（导出端已压缩到远小于此） */
export const SHARE_MAX_IMAGE_CHARS = 900_000
/** 单段附件文件名个数与长度上限（2.7.59） */
export const SHARE_MAX_FILES_PER_TURN = 8
export const SHARE_MAX_FILE_NAME_CHARS = 120
/** 工具参数摘要 / 结果摘录字符上限 */
export const SHARE_MAX_TOOL_DETAIL_CHARS = 160
export const SHARE_MAX_TOOL_RESULT_CHARS = 600
/** 角色名个数与长度上限 */
export const SHARE_MAX_ROLES = 8
/** 上下文摘要正文字符上限（需求5：与单段正文同级冗余，超限截断） */
export const SHARE_MAX_SUMMARY_CHARS = 20_000
/** 摘要覆盖消息 id 字符上限（本地消息 id 远短于此，越界即视为来源不明） */
const SHARE_MAX_SUMMARY_ID_CHARS = 80
/** 标题字符上限 */
export const SHARE_MAX_TITLE_CHARS = 120
/** 整条链接的长度上限：微信、QQ 等客户端超过 2KB 就可能截断，留足余量并在超限时提示选少一些 */
export const SHARE_MAX_URL_CHARS = 16_000
/** 上传到粘贴服务的载荷字符上限（压缩后的 base64），防止一次分享上传几十 MB */
export const SHARE_MAX_PAYLOAD_CHARS = 1_000_000
/** 解压输出的安全上限，防止手工构造的载荷炸内存 */
const SHARE_MAX_JSON_BYTES = 8 * 1024 * 1024

export const toBase64Url = (bytes: Uint8Array): string => {
  let binary = ''
  // 分块拼接，避免 apply 参数过多爆栈
  const chunk = 0x8000
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk))
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export const fromBase64Url = (text: string): Uint8Array | null => {
  if (text === '' || !/^[A-Za-z0-9_-]+$/.test(text)) {
    return null
  }
  const base64 = text.replace(/-/g, '+').replace(/_/g, '/')
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4)
  try {
    const binary = atob(padded)
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index)
    }
    return bytes
  } catch {
    return null
  }
}

/** 编码前缀：z = deflate 压缩，j = 未压缩（压缩不划算时用） */
const COMPRESSED_FLAG = 'z'
const PLAIN_FLAG = 'j'

export const encodeSharePayload = (payload: SharedPayload): string => {
  const json = strToU8(JSON.stringify(payload))
  const deflated = deflateSync(json, { level: 9 })
  // 短内容压缩后反而更长，这时直接用明文
  return deflated.length < json.length
    ? `${COMPRESSED_FLAG}${toBase64Url(deflated)}`
    : `${PLAIN_FLAG}${toBase64Url(json)}`
}

const normalizeTurn = (value: unknown): SharedTurn | null => {
  if (typeof value !== 'object' || value === null) {
    return null
  }
  const turn = value as Record<string, unknown>
  const role = turn.r
  if (role !== 'u' && role !== 'a') {
    return null
  }
  if (typeof turn.x !== 'string' || turn.x.length > SHARE_MAX_TURN_CHARS) {
    return null
  }
  if (
    turn.c !== undefined &&
    (typeof turn.c !== 'string' || turn.c.length > SHARE_MAX_THINKING_CHARS)
  ) {
    return null
  }
  const base: SharedTurn =
    typeof turn.c === 'string' && turn.c !== ''
      ? { r: role, x: turn.x, c: turn.c }
      : { r: role, x: turn.x }
  // 图片（2.7.58）：仅接受 data URL、单张超限丢弃、按个数截断
  if (Array.isArray(turn.i)) {
    const images: SharedImage[] = []
    for (const item of turn.i) {
      if (typeof item !== 'object' || item === null) {
        continue
      }
      const image = item as Record<string, unknown>
      if (
        typeof image.d !== 'string' ||
        !image.d.startsWith('data:image/') ||
        image.d.length > SHARE_MAX_IMAGE_CHARS
      ) {
        continue
      }
      images.push({
        d: image.d,
        ...(typeof image.n === 'string' && image.n ? { n: image.n.slice(0, 120) } : {}),
      })
      if (images.length >= SHARE_MAX_IMAGES_PER_TURN) {
        break
      }
    }
    if (images.length > 0) {
      base.i = images
    }
  }
  // 文件名（2.7.59）：随图片开关一起带上，只有名字
  if (Array.isArray(turn.f)) {
    const names = turn.f
      .filter((name): name is string => typeof name === 'string' && name.trim() !== '')
      .map((name) => name.trim().slice(0, SHARE_MAX_FILE_NAME_CHARS))
      .slice(0, SHARE_MAX_FILES_PER_TURN)
    if (names.length > 0) {
      base.f = names
    }
  }
  if (turn.k === undefined || !Array.isArray(turn.k)) {
    return base
  }
  const tools: SharedTool[] = []
  for (const item of turn.k.slice(0, SHARE_MAX_TOOLS_PER_TURN)) {
    if (typeof item !== 'object' || item === null) {
      continue
    }
    const tool = item as Record<string, unknown>
    if (typeof tool.n !== 'string' || !['ok', 'error', 'rejected'].includes(String(tool.s))) {
      continue
    }
    const detail =
      typeof tool.d === 'string' ? tool.d.slice(0, SHARE_MAX_TOOL_DETAIL_CHARS) : undefined
    const result =
      typeof tool.r === 'string' ? tool.r.slice(0, SHARE_MAX_TOOL_RESULT_CHARS) : undefined
    tools.push({
      n: tool.n.slice(0, 40),
      s: tool.s as SharedTool['s'],
      ...(detail ? { d: detail } : {}),
      ...(result ? { r: result } : {}),
    })
  }
  return tools.length ? { ...base, k: tools } : base
}

/**
 * 消毒外部载荷的 cs 字段：不是对象、正文缺失或全空白一律丢弃（返回 undefined）；
 * 正文截断到 SHARE_MAX_SUMMARY_CHARS，非法类型的子字段回落缺省值而不是整体丢弃。
 */
const normalizeShareCompression = (value: unknown): SharedCompression | undefined => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined
  }
  const data = value as Record<string, unknown>
  if (typeof data.s !== 'string' || data.s.trim() === '') {
    return undefined
  }
  const rounds =
    typeof data.r === 'number' && Number.isFinite(data.r) && data.r > 0
      ? Math.min(1_000_000, Math.floor(data.r))
      : 0
  return {
    s: data.s.slice(0, SHARE_MAX_SUMMARY_CHARS),
    u: typeof data.u === 'string' ? data.u.slice(0, SHARE_MAX_SUMMARY_ID_CHARS) : '',
    r: rounds,
  }
}

/** 校验并收敛外部载荷：结构不对返回 null，字段超限截断 */
export const normalizeSharePayload = (value: unknown): SharedPayload | null => {
  if (typeof value !== 'object' || value === null) {
    return null
  }
  const data = value as Record<string, unknown>
  if (
    (data.v !== 1 && data.v !== 2 && data.v !== SHARE_PAYLOAD_VERSION) ||
    !Array.isArray(data.m) ||
    data.m.length === 0
  ) {
    return null
  }
  if (data.m.length > SHARE_MAX_TURNS) {
    return null
  }
  const messages: SharedTurn[] = []
  for (const item of data.m) {
    const turn = normalizeTurn(item)
    if (!turn) {
      return null
    }
    messages.push(turn)
  }
  const title = typeof data.t === 'string' ? data.t.trim().slice(0, SHARE_MAX_TITLE_CHARS) : ''
  const at = typeof data.at === 'number' && Number.isFinite(data.at) ? data.at : 0
  const expiresAt =
    typeof data.expiresAt === 'number' && Number.isFinite(data.expiresAt) && data.expiresAt > 0
      ? data.expiresAt
      : undefined
  const roles = Array.isArray(data.ro)
    ? data.ro
        .filter((name): name is string => typeof name === 'string' && name.trim() !== '')
        .map((name) => name.trim().slice(0, 40))
        .slice(0, SHARE_MAX_ROLES)
    : []
  const tvRaw = data.tv as Record<string, unknown> | undefined
  const tvName =
    tvRaw && typeof tvRaw === 'object' && typeof tvRaw.n === 'string'
      ? tvRaw.n.trim().slice(0, 80)
      : ''
  const cs = normalizeShareCompression(data.cs)
  return {
    v: data.v,
    t: title,
    at,
    ...(expiresAt === undefined ? {} : { expiresAt }),
    m: messages,
    ...(roles.length ? { ro: roles } : {}),
    ...(tvName === '' ? {} : { tv: { n: tvName } }),
    ...(cs === undefined ? {} : { cs }),
  }
}

export const decodeSharePayload = (encoded: string): SharedPayload | null => {
  const flag = encoded.slice(0, 1)
  const body = encoded.slice(1)
  if (flag !== COMPRESSED_FLAG && flag !== PLAIN_FLAG) {
    return null
  }
  const bytes = fromBase64Url(body)
  if (!bytes) {
    return null
  }
  let json: Uint8Array
  if (flag === COMPRESSED_FLAG) {
    try {
      json = inflateSync(bytes, { out: new Uint8Array(SHARE_MAX_JSON_BYTES) })
    } catch {
      return null
    }
    // 压缩流比预留缓冲区短，截掉尾部零字节
    const end = json.indexOf(0)
    json = end >= 0 ? json.subarray(0, end) : json
  } else {
    json = bytes
  }
  if (json.length > SHARE_MAX_JSON_BYTES) {
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(strFromU8(json))
  } catch {
    return null
  }
  return normalizeSharePayload(parsed)
}

const blockText = (block: ReplyBlock): string => {
  if (block.type === 'text') {
    return block.text
  }
  if (block.type === 'thinking') {
    return block.thinking
  }
  return ''
}

const joinBlocks = (blocks: readonly ReplyBlock[], type: ReplyBlock['type']): string =>
  blocks
    .filter((block) => block.type === type)
    .map(blockText)
    .join('')

/**
 * 把可见消息转成分享段。selected 为 null 时分享全部；否则只取这些用户消息
 * 开启的轮次（用户消息 + 其后的助手回复）。
 */
export const shareTurns = (
  messages: readonly Message[],
  selected: ReadonlySet<string> | null,
  /** 2.7.58 遥测「分享包含发送的图片」：为选中的用户提问提供已压缩好的图片（data URL） */
  imagesFor?: (message: Message) => SharedImage[]
): SharedTurn[] => {
  const turns: SharedTurn[] = []
  let currentRound: string | null = null
  for (const message of messages) {
    if (message.role === 'user') {
      currentRound = message.id
      if (selected !== null && !selected.has(message.id)) {
        continue
      }
      const images = imagesFor ? imagesFor(message) : []
      // 开关开启时，附件文件名（含非图片文档）随轮次一起带出——只有名字没有内容
      const names = imagesFor
        ? message.files
            .map((file) => file.name.trim().slice(0, SHARE_MAX_FILE_NAME_CHARS))
            .filter(Boolean)
            .slice(0, SHARE_MAX_FILES_PER_TURN)
        : []
      if (message.content !== '' || images.length > 0 || names.length > 0) {
        turns.push({
          r: 'u',
          x: message.content,
          ...(images.length > 0 ? { i: images } : {}),
          ...(names.length > 0 ? { f: names } : {}),
        })
      }
      continue
    }
    if (selected !== null && (currentRound === null || !selected.has(currentRound))) {
      continue
    }
    const text = joinBlocks(message.blocks, 'text')
    if (text === '') {
      continue
    }
    const thinking = joinBlocks(message.blocks, 'thinking')
    const tools: SharedTool[] = []
    for (const call of message.toolCalls ?? []) {
      if (call.status === 'running') {
        continue
      }
      const detail = summarizeToolInput(call).replace(/\s+/g, ' ').trim()
      const result = (call.content ?? '').replace(/\s+/g, ' ').trim()
      tools.push({
        n: call.label || call.name,
        s: call.status === 'done' ? 'ok' : call.status,
        ...(detail ? { d: detail.slice(0, SHARE_MAX_TOOL_DETAIL_CHARS) } : {}),
        ...(result ? { r: result.slice(0, SHARE_MAX_TOOL_RESULT_CHARS) } : {}),
      })
    }
    const capped = tools.slice(0, SHARE_MAX_TOOLS_PER_TURN)
    turns.push({
      r: 'a',
      x: text,
      ...(thinking === '' ? {} : { c: thinking }),
      ...(capped.length ? { k: capped } : {}),
    })
  }
  return turns
}

/**
 * 加密分享用：直接返回压缩后的字节，不再套 base64。
 * 加密在压缩之后做，密文体量最小。
 */
export const packSharePayload = (payload: SharedPayload): Uint8Array =>
  deflateSync(strToU8(JSON.stringify(payload)), { level: 9 })

/** 解密后还原载荷；字节不是合法压缩 JSON 时返回 null */
export const unpackSharePayload = (bytes: Uint8Array): SharedPayload | null => {
  if (bytes.length === 0 || bytes.length > SHARE_MAX_JSON_BYTES) {
    return null
  }
  try {
    return normalizeSharePayload(JSON.parse(strFromU8(inflateSync(bytes))))
  } catch {
    return null
  }
}

/**
 * 会话压缩摘要 → 分享字段（需求5）：只有开关打开且会话确实有摘要才产出 cs。
 * 摘要正文为空 / 全空白时同样不附带——宁可少分享，也不要带出一段没有内容的卡片。
 * 入参按结构化最小形状取，避免 payload 依赖 chat/types 的完整 SessionCompression。
 */
export const pickShareCompression = (
  compression:
    | { summary: string; upToMessageId: string; rounds: number }
    | null
    | undefined,
  includeSummary: boolean
): SharedCompression | undefined => {
  if (!includeSummary || !compression) {
    return undefined
  }
  return normalizeShareCompression({
    s: compression.summary,
    u: compression.upToMessageId,
    r: compression.rounds,
  })
}

export const buildSharePayload = (
  title: string,
  turns: readonly SharedTurn[],
  now = Date.now(),
  expiresAt?: number,
  roles?: readonly string[],
  tavernName?: string,
  compression?: SharedCompression | null,
  /** 2.7.47 设置 → 遥测「允许展示思维链」：false 时剔除每轮的 c 字段（旧链接读取不受影响） */
  includeThinking = true
): SharedPayload => ({
  v: SHARE_PAYLOAD_VERSION,
  t: title.trim().slice(0, SHARE_MAX_TITLE_CHARS),
  at: now,
  ...(expiresAt === undefined || expiresAt <= 0 ? {} : { expiresAt }),
  m: includeThinking
    ? [...turns]
    : turns.map((turn) => {
        if (turn.r !== 'a' || turn.c === undefined) {
          return turn
        }
        const stripped: SharedTurn = { r: turn.r, x: turn.x }
        if (turn.k && turn.k.length > 0) {
          stripped.k = turn.k
        }
        // 图片属于用户提问（r='u'），此处只处理助手回合；保险起见透传
        if (turn.i && turn.i.length > 0) {
          stripped.i = turn.i
        }
        return stripped
      }),
  ...(roles && roles.length
    ? {
        ro: roles
          .map((name) => name.trim().slice(0, 40))
          .filter(Boolean)
          .slice(0, SHARE_MAX_ROLES),
      }
    : {}),
  ...(tavernName && tavernName.trim() !== '' ? { tv: { n: tavernName.trim().slice(0, 80) } } : {}),
  ...(compression ? { cs: compression } : {}),
})

/** 分享页标题回退：没有标题时用第一段提问的前 40 字 */
export const sharedTitle = (payload: SharedPayload, fallback: string): string => {
  if (payload.t !== '') {
    return payload.t
  }
  const first = payload.m.find((turn) => turn.r === 'u')
  if (!first) {
    return fallback
  }
  const text = first.x.replace(/\s+/g, ' ').trim()
  return text === '' ? fallback : text.slice(0, 40)
}
