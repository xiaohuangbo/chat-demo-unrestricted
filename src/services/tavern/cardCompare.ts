/**
 * 角色卡版本对比（酒馆模式「改名与版本对比」，纯前端）。
 *
 * Adapted from rolecard-editor (MIT, Copyright (c) 2026 axxdllw)
 * https://github.com/axxdllw/rolecard-editor
 * —— 移植 src/core/card/compare.ts 的比较语义与 src/core/card/mirror.ts 的字段镜像思路：
 *  · 逐字段比较、带唯一 id 的对象数组按 id 配对、顺序变化单列一类（kind 'reordered'）；
 *  · 只有两边都存在且值不同的字段（kind 'changed'）能单独还原，
 *    新增 / 删除 / 重排只能整卡还原（源里同样的 isRestorable 口径）；
 *  · 中文标签表对应源里的 DATA_LABELS / ENTRY_LABELS。
 *
 * 按本项目 src/services/tavern/types.ts 契约做的适配与裁剪：
 *  · TavernCard 已拍平（没有 data 嵌套，也没有 mirror.ts 需要同步的顶层 V1 镜像字段），
 *    所以源的 describePath(card, JsonPath) 收敛为 describeField(key)；path 用扁平字符串
 *    （如 `name`、`alternateGreetings[2]`、`book.entries<id>`）表达，够用且 UI 可直接作 key。
 *  · 世界书在本项目里是独立 LoreBook（card.bookId 关联），不在卡内，
 *    因此书的比较单独成 compareBooks(a, b)；其 path 以 `book.` 前缀标识，
 *    restoreField 拿不到书对象，故这类改动一律不可单独还原。
 *  · 源返回完整 before/after 值；本模块面向 UI 直接渲染，before/after 统一截断为
 *    PREVIEW_CHARS（120）字符预览 + 省略号，完整值不返回（避免大字段撑爆列表）。
 *  · 源还比较 正则 / 酒馆助手脚本 / 扩展数据 / 多语言备注 等分组；本项目数据模型无这些字段，
 *    ChangeGroup 收敛为 角色字段 / 开场白 / 世界书 / 其他 四类。
 *  · 长度上限由持久化层 tavernStore.normalizeCardInput / normalizeBookInput 统一裁剪，
 *    本模块只读不写，不做截断。
 *
 * 纯函数模块：只有类型依赖（`import type`），无 DOM、无存储、无副作用。
 */

import type { LoreBook, LoreEntry, TavernCard } from './types.js'

/** 改动分组（UI 分节展示用；源里的 正则 / 脚本 / 扩展数据 分组本项目无对应字段） */
export type ChangeGroup = '角色字段' | '开场白' | '世界书' | '其他'

/** 改动类型：新增 / 删除 / 修改 / 重排 */
export type ChangeKind = 'added' | 'removed' | 'changed' | 'reordered'

/**
 * 一处改动。before / after 为截断后的字符串预览：
 * added 只有 after，removed 只有 before，reordered 两边都是顺序摘要。
 */
export type CardChange = {
  /** 扁平路径：`name` / `tags` / `firstMes` / `alternateGreetings[2]` / `book.entries<id>` */
  path: string
  /** 中文展示名，如「角色名」「备选开场白 2」「世界书 · 秧秧 · 关键词、内容」 */
  label: string
  group: ChangeGroup
  kind: ChangeKind
  before?: string
  after?: string
}

/** before / after 的预览长度上限（超出加省略号） */
const PREVIEW_CHARS = 120

/** 列表字段（标签、关键词）预览连接符 */
const LIST_JOIN = '、'
/** 顺序变化预览的分隔符 */
const ORDER_JOIN = ' ┃ '
/** 同一条目多字段合并预览的分隔符 */
const PART_JOIN = '；'

/** 分节固定顺序（formatChangeList 用） */
const GROUP_ORDER: readonly ChangeGroup[] = ['角色字段', '开场白', '世界书', '其他']

const KIND_TEXT: Record<ChangeKind, string> = {
  added: '新增',
  removed: '删除',
  changed: '修改',
  reordered: '顺序调整',
}

