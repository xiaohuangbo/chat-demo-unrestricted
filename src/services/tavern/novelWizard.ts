/**
 * 小说转酒馆向导纯逻辑（2.7.46 全量移植 rolecard-editor 的四步流程语义）。
 *
 * Adapted from rolecard-editor (MIT, Copyright (c) 2026 axxdllw)
 * https://github.com/axxdllw/rolecard-editor
 * —— 时间点过滤、主角候选、人物一览、无 AI 的规则组装、描述写法模板与生成结果摘要，
 * 按本项目数据模型（TavernCard / LoreEntry / novelCard 管线）重写；全部纯函数。
 */
import { TAVERN_LIMITS, type LoreEntry, type TavernCard } from './types.js'
import {
  STORY_ENTRY,
  formatEntityNotes,
  isHidden,
  isSelected,
  type ChunkResult,
  type ChunkPlan,
  type ConsolidatedEntry,
  type MergedEntity,
  type NovelCardInput,
  type ReviewOverrides,
} from './novelCard.js'
import {
  QUICK_FIELDS,
  buildQuickDescription,
  type DescriptionFormat,
  type QuickValues,
} from './cardGen.js'

const clip = (value: string, max: number): string => value.trim().slice(0, max)

/* ---------------- 时间点 ---------------- */

/** 时间点 = 抽取块的下标（含）；-1 / 越界表示全书结尾 */
export function timePointLabel(plans: readonly ChunkPlan[], tpIndex: number, locale = 'zh-CN'): string {
  if (!plans.length) {
    return locale === 'zh-TW' ? '全書' : locale === 'en-US' ? 'Whole book' : '全书'
  }
  const index = Math.min(Math.max(Math.round(tpIndex), 0), plans.length - 1)
  if (index >= plans.length - 1) {
    return locale === 'zh-TW' ? '全書結尾' : locale === 'en-US' ? 'End of book' : '全书结尾'
  }
  const plan = plans[index]
  if (locale === 'zh-TW') {
    return `截至${plan.label ? `「${plan.label}」` : `第 ${index + 1} 塊`}之後`
  }
  if (locale === 'en-US') {
    return `Through ${plan.label || `chunk ${index + 1}`}`
  }
  return `截至${plan.label ? `「${plan.label}」` : `第 ${index + 1} 块`}之后`
}

/** 只保留时间点（含）之前完成的抽取结果 */
export function resultsUpTo(
  results: readonly ChunkResult[],
  tpIndex: number
): ChunkResult[] {
  if (!Number.isFinite(tpIndex) || tpIndex < 0 || tpIndex >= results.length - 1) {
    return [...results]
  }
  return results.filter((result) => result.order <= tpIndex)
}

/** 剧情概要串：按块顺序拼【label】summary（跳过空 summary），截 8000 */
export function storyOf(results: readonly ChunkResult[]): string {
  const parts: string[] = []
  for (const result of results) {
    const summary = result.extraction.summary.trim()
    if (summary === '') {
      continue
    }
    parts.push(`【${result.label || `第 ${result.order + 1} 段`}】${summary}`)
  }
  return parts.join('\n').slice(0, 8000)
}

/** 世界观条目：跨块去重后逐行 */
export function worldLinesOf(results: readonly ChunkResult[]): string {
  const seen = new Set<string>()
  const lines: string[] = []
  for (const result of results) {
    for (const item of result.extraction.world) {
      const line = item.trim()
      if (line === '' || seen.has(line)) {
        continue
      }
      seen.add(line)
      lines.push(line)
    }
  }
  return lines.slice(0, 200).join('\n')
}

/* ---------------- 主角与人物一览 ---------------- */

/** 该实体在可见结果里是否已出场 */
const appearsIn = (entity: MergedEntity, results: readonly ChunkResult[]): boolean =>
  entity.mentions.some((mention) => results.some((result) => result.chunkId === mention.chunkId))

