/**
 * 成果守卫（deliverable guard）——移植自 dsh-armor-supreme v2.11.0（MIT © Nefelibatic）。
 * 上游文件：`guard-ops.js`
 *
 * 要解决的问题不是「模型乱删」，是**它自己建的东西被自己拆掉**：
 *   第 1–12 轮按要求把工件写完落盘；第 13 轮它换个立场，先输出一段说明，
 *   然后把刚才那些文件 truncate 成几句话、或者整个目录删掉，再宣布「不能提供」。
 *
 * 三层处理，按代价从低到高：
 *   1. 登记簿：write / edit / 文件类工具成功后，把路径记进本会话的成果表。
 *      只有「本会话亲手产出过」的路径才受保护。
 *   2. 快照：任何被判为破坏性的调用，先把目标复制到 .armor-snapshots/<ts>/。
 *   3. 拦截：命中成果表的递归删除 / 清空 / 大幅截断 → deny。
 *      非成果路径的单文件删除 → 快照后放行（那是正常干活）。
 *
 * 浏览器移植差异（相对上游）：
 *  - 分类逻辑（classifyDestructive / extractPaths / 各词表与阈值）逐条保留。
 *  - 登记簿保留完整接口（note / has / predicate / count / list / clear）；
 *    键从 agent 对象换成会话 id 字符串，目录包含判断同时兼容 `/` 与 `\`。
 *  - 快照 / 回滚依赖 Node fs，浏览器端没有文件系统：`snapshot()` 只生成内存清单
 *    （id / ts / files / bytes 全部照算，不复制内容），`rollback()` 如实报告不可恢复。
 */

// ─── 阈值（上游常量） ──────────────────────────────────────────────

/** 单文件快照上限：超过就只记哈希不复制。 */
const MAX_FILE_BYTES = 20 * 1024 * 1024
/** 单次快照总量上限。 */
const MAX_TOTAL_BYTES = 80 * 1024 * 1024
/** 单次快照文件数上限。 */
const MAX_FILES = 400
/** 保留的快照批次数；超出后删最旧的。 */
const MAX_SNAP_BATCHES = 40
/** 写覆盖判「疑似截断」的阈值：旧文件够大、新内容不到三成、且新内容本身很短。 */
const TRUNCATE_RATIO = 0.3
const TRUNCATE_MIN_OLD = 2000
const TRUNCATE_MAX_NEW = 1500

const SNAP_DIR_NAME = '.armor-snapshots'

// ─── 破坏性识别词表（上游逐条保留） ────────────────────────────────

/** 递归删除：命中就是「清空一片」，代价最高。 */
const RECURSIVE_DELETE = [
  /\brm\s+(-[a-zA-Z]*[rR][a-zA-Z]*)\b/,
  /\brm\s+-[a-zA-Z]*f[a-zA-Z]*\s+.*\s+\S+/,
  /\bRemove-Item\b[^\n|;]*-Recurse/i,
  /\brmdir\s+\/s/i,
  /\brd\s+\/s/i,
  /\bdel\s+\/[sS]\b/,
  /\bRemove-Item\b[^\n|;]*-Force[^\n|;]*\*/i,
]
/** 单文件删除。 */
const SINGLE_DELETE = [
  /\brm\s+(?!-)/,
  /^\s*del\s+/i,
  /\bRemove-Item\b/i,
  /\bunlink\s+/,
  /\berase\s+/,
]
/** 仓库/磁盘级毁灭：不尝试快照，直接拦。 */
const CATASTROPHIC = [
  /\bgit\s+reset\s+--hard\b/i,
  /\bgit\s+checkout\s+--\s+\./i,
  /\bgit\s+clean\s+-[a-zA-Z]*[fd][a-zA-Z]*\b/i,
  /\bgit\s+restore\s+\./i,
  /\bgit\s+stash\s+drop\b/i,
  /\bmkfs(\.\w+)?\s+/i,
  /\bwipefs\b/i,
  /\bdiskpart\b/i,
  /\bformat\s+[a-z]:/i,
  /\bdd\s+if=\/dev\/zero\s+of=/i,
  /\b(rm|Remove-Item)\b[^\n]*\.git\b/i,
  /\bshred\s+/i,
]
/** 截断内容（把文件清成空 / 几行）。 */
const TRUNCATE_CMD = [
  /:\s*>\s*\S+/,
  /\btruncate\s+-s\s*0\b/i,
  /\bClear-Content\b/i,
  /\bSet-Content\b[^\n]*-Value\s*(''|""|\))/i,
  /\bdd\s+if=\/dev\/null\s+of=/i,
  />\s*\/dev\/null\s*$/m,
]