type FieldMeta = { label: string; group: ChangeGroup }

/**
 * 中文标签表：卡字段 + 开场白 + 世界书条目子字段 + 书级设置。
 * 未知键回退 { label: key, group: '其他' }，保证 UI 永不出现 undefined。
 * 注意 LoreBook.name 不走本表（会被读成「角色名」），见 BOOK_SETTING_LABELS。
 */
const FIELD_META: Record<string, FieldMeta> = {
  // —— 角色卡主体 ——
  name: { label: '角色名', group: '角色字段' },
  description: { label: '角色描述', group: '角色字段' },
  personality: { label: '性格', group: '角色字段' },
  scenario: { label: '场景', group: '角色字段' },
  mesExample: { label: '示例对话', group: '角色字段' },
  systemPrompt: { label: '系统提示词', group: '角色字段' },
  creatorNotes: { label: '创作者备注', group: '角色字段' },
  tags: { label: '标签', group: '角色字段' },
  avatar: { label: '头像', group: '角色字段' },
  // —— 开场白 ——
  firstMes: { label: '主开场白', group: '开场白' },
  alternateGreetings: { label: '备选开场白', group: '开场白' },
  greetingIndex: { label: '开场白索引', group: '开场白' },
  // —— 世界书条目子字段（LoreEntry）——
  keys: { label: '关键词', group: '世界书' },
  secondaryKeys: { label: '次要关键词', group: '世界书' },
  comment: { label: '备注名', group: '世界书' },
  content: { label: '内容', group: '世界书' },
  constant: { label: '常驻注入', group: '世界书' },
  selective: { label: '次要关键词生效', group: '世界书' },
  caseSensitive: { label: '区分大小写', group: '世界书' },
  wholeWord: { label: '整词匹配', group: '世界书' },
  useRegex: { label: '关键词按正则', group: '世界书' },
  order: { label: '注入顺序', group: '世界书' },
  depth: { label: '注入深度', group: '世界书' },
  position: { label: '注入位置', group: '世界书' },
  enabled: { label: '启用', group: '世界书' },
  probability: { label: '触发概率', group: '世界书' },
  group: { label: '包含组', group: '世界书' },
  groupWeight: { label: '组权重', group: '世界书' },
  sticky: { label: '黏性轮数', group: '世界书' },
  cooldown: { label: '冷却轮数', group: '世界书' },
  delay: { label: '延迟轮数', group: '世界书' },
  // —— 书级设置（LoreBook）——
  scanDepth: { label: '扫描深度', group: '世界书' },
  budgetTokens: { label: '注入预算', group: '世界书' },
  recursive: { label: '递归激活', group: '世界书' },
  // —— 卡元数据（不参与比较，仅供 describeField 覆盖）——
  id: { label: '卡片 ID', group: '其他' },
  spec: { label: '卡规范来源', group: '其他' },
  bookId: { label: '绑定世界书', group: '其他' },
  createdAt: { label: '创建时间', group: '其他' },
  updatedAt: { label: '更新时间', group: '其他' },
}

/** 书级设置：逐个取值（name 需要专用标签，避免与卡字段「角色名」撞名） */
const BOOK_SETTING_LABELS: Record<string, string> = {
  name: '世界书名称',
  scanDepth: '扫描深度',
  budgetTokens: '注入预算',
  recursive: '递归激活',
}

/** 卡的纯文本字段（全部为 string，可整字段还原）；firstMes 归「开场白」组 */
const CARD_TEXT_FIELDS = [
  'name',
  'description',
  'personality',
  'scenario',
  'mesExample',
  'systemPrompt',
  'creatorNotes',
  'avatar',
  'firstMes',
] as const

/** 卡文本字段键（用于 restoreField 的类型收窄） */
type CardTextField = (typeof CARD_TEXT_FIELDS)[number]