/**
 * 主角候选：时间点前已出场、未隐藏的实体按权重降序（并列按出场块数）。
 * 只有 character/place/organization 适合当主角（term 一般不做主角，仍保留可选）。
 */
export function protagonistCandidates(
  entities: readonly MergedEntity[],
  results: readonly ChunkResult[],
  overrides: ReviewOverrides
): MergedEntity[] {
  return entities
    .filter((entity) => !isHidden(entity, overrides) && appearsIn(entity, results))
    .sort((a, b) => b.weight - a.weight || b.appearances - a.appearances)
}

/** 人物一览：一行一个「名字：一句话身份」，排除主角，截 limit 行 */
export function castOf(
  entities: readonly MergedEntity[],
  results: readonly ChunkResult[],
  excludeId: string,
  overrides: ReviewOverrides,
  limit = 60
): string {
  const lines: string[] = []
  for (const entity of entities) {
    if (isHidden(entity, overrides) || entity.id === excludeId || !appearsIn(entity, results)) {
      continue
    }
    if (lines.length >= limit) {
      break
    }
    const identity = entity.description.split('\n')[0].trim().slice(0, 60)
    lines.push(identity === '' ? entity.name : `${entity.name}：${identity}`)
  }
  return lines.join('\n')
}

/* ---------------- 描述写法模板 ---------------- */

export type StyleTemplate = {
  value: DescriptionFormat
  label: string
  /** 骨架示例：给模型的 style.skeleton */
  skeleton: string
}

/** 用四个示例栏目渲染各写法骨架（搬运源项目 DESCRIPTION_TEMPLATES 的精神） */
export function buildStyleTemplates(): StyleTemplate[] {
  const sample = {
    appearance: '清瘦，左手是黄铜义肢',
    personality: '寡言，重诺',
    speech: '句子短，常用反问',
    relationship: '旧城主顾',
  }
  const name = '示例角色'
  return (
    [
      ['plain', '纯文本'],
      ['yaml', 'YAML'],
      ['wpp', 'W++'],
      ['xml', 'XML'],
    ] as const
  ).map(([value, label]) => ({
    value,
    label,
    skeleton: buildQuickDescription(name, sample, value),
  }))
}

/* ---------------- 无 AI 规则组装（关闭「AI 辅助写卡」时） ---------------- */

export type RuleAssembleInput = {
  mode: 'character' | 'world'
  novelTitle: string
  entity?: MergedEntity
  /** 主角候选（world 模式用来挑叙述对象一览） */
  entities?: readonly MergedEntity[]
  results: readonly ChunkResult[]
  plans: readonly ChunkPlan[]
  tpIndex: number
  userRole?: string
  style?: DescriptionFormat
  greetings?: number
  overrides?: ReviewOverrides
}

const greetingFor = (entity: MergedEntity | undefined, title: string, mode: string): string => {
  const who = mode === 'world' ? '你' : (entity?.name ?? '她/他')
  if (mode === 'world') {
    return `《${clip(title, 40)}》的世界在你面前展开。风声、雨声、人声——你要说话时，书中的每个人都由你开口。{{user}}踏入了这一幕。`
  }
  const trait = (entity?.traits ?? [])[0] ?? ''
  const traitText = trait === '' ? '' : `，${clip(trait, 24)}`
  return `${who}注意到了{{user}}${traitText}。「……你来了。」（出自《${clip(title, 40)}》，规则组装的初始开场白，建议用 AI 润色或改写。）`
}

/**
 * 不经过模型、直接从整理数据拼出卡草稿：
 * character 模式以主角实体为主，world 模式做叙述者世界卡；
 * description 按所选写法模板生成骨架（内容来自合并后的资料）。
 */
