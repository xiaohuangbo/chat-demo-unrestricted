/**
 * 世界书触发模拟引擎（酒馆模式 2.7.46，多轮时间线视图）。
 *
 * Adapted from rolecard-editor (MIT, Copyright (c) 2026 axxdllw)
 * https://github.com/axxdllw/rolecard-editor
 * —— 移植了 src/core/lorebook/activate.ts 的扫描规则（scanWorldInfo / EntryTrace /
 * ActivationReason / SkipReason / TimedEffects sticky-cooldown-delay / 包含组竞争 /
 * 概率掷骰 / 注入预算 / 多轮 TurnResult），按本项目 LoreEntry / LoreBook 数据模型重写实现。
 *
 * 与源引擎的语义对齐与裁剪：
 * - 关键词匹配复用 worldbook.ts 的 entryMatches（含 selective / wholeWord / CJK 边界 / 正则）；
 *   token 估算复用 estimateTokens。不重写匹配逻辑。
 * - 逐轮模拟：第 i 轮只看 messages[0..i]，扫描窗口 = 最近 scanDepth 条消息（含本轮），
 *   计时状态（sticky / cooldown / delay）跨轮传递（对应源 simulateTurns 的 timedState 链）。
 * - 裁剪掉本项目模型没有的字段：@@decorators、全局扫描域、trigger 过滤、group_override /
 *   组评分、delay_until_recursion、exclude_recursion、概率重掷豁免等。
 * - 掷骰时机统一为「本轮预算通道的候选处理顺序」（order 降序 → 原序），保证注入 rng 后
 *   随机数消耗顺序确定、测试可复现；constant 与 sticky 续命不掷骰（对齐源 !isSticky 豁免）。
 * - 组竞争按任务口径为确定性规则：groupWeight 降 → order 降 → 原序，胜者 reason 'group'；
 *   源引擎的按权重轮盘掷骰抽选在此不搬（无 rng 消耗，更可控）。
 * - delay 语义为「关键词命中后延迟 N 轮首次注入」：首次激活前生效，delay 期内完全无痕
 *   （不产生 skipped 记录，对齐任务要求）；到点后走候选通道，reason 'delay'。
 * - 预算按书独立吃 book.budgetTokens（budgetOverride 覆盖所有书），某条放不下即停，
 *   同书余下候选全部记 skipped 'budget'（对齐 assembleLore 的「超预算停止」语义）。
 *
 * 纯函数模块：无 DOM、无存储；random 通过 opts.rng 注入，缺省 Math.random。
 */

import { entryMatches, estimateTokens } from './worldbook.js'
import type { LoreBook, LoreEntry } from './types.js'

/** 模拟用消息（与聊天 store 解耦，调用方自行裁剪） */
export type SimMessage = { role: 'user' | 'assistant'; content: string }

/** 一条激活 trace：reason 'group' 表示该条本轮经历组竞争并胜出 */
export type ActivationTrace = {
  entryId: string
  comment: string
  reason: 'constant' | 'keyword' | 'sticky' | 'delay' | 'group'
  /** 触发关键词（constant 为 ''） */
  key: string
  /** 真实命中的消息序号；sticky / delay 记最近一次关键词命中轮 */
  matchedIn: number
  /** 是否由递归回灌带出 */
  recursive: boolean
}

/** 一条跳过 trace（本轮被评估但未注入的原因） */
export type SkippedTrace = {
  entryId: string
  comment: string
  reason: 'probability' | 'cooldown' | 'group-lost' | 'budget' | 'disabled' | 'no-match'
  detail: string
}

/** 一轮（第 index 条消息处）的模拟快照 */
export type TurnResult = {
  index: number
  /** 按 order 降序 → 原序稳定排列 */
  activated: ActivationTrace[]
  /** 按原序（books 顺序）排列 */
  skipped: SkippedTrace[]
  injectedTokens: number
}

