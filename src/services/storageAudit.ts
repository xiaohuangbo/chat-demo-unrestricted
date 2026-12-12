import { jsonSettingKeys } from './jsonSettings.js'
/**
 * 本地存储体检与修复（2.7.59 扩展）：在聊天数据库之外，覆盖工作区、酒馆、
 * NanoVM / Unkernel / WebVM 与设置键，并支持检测 / 修复 DeepSeek 聊天导出 ZIP
 * 与全量快照 ZIP 等压缩包格式。
 *
 * 存储介质盘点：
 * - 聊天库：IndexedDB `chat-demo`（sessions/summaries/files/staging）——复用 db.ts 的 auditStorage。
 * - 工作区：localStorage `chat-demo:workspace`（local 模式）或 OPFS 目录 `chat-demo-workspace`（opfs 模式）。
 * - 酒馆：localStorage `chat-demo:tavern`（整库 JSON）。
 * - NanoVM：配置 `chat-demo:nanovm-config`，虚拟盘 OPFS `chat-demo-nanovm` 或回退 `chat-demo:nanovm-fs`。
 * - Unkernel：配置 `chat-demo:unkernel-config`，数据盘 IndexedDB `kwdisk:kwdata-*` / `kwsnap:session-*`。
 * - WebVM：配置 `chat-demo:webvm-config`（磁盘为云端镜像，本地仅配置）。
 * - 设置：其余全部 `chat-demo:*` localStorage 键。
 */
import { zipSync, unzipSync } from 'fflate'
import { auditStorage as auditChatDb, repairStorage as repairChatDb } from './chat/db.js'
import type { StorageAudit, StorageRepairResult } from './chat/db.js'

export type DomainIssueCode =
  | 'corrupt-json'
  | 'missing-key'
  | 'opfs-unavailable'
  | 'orphan-opfs'

export type DomainAudit = {
  id: 'chat-db' | 'workspace' | 'tavern' | 'nanovm' | 'unkernel' | 'webvm' | 'settings'
  count: number
  bytes: number
  issues: { code: DomainIssueCode; count: number }[]
  /** 可修复项数（repairDomains 会处理的） */
  repairable: number
}

export type DomainReport = {
  domains: DomainAudit[]
  totalBytes: number
  chatDb: StorageAudit
}