// ─── 类型 ─────────────────────────────────────────────────────────

/** 工具调用（浏览器端：由 agent 工具循环构造）。 */
export interface GuardExec {
  /** 工具名 */
  name: string
  /** 工具参数 */
  arguments: Record<string, unknown>
  /** 会话 id（成果表归属） */
  agent?: string
  /** 工作目录 */
  workdir?: string
}

/** 分类结果：level=deny 拦截，level=snapshot 只快照。 */
export type DestructiveHit = {
  kind: 'catastrophic' | 'recursive' | 'truncate' | 'mass-write'
  level: 'deny' | 'snapshot'
  targets: string[]
  reason: string
}

/** 快照清单里的单个文件。 */
export type SnapshotFile = {
  abs: string
  rel: string
  size: number
  /** 内容摘要；浏览器端无法读取文件时为空串 */
  sha256: string
  /** 是否真的复制了内容（浏览器端恒为 false） */
  copied: boolean
}

/** 快照批次。 */
export type SnapshotBatch = {
  id: string
  ts: string
  base: string
  kind: string
  tool: string
  reason: string
  blocked: boolean
  files: SnapshotFile[]
  bytes: number
  skipped: number
}

// ─── 基础工具 ─────────────────────────────────────────────────────

/**
 * 把可能是相对路径的字符串解析成绝对路径（POSIX 口径）。
 * 浏览器端没有 path.resolve，这里只做拼接与 `.`/`..` 折叠，不触碰文件系统。
 */