export function assembleByRules(input: RuleAssembleInput): {
  card: Partial<TavernCard>
  entries: ConsolidatedEntry[]
} {
  const tp = input.tpIndex
  const overrides = input.overrides ?? { merges: [], splits: [], renames: {}, hidden: [], selected: null }
  const visible = input.results
  const title = clip(input.novelTitle, TAVERN_LIMITS.NAME) || '未命名'
  const timePoint = timePointLabel(input.plans, tp)
  const story = storyOf(visible)
  const worldText = worldLinesOf(visible)
  const style = input.style ?? 'plain'
  const greetCount = Math.min(5, Math.max(1, Math.round(input.greetings ?? 1)))
  const entries: ConsolidatedEntry[] = []
  // 其他实体 → 世界书条目（人物/地点/组织/名词各一条）
  for (const entity of input.entities ?? []) {
    if (isHidden(entity, overrides) || entity.id === input.entity?.id || !appearsIn(entity, visible)) {
      continue
    }
    if (entries.length >= TAVERN_LIMITS.ENTRIES_PER_BOOK - 1) {
      break
    }
    entries.push({
      title: entity.name,
      keys: [entity.name, ...entity.aliases].slice(0, TAVERN_LIMITS.KEYS_PER_ENTRY),
      content: clip(formatEntityNotes(entity), TAVERN_LIMITS.ENTRY_CONTENT),
    })
  }
  if (input.mode === 'world') {
    const cast = (input.entities ?? [])
      .filter((entity) => !isHidden(entity, overrides) && appearsIn(entity, visible))
      .slice(0, 40)
      .map((entity) => `${entity.name}：${clip(entity.description.split('\n')[0], 60) || '—'}`)
      .join('\n')
    const description = buildQuickDescription(
      title,
      {
        background: [
          `故事发生在《${title}》的世界。${timePoint}。`,
          worldText,
          `主要人物：\n${cast}`,
        ]
          .filter((line) => line.trim() !== '')
          .join('\n\n'),
      },
      style
    )
    return {
      card: {
        spec: 'v3',
        name: title,
        description,
        personality: '叙述者：冷静、忠实原著氛围，扮演书中所有人物。',
        scenario: `${timePoint}；{{user}}${
          (input.userRole ?? '').trim() !== '' ? `以「${clip(input.userRole ?? '', 100)}」的身份` : ''
        }身处这个世界。`,
        firstMes: greetingFor(undefined, title, 'world'),
        alternateGreetings: [],
        mesExample: '',
        systemPrompt: '',
        creatorNotes: `《${title}》世界卡 · ${timePoint} · 规则组装（未用 AI），可再编辑。`,
        tags: ['小说世界卡'],
      },
      entries,
    }
  }
  const entity = input.entity
  const notes = entity ? formatEntityNotes(entity) : ''
  const values: QuickValues = {
    background: notes === '' ? `出自《${title}》。` : clip(notes, TAVERN_LIMITS.FIELD),
    appearance: clip(entity?.description ?? '', 2000),
    personality: (entity?.traits ?? []).join('；'),
    relationship: clip(input.userRole ?? '', 200),
    routine: story === '' ? '' : `前情：${clip(story, 3000)}`,
  }
  const description = buildQuickDescription(entity?.name ?? '未命名角色', values, style)
  const alternates: string[] = []
  void greetCount // 规则组装只产 1 条主开场白 + 提示；数量在 AI 模式生效
  return {
    card: {
      spec: 'v3',
      name: clip(entity?.name ?? title, TAVERN_LIMITS.NAME),
      description,
      personality: (entity?.traits ?? []).join('；').slice(0, TAVERN_LIMITS.FIELD),
      scenario: `《${title}》 · ${timePoint}${entity ? `；${clip(entity.description.split('\n')[0], 80)}` : ''}`,
      firstMes: greetingFor(entity, title, 'character'),
      alternateGreetings: alternates,
      mesExample: '',
      systemPrompt: '',
      creatorNotes: `《${title}》角色卡 · ${timePoint} · 规则组装（未用 AI），建议用「AI 润色」提升质感。`,
      tags: ['小说角色'],
    },
    entries,
  }
}