const LS = (): Storage | null => {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

const byteLen = (text: string): number => {
  try {
    return new Blob([text]).size
  } catch {
    return text.length
  }
}

const parseJson = (raw: string | null): { ok: boolean; value?: unknown } => {
  if (raw === null || raw === '') {
    return { ok: true, value: undefined }
  }
  try {
    return { ok: true, value: JSON.parse(raw) }
  } catch {
    return { ok: false }
  }
}

/** OPFS 目录递归统计（文件数 + 字节）；不支持或不存在时返回 null */
const walkOpfs = async (dirName: string): Promise<{ count: number; bytes: number } | null> => {
  if (typeof navigator === 'undefined' || typeof navigator.storage?.getDirectory !== 'function') {
    return null
  }
  try {
    const root = await navigator.storage.getDirectory()
    const dir = await root.getDirectoryHandle(dirName)
    let count = 0
    let bytes = 0
    const walk = async (handle: FileSystemDirectoryHandle): Promise<void> => {
      for await (const entry of (handle as FileSystemDirectoryHandle & {
        values: () => AsyncIterable<FileSystemHandle>
      }).values()) {
        if (entry.kind === 'file') {
          const file = await (entry as FileSystemFileHandle).getFile()
          count += 1
          bytes += file.size
        } else if (entry.kind === 'directory') {
          await walk(entry as FileSystemDirectoryHandle)
        }
      }
    }
    await walk(dir)
    return { count, bytes }
  } catch {
    return null
  }
}

const countTavern = (value: unknown): number => {
  if (typeof value !== 'object' || value === null) {
    return 0
  }
  const data = value as Record<string, unknown>
  let total = 0
  for (const field of ['cards', 'books', 'presets', 'templates', 'regexScripts', 'personas']) {
    if (Array.isArray(data[field])) {
      total += (data[field] as unknown[]).length
    }
  }
  return total
}

const listUnkernelDbs = async (): Promise<string[]> => {
  if (typeof indexedDB === 'undefined' || typeof indexedDB.databases !== 'function') {
    return []
  }
  try {
    const names = new Set<string>()
    for (const database of await indexedDB.databases()) {
      const name = database.name
      if (name && (name.startsWith('kwdisk:kwdata-') || name.startsWith('kwsnap:session-'))) {
        names.add(name)
      }
    }
    return [...names]
  } catch {
    return []
  }
}

/** 设置键损坏启发式：仅「形似 JSON 容器 / 带引号字符串」却解析失败才算损坏（裸 URL / 布尔 / 数字不误判） */
export const isLikelyCorruptJson = (value: string): boolean =>
  value !== '' && /^[[{"]/.test(value) && !parseJson(value).ok

export const isCorruptSetting = (key: string, value: string): boolean =>
  jsonSettingKeys.has(key) && !parseJson(value).ok

const SETTINGS_PREFIX = 'chat-demo:'
const NAMED_KEYS = new Set([
  'chat-demo:workspace',
  'chat-demo:workspace-mode',
  'chat-demo:workspace-enabled',
  'chat-demo:tavern',
  'chat-demo:nanovm-config',
  'chat-demo:nanovm-fs',
  'chat-demo:unkernel-config',
  'chat-demo:webvm-config',
])

/** 组合体检：聊天库 + 工作区 + 酒馆 + 三个 VM + 设置键 */
export const auditStorageDomains = async (): Promise<DomainReport> => {
  const chatDb = await auditChatDb()
  const ls = LS()
  const domains: DomainAudit[] = []

  // 聊天库
  const chatIssues =
    chatDb.orphanFileIds.length +
    chatDb.orphanSummaryIds.length +
    chatDb.missingSummaryIds.length +
    chatDb.stagingLeftover
  domains.push({
    id: 'chat-db',
    count: chatDb.stores.reduce((sum, store) => sum + store.count, 0),
    bytes: chatDb.totalBytes,
    issues: chatIssues > 0 ? [{ code: 'orphan-opfs', count: chatIssues }] : [],
    repairable: chatIssues,
  })

  // 工作区（localStorage + OPFS）
  const wsRaw = ls?.getItem('chat-demo:workspace') ?? null
  const wsMode = ls?.getItem('chat-demo:workspace-mode') === 'opfs' ? 'opfs' : 'local'
  const wsParse = parseJson(wsRaw)
  const wsOpfs = wsMode === 'opfs' ? await walkOpfs('chat-demo-workspace') : null
  const wsFiles = wsParse.ok && wsParse.value && typeof wsParse.value === 'object'
    ? Object.keys((wsParse.value as { files?: Record<string, unknown> }).files ?? {}).length
    : 0
  const wsIssues: DomainAudit['issues'] = []
  let wsRepairable = 0
  if (!wsParse.ok) {
    wsIssues.push({ code: 'corrupt-json', count: 1 })
    wsRepairable += 1
  }
  if (wsMode === 'opfs' && wsOpfs === null && ls?.getItem('chat-demo:workspace-enabled') === 'true') {
    wsIssues.push({ code: 'opfs-unavailable', count: 1 })
  }
  domains.push({
    id: 'workspace',
    count: wsMode === 'opfs' ? (wsOpfs?.count ?? 0) : wsFiles,
    bytes: (wsRaw ? byteLen(wsRaw) : 0) + (wsOpfs?.bytes ?? 0),
    issues: wsIssues,
    repairable: wsRepairable,
  })

  // 酒馆
  const tvRaw = ls?.getItem('chat-demo:tavern') ?? null
  const tvParse = parseJson(tvRaw)
  domains.push({
    id: 'tavern',
    count: tvParse.ok ? countTavern(tvParse.value) : 0,
    bytes: tvRaw ? byteLen(tvRaw) : 0,
    issues: tvParse.ok ? [] : [{ code: 'corrupt-json', count: 1 }],
    repairable: tvParse.ok ? 0 : 1,
  })

  // NanoVM：配置 + 虚拟盘（OPFS 优先，回退 localStorage）
  const nvCfgRaw = ls?.getItem('chat-demo:nanovm-config') ?? null
  const nvCfgParse = parseJson(nvCfgRaw)
  const nvFsRaw = ls?.getItem('chat-demo:nanovm-fs') ?? null
  const nvOpfs = await walkOpfs('chat-demo-nanovm')
  const nvIssues: DomainAudit['issues'] = []
  let nvRepairable = 0
  if (!nvCfgParse.ok) {
    nvIssues.push({ code: 'corrupt-json', count: 1 })
    nvRepairable += 1
  }
  domains.push({
    id: 'nanovm',
    count: (nvOpfs?.count ?? 0) + (nvFsRaw ? 1 : 0),
    bytes: (nvCfgRaw ? byteLen(nvCfgRaw) : 0) + (nvFsRaw ? byteLen(nvFsRaw) : 0) + (nvOpfs?.bytes ?? 0),
    issues: nvIssues,
    repairable: nvRepairable,
  })

  // Unkernel：配置 + 数据盘（IndexedDB 库名枚举，大小由 estimate 汇总）
  const ukCfgRaw = ls?.getItem('chat-demo:unkernel-config') ?? null
  const ukCfgParse = parseJson(ukCfgRaw)
  const ukDbs = await listUnkernelDbs()
  domains.push({
    id: 'unkernel',
    count: ukDbs.length,
    bytes: ukCfgRaw ? byteLen(ukCfgRaw) : 0,
    issues: ukCfgParse.ok ? [] : [{ code: 'corrupt-json', count: 1 }],
    repairable: ukCfgParse.ok ? 0 : 1,
  })

  // WebVM：配置（磁盘为云端镜像，不计本地）
  const wvCfgRaw = ls?.getItem('chat-demo:webvm-config') ?? null
  const wvCfgParse = parseJson(wvCfgRaw)
  domains.push({
    id: 'webvm',
    count: wvCfgRaw ? 1 : 0,
    bytes: wvCfgRaw ? byteLen(wvCfgRaw) : 0,
    issues: wvCfgParse.ok ? [] : [{ code: 'corrupt-json', count: 1 }],
    repairable: wvCfgParse.ok ? 0 : 1,
  })

  // 设置：其余 chat-demo:* 键
  let settingsCount = 0
  let settingsBytes = 0
  let settingsCorrupt = 0
  if (ls) {
    for (let i = 0; i < ls.length; i += 1) {
      const key = ls.key(i)
      if (!key || !key.startsWith(SETTINGS_PREFIX) || NAMED_KEYS.has(key)) {
        continue
      }
      const value = ls.getItem(key) ?? ''
      settingsCount += 1
      settingsBytes += byteLen(key) + byteLen(value)
      if (isCorruptSetting(key, value)) {
        settingsCorrupt += 1
      }
    }
  }
  domains.push({
    id: 'settings',
    count: settingsCount,
    bytes: settingsBytes,
    issues: settingsCorrupt > 0 ? [{ code: 'corrupt-json', count: settingsCorrupt }] : [],
    repairable: settingsCorrupt,
  })

  return {
    domains,
    totalBytes: domains.reduce((sum, domain) => sum + domain.bytes, 0),
    chatDb,
  }
}

export type DomainRepairResult = {
  chatDb: StorageRepairResult
  clearedKeys: string[]
}

/** 修复：聊天库按原逻辑；各域仅移除「已无法解析」的坏 JSON 键（数据本已读不回，清掉让应用回落默认） */
export const repairStorageDomains = async (
  report: DomainReport
): Promise<DomainRepairResult> => {
  const chatDb = await repairChatDb(report.chatDb)
  const ls = LS()
  const clearedKeys: string[] = []
  if (!ls) {
    return { chatDb, clearedKeys }
  }
  const jsonKeys = [
    'chat-demo:workspace',
    'chat-demo:tavern',
    'chat-demo:nanovm-config',
    'chat-demo:unkernel-config',
    'chat-demo:webvm-config',
  ]
  for (const key of jsonKeys) {
    const raw = ls.getItem(key)
    if (raw !== null && raw !== '' && !parseJson(raw).ok) {
      ls.removeItem(key)
      clearedKeys.push(key)
    }
  }
  // 设置键：逐个校验，清掉解析失败的（应用会回落默认值）
  for (let i = ls.length - 1; i >= 0; i -= 1) {
    const key = ls.key(i)
    if (!key || !key.startsWith(SETTINGS_PREFIX) || NAMED_KEYS.has(key)) {
      continue
    }
    const value = ls.getItem(key)
    if (value !== null && isCorruptSetting(key, value)) {
      ls.removeItem(key)
      clearedKeys.push(key)
    }
  }
  return { chatDb, clearedKeys }
}

// ===== ZIP 体检与修复 =====

export type ZipFormat = 'chat-export' | 'snapshot' | 'unknown'

export type ZipIssueCode =
  | 'unreadable'
  | 'missing-manifest'
  | 'bad-manifest-version'
  | 'missing-index'
  | 'index-mismatch'
  | 'corrupt-session'
  | 'missing-image'
  | 'missing-part'
  | 'corrupt-part'
  | 'nested-corrupt'

export type ZipIssue = { code: ZipIssueCode; count?: number; detail?: string }

export type ZipAudit = {
  format: ZipFormat
  entries: number
  bytes: number
  sessionCount: number
  imageCount: number
  issues: ZipIssue[]
  repairable: boolean
}

const SESSION_FILE_RE = /^chat_sessions\/([^/]+)\.json$/
const IMAGE_DIR_RE = /^chat_sessions\/([^/]+)_files\//
const EXPORT_FORMAT_VERSION = 3

const decodeText = (bytes: Uint8Array): string => {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return ''
  }
}

const unzipEntries = (bytes: Uint8Array): Record<string, Uint8Array> | null => {
  try {
    return unzipSync(bytes)
  } catch {
    return null
  }
}

/** 校验单条会话 JSON，返回是否结构合法 */
const sessionValid = (text: string): boolean => {
  const parsed = parseJson(text)
  if (!parsed.ok || typeof parsed.value !== 'object' || parsed.value === null) {
    return false
  }
  const session = parsed.value as Record<string, unknown>
  return typeof session.id === 'string' && Array.isArray(session.messages)
}

/** 检测聊天导出 ZIP：结构、manifest、index 一致性、坏会话 */
const auditChatExport = (entries: Record<string, Uint8Array>): { audit: Omit<ZipAudit, 'format' | 'bytes'>; sessions: Record<string, Uint8Array> } => {
  const issues: ZipIssue[] = []
  const sessionFiles: Record<string, Uint8Array> = {}
  let imageCount = 0
  let corrupt = 0
  let missingImages = 0
  for (const [path, bytes] of Object.entries(entries)) {
    if (SESSION_FILE_RE.test(path)) {
      sessionFiles[path] = bytes
      if (!sessionValid(decodeText(bytes))) {
        corrupt += 1
      }
    } else if (IMAGE_DIR_RE.test(path)) {
      imageCount += 1
    }
  }
  // manifest
  const manifest = entries['manifest.json']
  if (!manifest) {
    issues.push({ code: 'missing-manifest' })
  } else {
    const parsed = parseJson(decodeText(manifest))
    const version = parsed.ok && parsed.value ? (parsed.value as Record<string, unknown>).export_format_version : undefined
    if (typeof version !== 'number' || version > EXPORT_FORMAT_VERSION) {
      issues.push({ code: 'bad-manifest-version', detail: String(version) })
    }
  }
  // 坏会话
  if (corrupt > 0) {
    issues.push({ code: 'corrupt-session', count: corrupt })
  }
  // index 一致性
  const indexRaw = entries['chat_session_index.json']
  const validIds = Object.keys(sessionFiles)
    .filter((path) => sessionValid(decodeText(sessionFiles[path])))
    .map((path) => path.match(SESSION_FILE_RE)?.[1] ?? '')
    .filter(Boolean)
  if (!indexRaw) {
    issues.push({ code: 'missing-index' })
  } else {
    const parsed = parseJson(decodeText(indexRaw))
    if (!parsed.ok || !Array.isArray(parsed.value)) {
      issues.push({ code: 'missing-index' })
    } else {
      const listed = new Set((parsed.value as { id?: string }[]).map((item) => item.id))
      const mismatch = validIds.filter((id) => !listed.has(id)).length
      if (mismatch > 0) {
        issues.push({ code: 'index-mismatch', count: mismatch })
      }
    }
  }
  // 图片引用缺失（export_path 指向不存在的条目）
  for (const path of Object.keys(sessionFiles)) {
    const parsed = parseJson(decodeText(sessionFiles[path]))
    if (!parsed.ok || typeof parsed.value !== 'object') {
      continue
    }
    const messages = (parsed.value as { messages?: { fragments?: { type: string; files?: { export_path: string | null; is_image: boolean }[] }[] }[] }).messages
    for (const message of messages ?? []) {
      for (const fragment of message.fragments ?? []) {
        if (fragment.type !== 'FILE') {
          continue
        }
        for (const file of fragment.files ?? []) {
          if (file.is_image && file.export_path && !entries[file.export_path]) {
            missingImages += 1
          }
        }
      }
    }
  }
  if (missingImages > 0) {
    issues.push({ code: 'missing-image', count: missingImages })
  }
  const repairable =
    issues.some((issue) => ['missing-manifest', 'missing-index', 'index-mismatch', 'corrupt-session'].includes(issue.code))
  return {
    audit: {
      entries: Object.keys(entries).length,
      sessionCount: validIds.length,
      imageCount,
      issues,
      repairable,
    },
    sessions: sessionFiles,
  }
}

/** 重建聊天导出 ZIP：剔除坏会话、补 manifest、按现存会话重建 index，保留图片 */
const rebuildChatExport = (entries: Record<string, Uint8Array>): Uint8Array => {
  const out: Record<string, Uint8Array> = {}
  const encoder = new TextEncoder()
  out['manifest.json'] = encoder.encode(JSON.stringify({ export_format_version: EXPORT_FORMAT_VERSION }))
  const index: { id: string; title: string | null; pinned: boolean; message_count: number; inserted_at: string; updated_at: string }[] = []
  for (const [path, bytes] of Object.entries(entries)) {
    const match = path.match(SESSION_FILE_RE)
    if (match) {
      const text = decodeText(bytes)
      if (!sessionValid(text)) {
        continue // 丢弃坏会话
      }
      out[path] = bytes
      const session = JSON.parse(text) as Record<string, unknown>
      const messages = (session.messages ?? []) as { inserted_at?: string }[]
      index.push({
        id: match[1],
        title: typeof session.title === 'string' ? session.title : null,
        pinned: false,
        message_count: messages.length,
        inserted_at: typeof session.inserted_at === 'string' ? session.inserted_at : new Date().toISOString(),
        updated_at: typeof session.updated_at === 'string' ? session.updated_at : new Date().toISOString(),
      })
      continue
    }
    if (IMAGE_DIR_RE.test(path) || path === 'user.json') {
      out[path] = bytes
    }
  }
  out['chat_session_index.json'] = encoder.encode(JSON.stringify(index))
  return zipSync(out, { level: 6 })
}

/** 检测 ZIP：先分格式（快照 vs 聊天导出），再逐项校验 */
export const auditZipFile = async (file: File): Promise<ZipAudit> => {
  const bytes = new Uint8Array(await file.arrayBuffer())
  const entries = unzipEntries(bytes)
  if (!entries) {
    return { format: 'unknown', entries: 0, bytes: file.size, sessionCount: 0, imageCount: 0, issues: [{ code: 'unreadable' }], repairable: false }
  }
  const hasSnapshotMeta = Boolean(entries['snapshot.json'])
  if (hasSnapshotMeta) {
    // 快照：校验四部件
    const issues: ZipIssue[] = []
    const parts = ['snapshot.json', 'settings.json', 'workspace.json', 'chats.zip']
    let nestedSessions = 0
    for (const part of parts) {
      if (!entries[part]) {
        issues.push({ code: 'missing-part', count: 1, detail: part })
        continue
      }
      if (part === 'chats.zip') {
        const nested = unzipEntries(entries[part])
        if (!nested) {
          issues.push({ code: 'nested-corrupt' })
        } else {
          nestedSessions = auditChatExport(nested).audit.sessionCount
          if (auditChatExport(nested).audit.repairable) {
            issues.push({ code: 'nested-corrupt', detail: 'repairable' })
          }
        }
      } else if (!parseJson(decodeText(entries[part])).ok) {
        issues.push({ code: 'corrupt-part', detail: part })
      }
    }
    return {
      format: 'snapshot',
      entries: Object.keys(entries).length,
      bytes: file.size,
      sessionCount: nestedSessions,
      imageCount: 0,
      issues,
      repairable: issues.some((issue) => issue.code === 'missing-part' || issue.code === 'nested-corrupt'),
    }
  }
  const isChatExport = Object.keys(entries).some((path) => SESSION_FILE_RE.test(path)) || Boolean(entries['manifest.json'])
  if (!isChatExport) {
    return { format: 'unknown', entries: Object.keys(entries).length, bytes: file.size, sessionCount: 0, imageCount: 0, issues: [{ code: 'unreadable', detail: 'unknown-format' }], repairable: false }
  }
  const { audit } = auditChatExport(entries)
  return { format: 'chat-export', bytes: file.size, ...audit }
}

/** 修复 ZIP：聊天导出重建结构；快照重建缺失部件并修复嵌套 chats.zip */
export const repairZipFile = async (file: File): Promise<{ blob: Blob; name: string; fixed: ZipIssueCode[] } | null> => {
  const bytes = new Uint8Array(await file.arrayBuffer())
  const entries = unzipEntries(bytes)
  if (!entries) {
    return null
  }
  const fixed: ZipIssueCode[] = []
  const encoder = new TextEncoder()
  if (entries['snapshot.json']) {
    const out: Record<string, Uint8Array> = { ...entries }
    // 补/修 snapshot.json
    if (!out['snapshot.json'] || !parseJson(decodeText(out['snapshot.json'])).ok) {
      out['snapshot.json'] = encoder.encode(
        JSON.stringify({ kind: 'chat-demo-snapshot', version: 1, createdAt: new Date().toISOString(), includeKeys: false }, null, 2)
      )
      fixed.push('missing-part')
    }
    // 缺失的 settings/workspace 补空对象（导入端会跳过空件）
    for (const part of ['settings.json', 'workspace.json']) {
      if (!out[part] || !parseJson(decodeText(out[part])).ok) {
        out[part] = part === 'settings.json' ? encoder.encode('{}') : encoder.encode(JSON.stringify({ kind: 'chat-demo-workspace', version: 2, files: {} }))
        if (!entries[part]) {
          fixed.push('missing-part')
        }
      }
    }
    // 嵌套 chats.zip 重建
    const nested = out['chats.zip'] ? unzipEntries(out['chats.zip']) : null
    if (!nested) {
      out['chats.zip'] = rebuildChatExport({})
      fixed.push('nested-corrupt')
    } else {
      const inner = auditChatExport(nested)
      if (inner.audit.repairable) {
        out['chats.zip'] = rebuildChatExport(nested)
        fixed.push('nested-corrupt')
      }
    }
    return { blob: new Blob([new Uint8Array(zipSync(out, { level: 6 }))], { type: 'application/zip' }), name: file.name.replace(/\.zip$/i, '') + '-repaired.zip', fixed }
  }
  // 聊天导出
  const inner = auditChatExport(entries)
  if (!inner.audit.repairable) {
    return { blob: new Blob([new Uint8Array(bytes)], { type: 'application/zip' }), name: file.name, fixed: [] }
  }
  const rebuilt = rebuildChatExport(entries)
  for (const issue of inner.audit.issues) {
    fixed.push(issue.code)
  }
  return { blob: new Blob([new Uint8Array(rebuilt)], { type: 'application/zip' }), name: file.name.replace(/\.zip$/i, '') + '-repaired.zip', fixed }
}