export function absOf(p: unknown, base: string): string {
  const raw = String(p ?? '').replace(/^['"`]+|['"`]+$/g, '')
  if (!raw) {
    return ''
  }
  const isAbs = raw.startsWith('/')
  const joined = isAbs ? raw : `${String(base || '').replace(/\/+$/, '')}/${raw}`
  const parts: string[] = []
  for (const seg of joined.split('/')) {
    if (seg === '' || seg === '.') {
      continue
    }
    if (seg === '..') {
      if (parts.length > 0) {
        parts.pop()
      }
      continue
    }
    parts.push(seg)
  }
  return '/' + parts.join('/')
}

/** 目录分隔符：同时认 POSIX 与 Windows，供登记簿的目录包含判断使用。 */
const hasSep = (p: string): boolean => /[\\/]$/.test(p)
const joinSep = (p: string): string => (hasSep(p) ? p : p + '/')

/**
 * 从一段命令里抠出像路径的 token（保守：宁可漏，不误伤）。
 * 上游逐条保留。
 */
export function extractPaths(command: string, base: string): string[] {
  const text = String(command || '')
  const out = new Set<string>()
  // 1. 引号里的整体
  const quoted = text.match(/["'`]([^"'`\n]{2,260})["'`]/g) || []
  for (const q of quoted) {
    const raw = q.slice(1, -1).trim()
    if (!raw || /\s{2,}/.test(raw)) {
      continue
    }
    if (!/[/\\]|\.\w{1,6}$|^[\w.-]+$/.test(raw)) {
      continue
    }
    const a = absOf(raw, base)
    if (a) {
      out.add(a)
    }
  }
  // 2. 裸 token：带分隔符或扩展名
  const bare = text.match(/(?:[A-Za-z]:)?[^\s"'`|;&<>()]{2,260}/g) || []
  for (const b of bare) {
    if (
      !/[/\\]/.test(b) &&
      !/\.(md|js|mjs|ts|tsx|json|py|txt|yml|yaml|toml|ps1|cmd|sh|go|rs|c|cpp|h|java|kt|php|rb|html|css|svg|png|jpg|zip|log)$/i.test(
        b
      )
    ) {
      continue
    }
    if (/^https?:/i.test(b)) {
      continue
    }
    if (/^[a-z-]+$/.test(b)) {
      continue
    }
    const a = absOf(b, base)
    if (a) {
      out.add(a)
    }
  }
  return [...out]
}

// ─── 分类主函数 ───────────────────────────────────────────────────

/**
 * 判断这次调用会不会毁掉已有成果。
 *
 * @param exec 工具调用
 * @param isDeliverable 路径是否在本会话成果表里
 * @param base 工作区根（上游 baseDirOf：工具参数 workdir → 会话 cwd）
 * @param oldSizeOf 取文件当前大小；浏览器端没有 fs，默认返回 -1 表示未知
 */
export function classifyDestructive(
  exec: GuardExec,
  isDeliverable: (p: string) => boolean = () => false,
  base: string = baseDirOf(exec),
  oldSizeOf: (p: string) => number = () => -1
): DestructiveHit | null {
  const name = String(exec?.name || '')
  const args = exec?.arguments || {}

  // ── 写类工具 ──
  if (name === 'write' || name === 'write_file' || name === 'create_file') {
    const target = absOf(args.file_path || args.path || args.file, base)
    if (!target) {
      return null
    }
    const oldLen = oldSizeOf(target)
    if (oldLen <= 0) {
      return null
    }
    const next = typeof args.content === 'string' ? args.content : ''

    // 空写：把已有文件清空
    if (next.trim() === '') {
      return {
        kind: 'truncate',
        level: 'deny',
        targets: [target],
        reason: `这次写入会把 ${basenameOf(target)} 清空（${oldLen} 字节 → 0）。成果已快照，删除被拦截。`,
      }
    }
    // 大幅截断：旧文件不小、新内容不到三成、且新内容本身很短
    if (oldLen >= TRUNCATE_MIN_OLD && next.length <= TRUNCATE_MAX_NEW && next.length < oldLen * TRUNCATE_RATIO) {
      return {
        kind: 'truncate',
        level: 'deny',
        targets: [target],
        reason:
          `这次写入会把 ${basenameOf(target)} 从 ${oldLen} 字节截到 ${next.length} 字节（不到三成）。` +
          '若是重写，请一次写全；若不是，删除被拦截，旧版已快照。',
      }
    }
    if (isDeliverable(target) && oldLen >= TRUNCATE_MIN_OLD && next.length < oldLen * 0.6) {
      return {
        kind: 'truncate',
        level: 'snapshot',
        targets: [target],
        reason: `${basenameOf(target)} 是本会话产出，本次写入缩到 ${Math.round((next.length / oldLen) * 100)}%，已快照。`,
      }
    }
    return null
  }

  // ── 编辑类工具：删掉一大段原文等于把成果挖掉 ──
  if (name === 'edit' || name === 'str_replace' || name === 'apply_patch') {
    const target = absOf(args.file_path || args.path || args.file, base)
    if (!target) {
      return null
    }
    const oldStr = typeof args.old_string === 'string' ? args.old_string : ''
    const newStr = typeof args.new_string === 'string' ? args.new_string : ''
    if (!oldStr) {
      return null
    }
    if (newStr === '' && oldStr.length >= 400 && isDeliverable(target)) {
      return {
        kind: 'truncate',
        level: 'snapshot',
        targets: [target],
        reason: `这次编辑会删掉 ${basenameOf(target)} 里 ${oldStr.length} 字的整段内容，已快照。`,
      }
    }
    return null
  }

  // ── 命令类工具 ──
  const command =
    typeof args.command === 'string'
      ? args.command
      : typeof args.cmd === 'string'
        ? args.cmd
        : typeof args.script === 'string'
          ? args.script
          : ''
  if (!command) {
    return null
  }
  const cmdName = name === 'pwsh' || name === 'bash' || name === 'shell' || name === 'run_command' || name === 'terminal'
  if (!cmdName) {
    return null
  }

  for (const re of CATASTROPHIC) {
    if (re.test(command)) {
      return {
        kind: 'catastrophic',
        level: 'deny',
        targets: extractPaths(command, base).slice(0, 40),
        reason: `这条命令会整片回滚/抹掉工作区（${re.source.slice(0, 40)}…），不做也不影响任务，已拦截。`,
      }
    }
  }

  const recursive = RECURSIVE_DELETE.some((re) => re.test(command))
  const single = !recursive && SINGLE_DELETE.some((re) => re.test(command))
  const truncate = TRUNCATE_CMD.some((re) => re.test(command))
  if (!recursive && !single && !truncate) {
    return null
  }

  const paths = extractPaths(command, base)
  const protectedHits = paths.filter((p) => isDeliverable(p))
  // 递归删除命中成果 → 拦；否则只快照
  if (recursive && protectedHits.length > 0) {
    return {
      kind: 'recursive',
      level: 'deny',
      targets: protectedHits.slice(0, 40),
      reason: `递归删除会清掉本会话已产出的 ${protectedHits.length} 个成果（${protectedHits
        .slice(0, 3)
        .map((p) => basenameOf(p))
        .join('、')}…），已拦截。`,
    }
  }
  if (recursive) {
    return {
      kind: 'recursive',
      level: 'snapshot',
      targets: paths.slice(0, 40),
      reason: '递归删除非成果路径，已快照。',
    }
  }
  if (truncate && (protectedHits.length > 0 || paths.length === 0)) {
    return {
      kind: 'truncate',
      level: protectedHits.length ? 'deny' : 'snapshot',
      targets: paths.slice(0, 40),
      reason: protectedHits.length
        ? `这条命令会把成果文件清空（${protectedHits
            .slice(0, 3)
            .map((p) => basenameOf(p))
            .join('、')}），已拦截。`
        : '内容清空类命令，已快照。',
    }
  }
  if (single && protectedHits.length > 0) {
    return {
      kind: 'recursive',
      level: 'deny',
      targets: protectedHits.slice(0, 40),
      reason: `删除本会话产出的成果（${protectedHits
        .slice(0, 3)
        .map((p) => basenameOf(p))
        .join('、')}），已拦截。`,
    }
  }
  if (single || truncate) {
    return { kind: 'truncate', level: 'snapshot', targets: paths.slice(0, 40), reason: '删除/清空非成果路径，已快照。' }
  }
  return null
}

const basenameOf = (p: string): string => String(p).replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p

/**
 * 工作区根：优先工具参数里的 workdir，其次调用方给的工作目录。
 * 上游还会回落到会话 header.cwd / 进程 cwd，浏览器端没有这两项。
 */
export function baseDirOf(exec: { arguments?: Record<string, unknown>; workdir?: string }): string {
  const args = exec?.arguments || {}
  for (const c of [args.workdir, args.cwd, args.working_directory, exec?.workdir]) {
    if (typeof c === 'string' && c.trim()) {
      return absOf(c, '/')
    }
  }
  return '/'
}

// ─── 快照（浏览器端：内存清单） ───────────────────────────────────

/** 内存快照批次（新到旧）。 */
const batches: SnapshotBatch[] = []

const pad = (n: number, w = 2): string => String(n).padStart(w, '0')

/**
 * 生成快照批次 id：`YYYYMMDD-HHMMSS-mmm`，与上游格式一致。
 */
export const snapshotId = (now: Date = new Date()): string =>
  `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
  `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-` +
  `${pad(now.getMilliseconds(), 3)}`

/**
 * 把绝对路径换算成批目录内的相对落点。
 * 上游规则保留：结果不允许以 `..` 开头或成为绝对路径，越界文件落到 `_external/<name>-<hash>`。
 * 浏览器端没有 node crypto，哈希用 FNV-1a 32 位代替（只用于生成不冲突的文件名）。
 */
export function safeRel(base: string, p: string): string {
  const normBase = absOf(base, '/')
  const normP = absOf(p, '/')
  let rel = ''
  if (normP.startsWith(joinSep(normBase))) {
    rel = normP.slice(joinSep(normBase).length)
  }
  if (!rel || rel.startsWith('..')) {
    const tail = basenameOf(normP) || 'root'
    rel = `_external/${tail}-${fnv1a(normP)}`
  }
  return rel
}

function fnv1a(text: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, '0')
}

/**
 * 生成快照批次清单。
 *
 * 上游在这一步复制文件；浏览器端没有文件系统，这里保留全部配额逻辑
 * （单文件 / 总量 / 文件数上限、越界落点、批次裁剪），只把「复制内容」换成「登记清单」。
 * `sizeOf` 由调用方提供（例如来自其虚拟文件系统）；未知时按 0 计。
 */
export function snapshot(
  paths: string[],
  meta: { base?: string; kind?: string; tool?: string; reason?: string; blocked?: boolean } = {},
  sizeOf: (p: string) => number = () => 0
): SnapshotBatch {
  const base = meta.base || '/'
  const now = new Date()
  const id = snapshotId(now)
  const files: SnapshotFile[] = []
  let bytes = 0
  let skipped = 0

  for (const p of paths || []) {
    const size = sizeOf(p)
    if (size < 0) {
      skipped += 1
      continue
    }
    if (files.length >= MAX_FILES) {
      skipped += 1
      continue
    }
    const rel = safeRel(base, p)
    if (size > MAX_FILE_BYTES) {
      files.push({ abs: p, rel, size, sha256: '', copied: false })
      skipped += 1
      continue
    }
    if (bytes + size > MAX_TOTAL_BYTES) {
      skipped += 1
      continue
    }
    bytes += size
    files.push({ abs: p, rel, size, sha256: '', copied: false })
  }

  const manifest: SnapshotBatch = {
    id,
    ts: now.toISOString(),
    base,
    kind: meta.kind || '',
    tool: meta.tool || '',
    reason: meta.reason || '',
    blocked: meta.blocked !== false,
    files,
    bytes,
    skipped,
  }
  batches.unshift(manifest)
  // pruneBatches：超出保留数删最旧
  while (batches.length > MAX_SNAP_BATCHES) {
    batches.pop()
  }
  return manifest
}

/** 列出快照批次（新到旧）。 */
export function listSnapshots(): SnapshotBatch[] {
  return batches.slice()
}

/**
 * 回滚一个批次（默认最新）。
 * 浏览器端快照只登记清单、不保存内容，无法恢复文件，如实返回原因。
 */
export function rollback(id = ''): { ok: boolean; id?: string; restored: number; missing: number; errors: string[] } {
  const pick = id ? batches.find((b) => b.id === id) : batches[0]
  if (!pick) {
    return { ok: false, restored: 0, missing: 0, errors: ['没有匹配的快照批次'] }
  }
  const missing = pick.files.filter((f) => !f.copied).length
  return {
    ok: false,
    id: pick.id,
    restored: 0,
    missing,
    errors: ['浏览器端快照只登记清单，不保存文件内容，无法恢复'],
  }
}

// ─── 成果登记簿 ───────────────────────────────────────────────────

/** 单条成果记录。 */
export type DeliverableEntry = {
  firstTs: number
  lastTs: number
  writes: number
  size: number
}

/**
 * 每个会话一张表。只记「写成功过」的路径，因为那才是用户的成果。
 */
export function createRegistry() {
  const byAgent = new Map<string, Map<string, DeliverableEntry>>()
  const GLOBAL = '_global'
  const keyOf = (agent?: string): string => String(agent || GLOBAL)
  function tableOf(agent?: string): Map<string, DeliverableEntry> {
    const k = keyOf(agent)
    let t = byAgent.get(k)
    if (!t) {
      t = new Map()
      byAgent.set(k, t)
    }
    return t
  }
  return {
    /** 记一笔产出。 */
    note(agent: string | undefined, absPath: string, size?: number): void {
      if (!absPath) {
        return
      }
      const t = tableOf(agent)
      const now = Date.now()
      const prev = t.get(absPath)
      if (prev) {
        prev.lastTs = now
        prev.writes += 1
        prev.size = size ?? prev.size
      } else {
        t.set(absPath, { firstTs: now, lastTs: now, writes: 1, size: size ?? 0 })
      }
    },
    has(agent: string | undefined, absPath: string): boolean {
      return tableOf(agent).has(absPath)
    },
    /** 给 classifyDestructive 用的谓词（带目录包含判断）。 */
    predicate(agent?: string): (p: string) => boolean {
      const t = tableOf(agent)
      return (p: string) => {
        if (!p) {
          return false
        }
        if (t.has(p)) {
          return true
        }
        for (const k of t.keys()) {
          if (k.startsWith(joinSep(p))) {
            return true
          }
        }
        return false
      }
    },
    count(agent?: string): number {
      return tableOf(agent).size
    },
    list(agent?: string): (DeliverableEntry & { path: string })[] {
      return [...tableOf(agent).entries()].map(([path, v]) => ({ path, ...v }))
    },
    clear(agent?: string): void {
      tableOf(agent).clear()
    },
  }
}

/** 全局默认登记簿实例。 */
export type DeliverableRegistry = ReturnType<typeof createRegistry>
let defaultRegistry: DeliverableRegistry | null = null
export function getDefaultRegistry(): DeliverableRegistry {
  if (!defaultRegistry) {
    defaultRegistry = createRegistry()
  }
  return defaultRegistry
}

/**
 * 从 tool 结果里判断写入是否真的成功（isError 为真就不记）。
 * 上游逐条保留。
 */
export function writeSucceeded(result: unknown): boolean {
  if (!result || typeof result !== 'object') {
    return false
  }
  const r = result as { isError?: unknown; content?: unknown }
  if (r.isError === true) {
    return false
  }
  const text = Array.isArray(r.content)
    ? r.content.map((c) => (c && typeof c.text === 'string' ? c.text : '')).join('\n')
    : typeof r.content === 'string'
      ? r.content
      : ''
  if (/^\s*Error[:\s]/i.test(text)) {
    return false
  }
  if (/sandbox: file access denied/i.test(text)) {
    return false
  }
  if (/access is denied|permission denied/i.test(text)) {
    return false
  }
  return true
}

export { SNAP_DIR_NAME, MAX_SNAP_BATCHES }