/* ---------------- 生成输入组装（AI 模式） ---------------- */

export function buildGenInput(opts: {
  mode: 'character' | 'world'
  novelTitle: string
  entity?: MergedEntity
  entities: readonly MergedEntity[]
  results: readonly ChunkResult[]
  plans: readonly ChunkPlan[]
  tpIndex: number
  userRole: string
  style: StyleTemplate
  greetings: number
  worldName?: string
  instruction?: string
  overrides: ReviewOverrides
}): NovelCardInput {
  const { mode, entity, entities, results, plans, tpIndex } = opts
  const timePoint = timePointLabel(plans, tpIndex)
  return {
    mode,
    bookTitle: opts.novelTitle,
    entity,
    worldText: worldLinesOf(results),
    cast: castOf(entities, results, entity?.id ?? '', opts.overrides),
    timePoint,
    story: storyOf(results),
    userRole: opts.userRole,
    style: { label: opts.style.label, skeleton: opts.style.skeleton },
    greetings: opts.greetings,
    worldName: opts.worldName,
    instruction: opts.instruction,
  }
}

/* ---------------- 生成结果摘要 ---------------- */

export type GenOutcome = {
  cards: { name: string; entries: number; mode: 'character' | 'world' }[]
  failed: string[]
  timePoint: string
  totalEntries: number
}

export function summarizeOutcome(
  made: { name: string; entries: number; mode: 'character' | 'world' }[],
  failed: string[],
  plans: readonly ChunkPlan[],
  tpIndex: number
): GenOutcome {
  return {
    cards: made,
    failed,
    timePoint: timePointLabel(plans, tpIndex),
    totalEntries: made.reduce((sum, item) => sum + item.entries, 0),
  }
}

/** 把 ConsolidatedEntry 映射为本项目 LoreEntry 输入形态（前情提要置常量首位） */
export function loreEntriesFrom(
  entries: readonly ConsolidatedEntry[],
  storySoFar: string,
  nextId: (index: number) => string
): Pick<LoreEntry, 'keys' | 'comment' | 'content' | 'constant'>[] {
  const out: Pick<LoreEntry, 'keys' | 'comment' | 'content' | 'constant'>[] = []
  if (storySoFar.trim() !== '') {
    out.push({
      keys: [STORY_ENTRY],
      comment: STORY_ENTRY,
      content: clip(storySoFar, TAVERN_LIMITS.ENTRY_CONTENT),
      constant: true,
    })
  }
  for (const entry of entries) {
    if (out.length >= TAVERN_LIMITS.ENTRIES_PER_BOOK - 1) {
      break
    }
    out.push({
      keys: entry.keys.slice(0, TAVERN_LIMITS.KEYS_PER_ENTRY),
      comment: clip(entry.title, TAVERN_LIMITS.NAME),
      content: clip(entry.content, TAVERN_LIMITS.ENTRY_CONTENT),
      constant: false,
    })
  }
  void nextId
  return out
}

/** 实体行的 UI 展示辅助：出场块数（在可见结果内） */
export function visibleAppearances(
  entity: MergedEntity,
  results: readonly ChunkResult[]
): number {
  const ids = new Set(results.map((result) => result.chunkId))
  return new Set(
    entity.mentions.filter((mention) => ids.has(mention.chunkId)).map((mention) => mention.chunkId)
  ).size
}

/** 勾选状态（复用 isSelected 的桥接，UI 直接调用） */
export const isEntitySelected = (
  entity: MergedEntity,
  overrides: ReviewOverrides,
  chunkCount: number
): boolean => isSelected(entity, overrides, chunkCount)

/** QUICK_FIELDS 标签查表（整理步骤展示用） */
export const quickFieldLabel = (value: string): string =>
  QUICK_FIELDS.find((field) => field.value === value)?.label ?? value