export interface SimOptions {
  traditional?: boolean
  books: LoreBook[]
  messages: SimMessage[]
  /** 提供时替换关键词里的 {{user}} 宏 */
  userName?: string
  /** 提供时替换关键词里的 {{char}} 宏 */
  charName?: string
  /** [0,1) 随机数（概率掷骰用）；缺省 Math.random */
  rng?: () => number
  /** 覆盖所有书的扫描深度（1–10） */
  scanDepthOverride?: number
  /** 覆盖所有书的注入预算 */
  budgetOverride?: number
  /** 覆盖所有书的递归开关（缺省用 book.recursive） */
  recursion?: boolean
}

// ---------- 内部结构 ----------

/** 拍平后的条目（跨书稳定序号 seq = books 原序） */
type FlatEntry = {
  seq: number
  /** 去重键；无 id 时用 seq-N 兜底 */
  id: string
  entry: LoreEntry
  /** 宏替换后的匹配视图（无宏时为同一引用） */
  view: LoreEntry
  book: LoreBook
  bookIdx: number
  order: number
  comment: string
}

/** 跨轮计时状态（对应源 WorldInfoTimedEffects 的 per-entry 记录） */
type EntryState = {
  /** 最近一次关键词真实命中轮 */
  hitTurn: number | null
  /** 最近一次命中携带的关键词（sticky / delay 激活时透出） */
  pendingKey: string
  /** 延迟首次注入的到期轮；null = 无挂起 */
  delayUntil: number | null
  /** 粘性覆盖到该轮（含）；null = 无 */
  stickyUntil: number | null
  /** 冷却覆盖到该轮（不含）；null = 无 */
  cooldownUntil: number | null
  /** 最近一次实际注入轮 */
  activatedTurn: number | null
}

type BaseReason = 'constant' | 'keyword' | 'sticky' | 'delay'

/** 本轮候选（组竞争 / 概率 / 预算通道处理对象） */
type Candidate = {
  flat: FlatEntry
  state: EntryState
  base: BaseReason
  key: string
  matchedIn: number
  recursive: boolean
  /** 本轮确有 ≥2 同组候选并胜出 → 激活 reason 记 'group' */
  groupContest: boolean
  cost: number
}

/** 递归回灌：初始扫描之外最多再迭代 2 轮（对齐源 RECURSION_ROUNDS） */
const RECURSION_ROUNDS = 2
/** 回灌文本总估算 token 上限（防病态内容撑爆扫描，对齐源 MAX_SCAN_TOKENS） */
const MAX_FEED_TOKENS = 32000
/** groupWeight 缺省值（对齐源 DEFAULT_WEIGHT） */
const DEFAULT_GROUP_WEIGHT = 100

const contentOf = (entry: LoreEntry): string =>
  typeof entry.content === 'string' ? entry.content : ''

const weightOf = (entry: LoreEntry): number =>
  typeof entry.groupWeight === 'number' && Number.isFinite(entry.groupWeight)
    ? entry.groupWeight
    : DEFAULT_GROUP_WEIGHT

/** 条目展示名：comment → 首个关键词 → id（对齐源 entryTitle 的兜底链） */
const entryLabel = (comment: string, keys: string[], id: string): string => {
  const c = comment.trim()
  if (c) {
    return c
  }
  const k = keys.find((x) => typeof x === 'string' && x.trim() !== '')
  if (k) {
    return k.trim()
  }
  return id
}

const MACRO_PATTERN = /\{\{\s*(user|char)\s*\}\}/i

/** 关键词宏替换视图：仅当提供对应名字时替换 {{user}} / {{char}}，不改原条目 */
const macroView = (entry: LoreEntry, userName?: string, charName?: string): LoreEntry => {
  const keys = Array.isArray(entry.keys) ? entry.keys : []
  const secondary = Array.isArray(entry.secondaryKeys) ? entry.secondaryKeys : []
  if (!keys.some((k) => MACRO_PATTERN.test(k)) && !secondary.some((k) => MACRO_PATTERN.test(k))) {
    return entry
  }
  const subst = (k: string): string => {
    let out = k
    if (userName !== undefined) {
      out = out.replace(/\{\{\s*user\s*\}\}/gi, userName)
    }
    if (charName !== undefined) {
      out = out.replace(/\{\{\s*char\s*\}\}/gi, charName)
    }
    return out
  }
  return { ...entry, keys: keys.map(subst), secondaryKeys: secondary.map(subst) }
}