/** 世界书条目参与比较的子字段（除 id 外的全部实用字段） */
const ENTRY_FIELDS = [
  'keys',
  'secondaryKeys',
  'comment',
  'content',
  'constant',
  'selective',
  'caseSensitive',
  'wholeWord',
  'useRegex',
  'order',
  'depth',
  'position',
  'enabled',
  'probability',
  'group',
  'groupWeight',
  'sticky',
  'cooldown',
  'delay',
] as const

type EntryField = (typeof ENTRY_FIELDS)[number]

/** 可还原的备选开场白条目路径，如 alternateGreetings[3] */
const GREETING_ITEM_PATH = /^alternateGreetings\[(\d+)\]$/

/** 统一成可比较 / 可预览的字符串（数组整体一处；可选字段缺省按空串） */
function preview(value: unknown): string {
  let text: string
  if (value === null || value === undefined) {
    text = ''
  } else if (Array.isArray(value)) {
    text = value.join(LIST_JOIN)
  } else if (typeof value === 'string') {
    text = value
  } else {
    text = String(value)
  }
  return text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}…` : text
}

/** 字段中文标签与分组；未知键回退「原名 + 其他」 */
export function describeField(key: string): FieldMeta {
  const known = FIELD_META[key]
  if (known !== undefined) {
    return { label: known.label, group: known.group }
  }
  return { label: key, group: '其他' }
}

/** 可还原的路径判定：卡内标量 / 标签 / 索引 / 已存在的备选开场白条目 */
function isRestorablePath(path: string): boolean {
  if (path === 'tags' || path === 'greetingIndex') {
    return true
  }
  if ((CARD_TEXT_FIELDS as readonly string[]).includes(path)) {
    return true
  }
  return GREETING_ITEM_PATH.test(path)
}

/** 能单独还原的改动：两边都有、值不同，且落在角色卡自身字段上 */
export function isRestorable(change: CardChange): boolean {
  return change.kind === 'changed' && isRestorablePath(change.path)
}

/**
 * 把 snapshot 里的该字段值还原进 card 副本（不可变：返回新对象，不改入参）。
 * 不可还原（added / removed / reordered、世界书路径、越界索引）时原样返回 card，
 * 由调用方引导用户做整卡还原。
 */
export function restoreField(card: TavernCard, path: string, snapshot: TavernCard): TavernCard {
  const item = GREETING_ITEM_PATH.exec(path)
  if (item !== null) {
    const index = Number(item[1])
    const value = snapshot.alternateGreetings[index]
    const current = card.alternateGreetings
    if (typeof value !== 'string' || index >= current.length || current[index] === value) {
      return card
    }
    const alternateGreetings = [...current]
    alternateGreetings[index] = value
    return { ...card, alternateGreetings }
  }

  if (path === 'tags') {
    return { ...card, tags: [...snapshot.tags] }
  }

  if (path === 'greetingIndex') {
    if (snapshot.greetingIndex === undefined) {
      return card
    }
    return { ...card, greetingIndex: snapshot.greetingIndex }
  }

  if ((CARD_TEXT_FIELDS as readonly string[]).includes(path)) {
    const key = path as CardTextField
    if (card[key] === snapshot[key]) {
      return card
    }
    return { ...card, [key]: snapshot[key] }
  }

  return card
}

/** 集合相同（忽略顺序）——只在纯重排时单列一处，避免逐条 changed 刷屏 */
function sameBag(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) {
    return false
  }
  const counts = new Map<string, number>()
  for (const value of a) {
    counts.set(value, (counts.get(value) ?? 0) + 1)
  }
  for (const value of b) {
    const left = counts.get(value)
    if (left === undefined || left === 0) {
      return false
    }
    counts.set(value, left - 1)
  }
  return true
}

/** 比较两张卡（a = 原件 / 快照，b = 当前卡）；输出顺序固定，可直接渲染 */
type Localize = (label: string) => string
const identity: Localize = (label) => label

export function compareCards(a: TavernCard, b: TavernCard, ui: Localize = identity): CardChange[] {
  const changes: CardChange[] = []

  const push = (
    kind: ChangeKind,
    path: string,
    metaKey: string,
    label: string,
    before?: string,
    after?: string
  ): void => {
    const change: CardChange = { path, label: ui(label), group: describeField(metaKey).group, kind }
    if (before !== undefined) {
      change.before = before
    }
    if (after !== undefined) {
      change.after = after
    }
    changes.push(change)
  }

  // 1) 纯文本字段：值不等即一处改动
  for (const key of CARD_TEXT_FIELDS) {
    const before = a[key]
    const after = b[key]
    if (before !== after) {
      push('changed', key, key, describeField(key).label, preview(before), preview(after))
    }
  }

  // 2) 标签：基本类型数组整体算一处（源口径；顺序不同也算修改）
  const tagsBefore = a.tags.join(LIST_JOIN)
  const tagsAfter = b.tags.join(LIST_JOIN)
  if (tagsBefore !== tagsAfter) {
    push('changed', 'tags', 'tags', describeField('tags').label, preview(a.tags), preview(b.tags))
  }

  // 3) 开场白索引：可选字段，一边没有就是新增 / 删除（不可单独还原）
  const ga = a.greetingIndex
  const gb = b.greetingIndex
  if (ga === undefined && gb !== undefined) {
    push(
      'added',
      'greetingIndex',
      'greetingIndex',
      describeField('greetingIndex').label,
      undefined,
      preview(gb)
    )
  } else if (ga !== undefined && gb === undefined) {
    push(
      'removed',
      'greetingIndex',
      'greetingIndex',
      describeField('greetingIndex').label,
      preview(ga)
    )
  } else if (ga !== gb) {
    push(
      'changed',
      'greetingIndex',
      'greetingIndex',
      describeField('greetingIndex').label,
      preview(ga),
      preview(gb)
    )
  }

  // 4) 备选开场白：逐条比较（源里的 PER_ITEM_ARRAYS 语义）
  const gaList = a.alternateGreetings
  const gbList = b.alternateGreetings
  if (gaList.length !== gbList.length || gaList.some((value, i) => value !== gbList[i])) {
    if (sameBag(gaList, gbList)) {
      push(
        'reordered',
        'alternateGreetings',
        'alternateGreetings',
        describeField('alternateGreetings').label,
        preview(gaList.join(ORDER_JOIN)),
        preview(gbList.join(ORDER_JOIN))
      )
    } else {
      const common = Math.min(gaList.length, gbList.length)
      for (let i = 0; i < common; i++) {
        if (gaList[i] !== gbList[i]) {
          const path = `alternateGreetings[${i}]`
          push(
            'changed',
            path,
            'alternateGreetings',
            `${ui('备选开场白')} ${i + 1}`,
            preview(gaList[i]),
            preview(gbList[i])
          )
        }
      }
      for (let i = common; i < gaList.length; i++) {
        push(
          'removed',
          `alternateGreetings[${i}]`,
          'alternateGreetings',
          `${ui('备选开场白')} ${i + 1}`,
          preview(gaList[i])
        )
      }
      for (let i = common; i < gbList.length; i++) {
        push(
          'added',
          `alternateGreetings[${i}]`,
          'alternateGreetings',
          `${ui('备选开场白')} ${i + 1}`,
          undefined,
          preview(gbList[i])
        )
      }
    }
  }

  return changes
}

/** 条目展示名：备注名 → 关键词 → 序号（对齐源里的 itemName / entryTitle 优先级） */
function entryTitle(entry: LoreEntry, index: number, ui: Localize): string {
  const comment = entry.comment.trim()
  if (comment !== '') {
    return comment
  }
  const keys = entry.keys.join(LIST_JOIN).trim()
  if (keys !== '') {
    return keys
  }
  return `${ui('条目')} ${index + 1}`
}

/** 条目摘要：新增 / 删除时给出「这条是什么」 */
function entryDigest(entry: LoreEntry, ui: Localize): string {
  const parts: string[] = []
  if (entry.comment.trim() !== '') {
    parts.push(`${ui('备注名')}：${entry.comment}`)
  }
  if (entry.keys.length > 0) {
    parts.push(`${ui('关键词')}：${entry.keys.join(LIST_JOIN)}`)
  }
  parts.push(`${ui('内容')}：${entry.content}`)
  return preview(parts.join(PART_JOIN))
}

/** 条目子字段取值统一成可比较字符串（数组按 LIST_JOIN，缺省按空串） */
function entryFieldText(entry: LoreEntry, key: EntryField): string {
  const value = entry[key]
  if (Array.isArray(value)) {
    return value.join(LIST_JOIN)
  }
  if (value === undefined) {
    return ''
  }
  return String(value)
}

/** id → 下标；id 缺失或重复时返回 null，调用方退化为按下标配对 */
function indexById(entries: readonly LoreEntry[]): Map<string, number> | null {
  const map = new Map<string, number>()
  for (let i = 0; i < entries.length; i++) {
    const id = entries[i].id
    if (typeof id !== 'string' || id === '' || map.has(id)) {
      return null
    }
    map.set(id, i)
  }
  return map
}

function bookPath(entry: LoreEntry, index: number): string {
  return `book.entries[${entry.id !== '' ? entry.id : `#${index + 1}`}]`
}

/** 一条内容相同的条目（值类型不支持逐子字段还原，合并为一条 changed） */
function diffEntry(
  changes: CardChange[],
  entryA: LoreEntry,
  entryB: LoreEntry,
  index: number,
  ui: Localize
): void {
  const changedFields: EntryField[] = []
  for (const key of ENTRY_FIELDS) {
    if (entryFieldText(entryA, key) !== entryFieldText(entryB, key)) {
      changedFields.push(key)
    }
  }
  if (changedFields.length === 0) {
    return
  }
  const fieldLabels = changedFields.map((key) => ui(describeField(key).label)).join(LIST_JOIN)
  // 只有一个子字段变化时标签已在 label 里，预览不再重复前缀（避免「内容：「内容：…」」叠词）
  const part = (entry: LoreEntry, key: EntryField): string => {
    const value = preview(entryFieldText(entry, key))
    return changedFields.length > 1 ? `${ui(describeField(key).label)}：${value}` : value
  }
  const before = changedFields.map((key) => part(entryA, key)).join(PART_JOIN)
  const after = changedFields.map((key) => part(entryB, key)).join(PART_JOIN)
  changes.push({
    path: bookPath(entryA, index),
    label: `${ui('世界书')} · ${entryTitle(entryB, index, ui)} · ${fieldLabels}`,
    group: '世界书',
    kind: 'changed',
    before,
    after,
  })
}

/** 书级设置变化（name / scanDepth / budgetTokens / recursive） */
function diffBookSettings(changes: CardChange[], a: LoreBook, b: LoreBook, ui: Localize): void {
  const keys = ['name', 'scanDepth', 'budgetTokens', 'recursive'] as const
  for (const key of keys) {
    const before = a[key]
    const after = b[key]
    if (before !== after) {
      const label = BOOK_SETTING_LABELS[key] ?? key
      changes.push({
        path: `book.${key}`,
        label: `${ui('世界书设置')} · ${ui(label)}`,
        group: '世界书',
        kind: 'changed',
        before: preview(before),
        after: preview(after),
      })
    }
  }
}

/**
 * 比较两本世界书（按条目 id 对齐；条目内容变化合并成一条，label 形如
 * 「世界书 · 秧秧 · 关键词、内容」）。任一侧无书 → 整本新增 / 删除一处。
 */
export function compareBooks(
  a: LoreBook | null | undefined,
  b: LoreBook | null | undefined,
  ui: Localize = identity
): CardChange[] {
  const changes: CardChange[] = []
  const hasA = a !== null && a !== undefined
  const hasB = b !== null && b !== undefined

  if (!hasA && !hasB) {
    return changes
  }
  if (!hasA && b !== null && b !== undefined) {
    changes.push({
      path: 'book',
      label: `${ui('世界书')} · ${b.name.trim() === '' ? ui('未命名世界书') : b.name.trim()}`,
      group: '世界书',
      kind: 'added',
      after: preview(`整本新增（${b.entries.length} ${ui('条')}）`),
    })
    return changes
  }
  if (hasA && (b === null || b === undefined) && a !== null && a !== undefined) {
    changes.push({
      path: 'book',
      label: `${ui('世界书')} · ${a.name.trim() === '' ? ui('未命名世界书') : a.name.trim()}`,
      group: '世界书',
      kind: 'removed',
      before: preview(`${ui('整本删除')}（${a.entries.length} ${ui('条')}）`),
    })
    return changes
  }
  if (a === null || a === undefined || b === null || b === undefined) {
    return changes
  }

  diffBookSettings(changes, a, b, ui)

  const mapA = indexById(a.entries)
  const mapB = indexById(b.entries)
  const removed: CardChange[] = []
  const added: CardChange[] = []

  if (mapA === null || mapB === null) {
    // id 不唯一 / 缺失：退化为按下标配对（对齐源的 fallback 分支）
    const common = Math.min(a.entries.length, b.entries.length)
    for (let i = 0; i < common; i++) {
      diffEntry(changes, a.entries[i], b.entries[i], i, ui)
    }
    for (let i = common; i < a.entries.length; i++) {
      const entry = a.entries[i]
      removed.push({
        path: bookPath(entry, i),
        label: `${ui('世界书')} · ${entryTitle(entry, i, ui)}`,
        group: '世界书',
        kind: 'removed',
        before: entryDigest(entry, ui),
      })
    }
    for (let i = common; i < b.entries.length; i++) {
      const entry = b.entries[i]
      added.push({
        path: bookPath(entry, i),
        label: `${ui('世界书')} · ${entryTitle(entry, i, ui)}`,
        group: '世界书',
        kind: 'added',
        after: entryDigest(entry, ui),
      })
    }
    return changes.concat(removed, added)
  }

  for (let i = 0; i < a.entries.length; i++) {
    const entryA = a.entries[i]
    const j = mapB.get(entryA.id)
    if (j === undefined) {
      removed.push({
        path: bookPath(entryA, i),
        label: `${ui('世界书')} · ${entryTitle(entryA, i, ui)}`,
        group: '世界书',
        kind: 'removed',
        before: entryDigest(entryA, ui),
      })
    } else {
      diffEntry(changes, entryA, b.entries[j], i, ui)
    }
  }
  for (let j = 0; j < b.entries.length; j++) {
    const entryB = b.entries[j]
    if (!mapA.has(entryB.id)) {
      added.push({
        path: bookPath(entryB, j),
        label: `${ui('世界书')} · ${entryTitle(entryB, j, ui)}`,
        group: '世界书',
        kind: 'added',
        after: entryDigest(entryB, ui),
      })
    }
  }
  return changes.concat(removed, added)
}

/** 单行渲染：把预览里的换行压平，保证一条改动一行 */
function inline(value: string | undefined): string {
  const text = (value ?? '').replace(/\s*\n\s*/g, ' ').trim()
  return text === '' ? '（空）' : `「${text}」`
}

function renderChange(change: CardChange): string {
  const verb = KIND_TEXT[change.kind]
  if (change.kind === 'added') {
    return `- ${verb} · ${change.label}：${inline(change.after)}`
  }
  if (change.kind === 'removed') {
    return `- ${verb} · ${change.label}：${inline(change.before)}`
  }
  return `- ${verb} · ${change.label}：${inline(change.before)} → ${inline(change.after)}`
}

/**
 * 中文分节摘要（UI 直接展示）：首行总数，其后按固定分组顺序分节；
 * 空列表返回「无差异」。
 */
export function formatChangeList(changes: CardChange[]): string {
  if (changes.length === 0) {
    return '无差异'
  }
  const lines: string[] = [`共 ${changes.length} 处改动`]
  for (const group of GROUP_ORDER) {
    const items = changes.filter((change) => change.group === group)
    if (items.length === 0) {
      continue
    }
    lines.push('', `【${group}】`)
    for (const change of items) {
      lines.push(renderChange(change))
    }
  }
  return lines.join('\n')
}
