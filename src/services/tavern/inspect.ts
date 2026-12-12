/**
 * 开发者工具 × 酒馆耦合（2.7.47）：把酒馆会话在「幕后」组装出来的信息显式摊开——
 * 卡与状态条、世界书逐条命中统计、人设来源、swipe 候选、正则生效清单。
 * 纯函数层（无 React、无 store 依赖），供 TavernInspector 与单测共用。
 */
import type { LoreBook, SessionTavern } from './types.js'
import { matchLore } from './worldbook.js'
import type { Message } from '../chat/types.js'

/** 世界书命中统计：单条目维度 */
export type LoreHitStat = {
  bookId: string
  bookName: string
  entryId: string
  comment: string
  keys: string[]
  constant: boolean
  position: string
  depth: number
  /** 全会话扫描文本中的命中次数（含常量条目：按扫描轮数计） */
  hits: number
  /** 命中样例关键词（最多 3 个） */
  matched: string[]
}

/**
 * 逐书扫描会话全文统计命中。scanText 由调用方拼接（历史 + 各轮提问），
 * 这里按「每条消息单独扫描再累加」逼近逐轮激活口径，比整段拼接更接近真实。
 */
export const loreHitStats = (
  books: readonly LoreBook[],
  scanLines: readonly string[],
  estimate: (text: string) => number
): LoreHitStats => {
  const stats: LoreHitStat[] = []
  for (const book of books) {
    const counter = new Map<string, { hits: number; matched: string[] }>()
    for (const line of scanLines) {
      if (line.trim() === '') {
        continue
      }
      const hits = matchLore([book], line, { estimate })
      for (const hit of hits) {
        const prev = counter.get(hit.entryId) ?? { hits: 0, matched: [] }
        prev.hits += 1
        if (hit.key !== '' && prev.matched.length < 3 && !prev.matched.includes(hit.key)) {
          prev.matched.push(hit.key)
        }
        counter.set(hit.entryId, prev)
      }
    }
    for (const entry of book.entries) {
      const rec = counter.get(entry.id)
      stats.push({
        bookId: book.id,
        bookName: book.name,
        entryId: entry.id,
        comment: entry.comment,
        keys: entry.keys.slice(0, 6),
        constant: entry.constant,
        position: entry.position,
        depth: entry.depth,
        hits: rec?.hits ?? 0,
        matched: rec?.matched ?? [],
      })
    }
  }
  return stats
}

export type LoreHitStats = LoreHitStat[]

/** 人设来源徽章 */
export type PersonaSource = {
  kind: 'inline' | 'tavern' | 'role' | 'global' | 'none'
  label: string
  text: string
}

export const personaSource = (
  meta: SessionTavern,
  personas: readonly { id: string; name: string; description: string }[],
  roleLookup: (roleId: string) => { name: string; prompt: string } | undefined,
  ui: (label: string) => string = (label) => label
): PersonaSource => {
  const inline = (meta.persona ?? '').trim()
  if (inline !== '') {
    return { kind: 'inline', label: ui('会话就地人设'), text: inline }
  }
  const ref = (meta.personaId ?? '').trim()
  if (ref.startsWith('role:')) {
    const role = roleLookup(ref.slice(5))
    return role
      ? { kind: 'role', label: `${ui('设置角色')} · ${role.name}`, text: role.prompt }
      : { kind: 'none', label: ui('设置角色（已删除）'), text: '' }
  }
  if (ref !== '') {
    const persona = personas.find((item) => item.id === ref)
    return persona
      ? { kind: 'tavern', label: `${ui('酒馆人设')} · ${persona.name}`, text: persona.description }
      : { kind: 'none', label: ui('酒馆人设（已删除）'), text: '' }
  }
  return { kind: 'global', label: ui('全局人设'), text: '' }
}

/** swipe 候选汇总 */
export type SwipeSummary = {
  /** 多候选消息条数 */
  multi: number
  /** 候选总数 */
  total: number
  /** 最近一条多候选消息的 (index+1)/total */
  latest: string
}

export const swipeSummary = (messages: readonly Message[]): SwipeSummary => {
  let multi = 0
  let total = 0
  let latest = '—'
  for (const message of messages) {
    if (message.role !== 'assistant') {
      continue
    }
    const swipes = message.swipes
    if (swipes && swipes.length > 1) {
      multi += 1
      total += swipes.length
      latest = `${Math.min((message.swipeIndex ?? 0) + 1, swipes.length)} / ${swipes.length}`
    }
  }
  return { multi, total, latest }
}

/** 最近一条助手回复的正文（text 块拼接），供 UI 展示落库原文 */
export const lastAssistantText = (messages: readonly Message[]): string => {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.role !== 'assistant') {
      continue
    }
    const text = message.blocks
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('')
      .trim()
    if (text !== '') {
      return text
    }
  }
  return ''
}

/** 逐条消息文本（role + 正文），UI 用来拼扫描行与展示候选 */
export const messageLines = (messages: readonly Message[]): { role: string; text: string }[] =>
  messages.map((message) => ({
    role: message.role,
    text:
      message.role === 'user'
        ? message.content
        : message.blocks
            .filter((block) => block.type === 'text')
            .map((block) => block.text)
            .join(''),
  }))