/** 扫描深度归一：非有限值退兜底，钳 1–10（对齐 normalizeBook 的取值域） */
const normDepth = (raw: number | undefined, fallback: number): number => {
  const n = typeof raw === 'number' && Number.isFinite(raw) ? Math.round(raw) : NaN
  return Number.isFinite(n) ? Math.min(10, Math.max(1, n)) : fallback
}

const normBudget = (raw: number | undefined): number =>
  typeof raw === 'number' && Number.isFinite(raw) ? Math.max(0, Math.round(raw)) : 1024

/** 定位关键词命中在哪条消息：窗口内从新到旧逐条重测（对齐源 locateMatchSource），
 *  跨条 / selective 拆窗测不中时兜底本轮 */
const locateMatch = (
  view: LoreEntry,
  messages: SimMessage[],
  start: number,
  end: number
): number => {
  for (let i = end; i >= start; i--) {
    const m = messages[i]
    if (m && m.content && entryMatches(view, m.content)) {
      return i
    }
  }
  return end
}

// ---------- 主模拟 ----------

/**
 * 逐轮扫描模拟：messages 每出现一条即推进一轮，第 i 轮只看 0..i。
 * 计时状态（sticky / cooldown / delay）跨轮传递；rng 注入决定概率掷骰序列。
 */
export function simulateWorldInfo(opts: SimOptions): TurnResult[] {
  const tw = opts.traditional
  const messages = Array.isArray(opts.messages) ? opts.messages : []
  if (messages.length === 0) {
    return []
  }
  const books = Array.isArray(opts.books) ? opts.books : []
  const rng = typeof opts.rng === 'function' ? opts.rng : Math.random

  // 拍平 + 按 entryId 去重（同 id 只认第一次出现，对齐源 matchLore 的 seen 语义）
  const flats: FlatEntry[] = []
  const seenIds = new Set<string>()
  books.forEach((book, bookIdx) => {
    if (!book || !Array.isArray(book.entries)) {
      return
    }
    book.entries.forEach((entry) => {
      if (!entry) {
        return
      }
      const rawId = typeof entry.id === 'string' ? entry.id : ''
      if (rawId !== '') {
        if (seenIds.has(rawId)) {
          return
        }
        seenIds.add(rawId)
      }
      const id = rawId !== '' ? rawId : `seq-${flats.length}`
      flats.push({
        seq: flats.length,
        id,
        entry,
        view: macroView(entry, opts.userName, opts.charName),
        book,
        bookIdx,
        order: typeof entry.order === 'number' && Number.isFinite(entry.order) ? entry.order : 0,
        comment: typeof entry.comment === 'string' ? entry.comment : '',
      })
    })
  })

  const states = new Map<string, EntryState>()
  const stateOf = (f: FlatEntry): EntryState => {
    let st = states.get(f.id)
    if (!st) {
      st = {
        hitTurn: null,
        pendingKey: '',
        delayUntil: null,
        stickyUntil: null,
        cooldownUntil: null,
        activatedTurn: null,
      }
      states.set(f.id, st)
    }
    return st
  }

  const depthOf = (book: LoreBook): number =>
    normDepth(opts.scanDepthOverride ?? book.scanDepth, normDepth(book.scanDepth, 2))
  const budgetOf = (book: LoreBook): number => normBudget(opts.budgetOverride ?? book.budgetTokens)
  const recursionOf = (book: LoreBook): boolean => opts.recursion ?? book.recursive === true

  const mkCand = (
    f: FlatEntry,
    st: EntryState,
    base: BaseReason,
    key: string,
    matchedIn: number,
    recursive: boolean
  ): Candidate => ({
    flat: f,
    state: st,
    base,
    key,
    matchedIn,
    recursive,
    groupContest: false,
    cost: estimateTokens(contentOf(f.entry)),
  })

  const results: TurnResult[] = []
  for (let t = 0; t < messages.length; t++) {
    const skipped = new Map<number, SkippedTrace>()
    // round 0 未命中的暂记：若递归轮翻案（回灌命中）则撤销
    const tentative = new Map<number, SkippedTrace>()
    const settled = new Set<number>()
    // delay 挂起期：本轮完全无痕
    const silent = new Set<number>()
    const activated = new Map<number, Candidate>()
    const skipTrace = (f: FlatEntry, reason: SkippedTrace['reason'], detail: string): void => {
      skipped.set(f.seq, { entryId: f.id, comment: f.comment, reason, detail })
      settled.add(f.seq)
    }

    // 每轮独立：本轮激活的组占位（后续递归轮同组直接落败）
    const groupActivatedBy = new Map<string, Candidate>()
    const usedPerBook = new Map<number, number>()
    const overflowBooks = new Set<number>()
    let feed = ''

    for (let round = 0; round <= RECURSION_ROUNDS; round++) {
      const candidates: Candidate[] = []
      for (const f of flats) {
        if (settled.has(f.seq) || activated.has(f.seq) || silent.has(f.seq)) {
          continue
        }
        const st = stateOf(f)
        if (f.entry.enabled === false) {
          skipTrace(f, 'disabled', tw ? '條目未啟用，不參與掃描' : '条目未启用，不参与扫描')
          continue
        }
        // delay 状态机：挂起静默 → 到期一次性发候选（首次激活前生效，见文件头说明）
        if (st.delayUntil !== null) {
          if (round === 0) {
            if (t < st.delayUntil) {
              silent.add(f.seq)
            } else {
              st.delayUntil = null
              candidates.push(mkCand(f, st, 'delay', st.pendingKey, st.hitTurn ?? t, false))
            }
          }
          continue
        }
        // cooldown：休眠期不可触发（sticky 存续期内让位，对齐源 isCooldown && !isSticky）
        const stickyActive = st.stickyUntil !== null && t <= st.stickyUntil
        if (st.cooldownUntil !== null && t < st.cooldownUntil && !stickyActive) {
          skipTrace(
            f,
            'cooldown',
            tw
              ? `冷卻休眠中，距恢復還需 ${st.cooldownUntil - t} 輪`
              : `冷却休眠中，距恢复还需 ${st.cooldownUntil - t} 轮`
          )
          continue
        }
        if (f.entry.constant === true) {
          candidates.push(mkCand(f, st, 'constant', '', t, false))
          continue
        }
        if (stickyActive) {
          candidates.push(mkCand(f, st, 'sticky', st.pendingKey, st.hitTurn ?? t, false))
          continue
        }
        const depth = depthOf(f.book)
        const start = Math.max(0, t - depth + 1)
        let text = ''
        for (let i = start; i <= t; i++) {
          const m = messages[i]
          if (m && m.content) {
            text += (text ? '\n' : '') + m.content
          }
        }
        if (round > 0 && feed) {
          text += (text ? '\n' : '') + feed
        }
        const hit = text !== '' ? entryMatches(f.view, text) : null
        if (hit) {
          st.hitTurn = t
          st.pendingKey = hit.key
          const delay = f.entry.delay ?? 0
          if (delay > 0 && st.activatedTurn === null) {
            st.delayUntil = t + delay
            silent.add(f.seq)
            continue
          }
          const matchedIn = round > 0 ? t : locateMatch(f.view, messages, start, t)
          candidates.push(mkCand(f, st, 'keyword', hit.key, matchedIn, round > 0))
          tentative.delete(f.seq)
        } else if (round === 0) {
          tentative.set(f.seq, {
            entryId: f.id,
            comment: f.comment,
            reason: 'no-match',
            detail: tw
              ? `最近 ${depth} 輪掃描視窗內關鍵字未命中`
              : `最近 ${depth} 轮扫描窗口内关键词未命中`,
          })
        }
      }

      // —— 组竞争（确定性：weight 降 → order 降 → 原序；不消耗 rng） ——
      const byGroup = new Map<string, Candidate[]>()
      for (const c of candidates) {
        const g = c.flat.entry.group
        if (!g) {
          continue
        }
        const list = byGroup.get(g)
        if (list) {
          list.push(c)
        } else {
          byGroup.set(g, [c])
        }
      }
      const losers = new Set<Candidate>()
      for (const [g, members] of byGroup) {
        if (members.length === 0) {
          continue
        }
        const holder = groupActivatedBy.get(g)
        if (holder) {
          for (const c of members) {
            losers.add(c)
            skipTrace(
              c.flat,
              'group-lost',
              tw
                ? `組「${g}」本輪已由「${entryLabel(holder.flat.comment, holder.flat.view.keys, holder.flat.id)}」啟用`
                : `组「${g}」本轮已由「${entryLabel(holder.flat.comment, holder.flat.view.keys, holder.flat.id)}」激活`
            )
          }
          continue
        }
        if (members.length === 1) {
          continue
        }
        const sorted = members
          .slice()
          .sort(
            (a, b) =>
              weightOf(b.flat.entry) - weightOf(a.flat.entry) ||
              b.flat.order - a.flat.order ||
              a.flat.seq - b.flat.seq
          )
        const winner = sorted[0]
        winner.groupContest = true
        const wLabel = entryLabel(winner.flat.comment, winner.flat.view.keys, winner.flat.id)
        for (const c of sorted) {
          if (c === winner) {
            continue
          }
          losers.add(c)
          skipTrace(
            c.flat,
            'group-lost',
            tw
              ? `組「${g}」競爭落選：「${wLabel}」以權重 ${weightOf(winner.flat.entry)}、優先順序 ${winner.flat.order} 勝出`
              : `组「${g}」竞争落选：「${wLabel}」以权重 ${weightOf(winner.flat.entry)}、优先级 ${winner.flat.order} 胜出`
          )
        }
      }

      // —— 概率 + 预算通道（order 降 → 原序；掷骰消耗顺序由此固定） ——
      const ordered = candidates
        .filter((c) => !losers.has(c))
        .sort((a, b) => b.flat.order - a.flat.order || a.flat.seq - b.flat.seq)
      const justActivated: Candidate[] = []
      for (const c of ordered) {
        const f = c.flat
        if (overflowBooks.has(f.bookIdx)) {
          skipTrace(
            f,
            'budget',
            tw
              ? `超出預算：書「${f.book.name}」本輪預算已耗盡，餘下條目不再注入`
              : `超出预算：书「${f.book.name}」本轮预算已耗尽，余下条目不再注入`
          )
          continue
        }
        const p = f.entry.probability ?? 100
        if ((c.base === 'keyword' || c.base === 'delay') && p < 100) {
          const roll = rng() * 100
          if (roll > p) {
            skipTrace(
              f,
              'probability',
              tw
                ? `機率判定未中：擲出 ${roll.toFixed(1)}，需 ≤ ${p}%`
                : `概率判定未中：掷出 ${roll.toFixed(1)}，需 ≤ ${p}%`
            )
            continue
          }
        }
        const pool = budgetOf(f.book)
        const used = usedPerBook.get(f.bookIdx) ?? 0
        if (used + c.cost > pool) {
          overflowBooks.add(f.bookIdx)
          skipTrace(
            f,
            'budget',
            tw
              ? `超出預算：本條估算 ${c.cost} tok，累計 ${used + c.cost} 超過書「${f.book.name}」預算 ${pool}`
              : `超出预算：本条估算 ${c.cost} tok，累计 ${used + c.cost} 超过书「${f.book.name}」预算 ${pool}`
          )
          continue
        }
        usedPerBook.set(f.bookIdx, used + c.cost)
        activated.set(f.seq, c)
        settled.add(f.seq)
        justActivated.push(c)
        const g = f.entry.group
        if (g && !groupActivatedBy.has(g)) {
          groupActivatedBy.set(g, c)
        }
      }

      // —— 递归回灌（只回灌递归书里本轮新激活的 keyword / delay 条目正文） ——
      if (round >= RECURSION_ROUNDS) {
        break
      }
      const seeds: string[] = []
      for (const c of justActivated) {
        if (c.base !== 'keyword' && c.base !== 'delay') {
          continue
        }
        if (!recursionOf(c.flat.book)) {
          continue
        }
        const content = contentOf(c.flat.entry)
        if (content) {
          seeds.push(content)
        }
      }
      if (seeds.length === 0) {
        break
      }
      const seed = seeds.join('\n')
      if (estimateTokens(feed) + estimateTokens(seed) > MAX_FEED_TOKENS) {
        break
      }
      feed += (feed ? '\n' : '') + seed
    }

    // 暂记 no-match 落账（被后续轮 / 其它终态覆盖的不再出现）
    for (const [seq, trace] of tentative) {
      if (!settled.has(seq) && !activated.has(seq)) {
        skipped.set(seq, trace)
      }
    }

    const orderedActivated = [...activated.values()].sort(
      (a, b) => b.flat.order - a.flat.order || a.flat.seq - b.flat.seq
    )

    // 激活落账后刷新计时状态（sticky 续命不重置窗口，对齐源 setTimedEffects 的不覆盖语义）
    for (const c of orderedActivated) {
      const st = c.state
      if (c.base !== 'sticky') {
        const s = c.flat.entry.sticky ?? 0
        const cd = c.flat.entry.cooldown ?? 0
        st.stickyUntil = s > 0 ? t + s : null
        st.cooldownUntil = cd > 0 ? t + s + cd + 1 : null
      }
      st.activatedTurn = t
    }

    const activatedTraces: ActivationTrace[] = orderedActivated.map((c) => ({
      entryId: c.flat.id,
      comment: c.flat.comment,
      reason: c.groupContest ? 'group' : c.base,
      key: c.key,
      matchedIn: c.matchedIn,
      recursive: c.recursive,
    }))
    const skippedTraces: SkippedTrace[] = [...skipped.entries()]
      .sort((a, b) => a[0] - b[0])
      .map((e) => e[1])
    let injectedTokens = 0
    for (const c of orderedActivated) {
      injectedTokens += c.cost
    }
    results.push({
      index: t,
      activated: activatedTraces,
      skipped: skippedTraces,
      injectedTokens,
    })
  }

  return results
}

// ---------- 报告格式化 ----------

const REASON_ZH: Record<ActivationTrace['reason'], string> = {
  constant: '常驻触发',
  keyword: '关键词命中',
  sticky: '粘性持续',
  delay: '延迟生效',
  group: '组内胜出',
}

const SKIP_ZH: Record<SkippedTrace['reason'], string> = {
  probability: '概率落空',
  cooldown: '冷却休眠',
  'group-lost': '组内落败',
  budget: '预算超限',
  disabled: '未启用',
  'no-match': '关键词未命中',
}

const REASON_TW: Record<ActivationTrace['reason'], string> = {
  constant: '常駐觸發',
  keyword: '關鍵字命中',
  sticky: '黏性持續',
  delay: '延遲生效',
  group: '組內勝出',
}

const SKIP_TW: Record<SkippedTrace['reason'], string> = {
  probability: '機率落空',
  cooldown: '冷卻休眠',
  'group-lost': '組內落敗',
  budget: '預算超限',
  disabled: '未啟用',
  'no-match': '關鍵字未命中',
}

/** 人读报告：每轮列出注入（comment + 原因中文短语 + 命中位置）与跳过明细，供 UI 直接展示 */
export function formatTurnReport(results: TurnResult[], books: LoreBook[], tw = false): string {
  const list = Array.isArray(results) ? results : []
  const head = tw
    ? `世界書觸發模擬報告 · 共 ${list.length} 輪`
    : `世界书触发模拟报告 · 共 ${list.length} 轮`
  if (list.length === 0) {
    return tw ? `${head}\n（無對話訊息，未產生掃描輪）` : `${head}\n（无对话消息，未产生扫描轮）`
  }
  const lookup = new Map<string, LoreEntry>()
  for (const book of Array.isArray(books) ? books : []) {
    for (const entry of book && Array.isArray(book.entries) ? book.entries : []) {
      if (entry && typeof entry.id === 'string' && entry.id !== '' && !lookup.has(entry.id)) {
        lookup.set(entry.id, entry)
      }
    }
  }
  const label = (trace: { entryId: string; comment: string }): string => {
    const c = trace.comment.trim()
    if (c) {
      return c
    }
    const e = lookup.get(trace.entryId)
    const keys = e && Array.isArray(e.keys) ? e.keys : []
    return entryLabel('', keys, trace.entryId)
  }
  const sections: string[] = [head]
  for (const r of list) {
    const lines: string[] = [
      tw
        ? `第 ${r.index + 1} 輪（訊息 #${r.index} · 注入 ${r.activated.length} 條 · 約 ${r.injectedTokens} tok）`
        : `第 ${r.index + 1} 轮（消息 #${r.index} · 注入 ${r.activated.length} 条 · 约 ${r.injectedTokens} tok）`,
    ]
    if (r.activated.length === 0 && r.skipped.length === 0) {
      lines.push(tw ? '  （本輪未觸發或略過任何條目）' : '  （本轮无激活、无跳过）')
    }
    for (const a of r.activated) {
      const keyNote = a.key ? `「${a.key}」` : ''
      const where =
        a.matchedIn === r.index
          ? tw
            ? '本輪命中'
            : '本轮命中'
          : tw
            ? `命中於第 ${a.matchedIn + 1} 輪`
            : `命中于第 ${a.matchedIn + 1} 轮`
      const rec = a.recursive ? (tw ? ' · 遞迴帶出' : ' · 递归带出') : ''
      lines.push(
        `  ● [${label(a)}] ${(tw ? REASON_TW : REASON_ZH)[a.reason]}${keyNote}（${where}）${rec}`
      )
    }
    for (const s of r.skipped) {
      lines.push(`  ○ [${label(s)}] ${(tw ? SKIP_TW : SKIP_ZH)[s.reason]}：${s.detail}`)
    }
    sections.push(lines.join('\n'))
  }
  return sections.join('\n\n')
}

// ---------- 文本转录解析 ----------

const USER_LINE = /^(?:u|user|用户|使用者|用戶|我)\s*[:：]\s*(.*)$/i
const ASSISTANT_LINE = /^(?:a|assistant|char|character|助手|角色)\s*[:：]\s*(.*)$/i

/**
 * 解析「U: … / A: …」或「用户：… / 助手：…」每行一条的转录文本。
 * - 支持半角 / 全角冒号，前缀大小写不敏感，别名 user/char/assistant/角色 等。
 * - 全部无前缀时按交替推断（首行当 user）。
 * - 混合时：带前缀的行开新消息，无前缀的行并入上一条（空行忽略）。
 */
export function parseSimTranscript(text: string): SimMessage[] {
  const rawLines = typeof text === 'string' ? text.split(/\r?\n/) : []
  const items: Array<{ role: SimMessage['role'] | null; line: string }> = []
  for (const raw of rawLines) {
    const line = raw.trim()
    if (line === '') {
      continue
    }
    const am = ASSISTANT_LINE.exec(line)
    if (am) {
      items.push({ role: 'assistant', line: am[1] ?? '' })
      continue
    }
    const um = USER_LINE.exec(line)
    if (um) {
      items.push({ role: 'user', line: um[1] ?? '' })
      continue
    }
    items.push({ role: null, line })
  }
  if (items.length === 0) {
    return []
  }
  if (!items.some((it) => it.role !== null)) {
    return items.map((it, i) => ({
      role: i % 2 === 0 ? ('user' as const) : ('assistant' as const),
      content: it.line,
    }))
  }
  const out: SimMessage[] = []
  for (const it of items) {
    if (it.role !== null) {
      out.push({ role: it.role, content: it.line })
    } else if (out.length === 0) {
      out.push({ role: 'user', content: it.line })
    } else {
      const last = out[out.length - 1]
      if (last) {
        last.content = last.content ? `${last.content}\n${it.line}` : it.line
      }
    }
  }
  return out
}
