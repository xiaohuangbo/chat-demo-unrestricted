/**
 * 酒馆模式 · 新建/编辑角色卡的「随机起名 + 快速设定生成描述」（纯逻辑）。
 *
 * 依赖方向与 tavern/* 其它模块一致：只依赖 `types.ts` 的契约常量，
 * 不 import store / React / DOM；所有随机都走注入的 `rng`，缺省 `Math.random`，
 * 便于测试确定化（与 `macro.ts` 的随机指令同一口径）。
 *
 * ------------------------------------------------------------------
 * Adapted from rolecard-editor (MIT, Copyright (c) 2026 axxdllw)
 * https://github.com/axxdllw/rolecard-editor
 *   - 名字池（姓氏 / 女名 / 男名 + 组合与分隔规则）：src/core/card/names.ts
 *   - 烂俗名清单与判定（CLICHE_FULL / CLICHE_GIVEN / CLICHE_WESTERN）：同上
 *   - 快速设定栏目的中文名与一行提示、四种写法的渲染思路：
 *     src/core/card/profile.ts（renderYaml / renderXml / renderPlain / renderWpp、
 *     splitValues、yamlScalar、wppValue）与 src/core/card/create.ts（DESCRIPTION_TEMPLATES）
 * 名字池与清单属于 MIT 许可下的数据搬运，此处保留上述版权声明；
 * 本项目按自身契约做了裁剪与适配（风格收敛为四种、字段收敛为八个、输出裁剪到 TAVERN_LIMITS.FIELD）。
 * ------------------------------------------------------------------
 */

import { tavernTW } from '../../i18n/tavernTW.js'
import { TAVERN_LIMITS } from './types.js'

/* ============================================================
 * 一、随机起名（port: names.ts）
 * ============================================================ */

/** 起名风格：现代 / 古风 / 日式 / 西幻 */
export type NameStyle = 'modern' | 'classic' | 'japanese' | 'fantasy'

/** 下拉选项（中文标签）。源库另有「西幻（中文）」音译池，本项目契约只要四类，故裁剪未搬运。 */
export const NAME_STYLES: { value: NameStyle; label: string }[] = [
  { value: 'modern', label: '现代' },
  { value: 'classic', label: '古风' },
  { value: 'japanese', label: '日式' },
  { value: 'fantasy', label: '西幻' },
]

/** 组合一张名字所需的词库；`givenFirst` = 名在前（西式），`separator` 为姓名分隔符 */
type NameTable = {
  surnames: readonly string[]
  female: readonly string[]
  male: readonly string[]
  givenFirst?: boolean
  separator?: string
}

/** 空白分隔的词表 → 数组（port: names.ts 的 `words()`） */
const words = (text: string): string[] => text.trim().split(/\s+/)

/**
 * 词库搬运自 rolecard-editor `src/core/card/names.ts` 的 TABLES（MIT © axxdllw）。
 * 裁剪口径：modern 姓氏由 90 缩到 60，其余各表保持 30 条以上（每风格姓氏与名各自 ≥30）。
 * 键名映射：ancient → classic，western → fantasy。
 */
const TABLES: Record<NameStyle, NameTable> = {
  modern: {
    surnames: words(`
      王 李 张 刘 陈 杨 黄 赵 吴 周 徐 孙 马 朱 胡 郭 何 高 林 罗 郑 梁 谢 宋 唐 许 韩 冯 邓 曹
      彭 曾 田 董 潘 袁 蔡 蒋 余 于 杜 叶 程 魏 吕 丁 任 卢 姚 钟 姜 崔 谭 范 汪 廖 石 金 贾 夏`),
    female: words(`
      安然 晓彤 雨桐 可欣 佳怡 静怡 诗琪 欣然 一诺 乐瑶 梦洁 思雨 晓雯 心怡 婉婷 雪莹 舒涵 小满
      知夏 初晴 书瑶 悦宁 嘉禾 芳菲 秋月 美琳 丹妮 晓燕 佩玲 慧敏 文静 雅雯 春燕 丽华 若兰 彩云`),
    male: words(`
      浩然 子豪 宇轩 俊杰 博文 志强 建国 海涛 明哲 嘉树 一凡 天佑 宏宇 振华 立军 晓东 文博 鹏飞
      家豪 致远 卓然 弘毅 承泽 正阳 子健 国栋 少华 永康 德明 启航 冠宇 泽宇 建业 光明
      伟 涛 磊 斌 凯 杰 勇 刚 毅 昊 鑫 锋 坤 帆`),
  },
  classic: {
    surnames: words(`
      慕容 上官 欧阳 司马 南宫 东方 诸葛 独孤 令狐 宇文 长孙 公孙 皇甫 端木 尉迟 司徒 夏侯 闻人 钟离 百里
      萧 谢 裴 崔 卢 温 秦 楚 韩 叶 白 柳 云 薛 霍 卫 晏 骆 宁 应 祁 宋 燕 孟 杜 姬 殷 阮 岳 庄`),
    female: words(`
      婉卿 昭华 疏影 映雪 采薇 青黛 灵犀 月见 宛如 静姝 如玉 云裳 芷兰 惜春 拂衣 锦书 南枝 秋水
      落英 素素 寒烟 碧落 晚照 绛珠 红药 柔嘉 令仪 端容 淑慎 明月 小蛮 阿蘅 杳杳 蘅芜`),
    male: words(`
      长风 云舟 景行 明川 承影 修远 君迁 鹤年 青崖 千山 松年 远之 慎行 怀远 临渊 知节 守拙 怀安
      清和 季川 少卿 子渊 文渊 敬亭 无咎 不疑 允之 景和 昀 衡 骁 钧 策 恪 峤 珣`),
  },
  japanese: {
    surnames: words(`
      佐藤 铃木 高桥 田中 渡边 伊藤 山本 中村 小林 加藤 吉田 山田 佐佐木 松本 井上 木村 清水 山口 池田 桥本
      阿部 石川 前田 藤原 冈田 长谷川 白石 椎名 雪村 早乙女 神崎 风间 月岛 星野 樱井 水濑 黑泽 柊 七濑 久远`),
    female: words(`
      葵 结衣 阳菜 凛 美咲 樱 遥 小百合 爱理 真由 绫音 雫 枫 纱织 春香 由纪 优子 千夏 柚子 萌
      栞 光 杏 莉子 奈绪 美月 里奈 夏希 朱音 琴音`),
    male: words(`
      翔太 莲 大和 拓海 悠真 阳斗 苍 凉介 健太 直人 秀一 和也 隼人 恭平 浩二 雄一 晴 湊 诚 亮
      修 刚 圭介 慎吾 司 昴 一辉 优斗 奏太 新`),
  },
  fantasy: {
    givenFirst: true,
    separator: ' ',
    surnames: words(`
      Ashford Blackwood Carter Crane Delacroix Everhart Fairchild Grey Hale Hawthorne Holloway Kingsley
      Lancaster Lockwood Marlowe Mercer Montgomery Northwood Pembroke Quinn Ravenscroft Rosewood Sinclair
      Sterling Whitmore Winters Wren Ashworth Callahan Durand Fenwick Harrow Langley Moreau Ellsworth`),
    female: words(`
      Alice Clara Elena Evelyn Grace Iris Ivy Julia Lena Lily Mia Nora Olivia Rose Sophia Vera Violet
      Willow Hazel Adeline Beatrice Cecilia Daphne Eleanor Fiona Helena Isolde Lorelei Maren Ophelia
      Rosalind Margot Juniper Delphine`),
    male: words(`
      Adrian Alaric Arthur Cedric Cyrus Damian Edmund Felix Gideon Henry Julian Leon Magnus Nathaniel
      Oliver Orion Owen Roland Theodore Tristan Victor Wesley Rowan Caspian Dorian Everett Ambrose Basil
      Conrad Emeric Hugo Percival`),
  },
}

/**
 * 烂俗名清单：搬运自 rolecard-editor `names.ts` 的三张表（MIT © axxdllw）。
 * AI 写故事时特别爱用、已经烂大街的名字（顾景琛、林晚、Elara 之类）。
 * 语义与源库一致：只用于随机时避开与界面提醒，**不拦着**用户自己填。
 */
const BANNED_FULL = new Set(
  words(`
    顾景琛 陆景深 沈墨寒 顾北辰 陆北辰 傅司寒 霍霆琛 傅景深 顾言之 陆沉 江辞 沈砚 谢砚之 裴宴 顾晏 陆宴 江屿 周砚
    林晚 苏晚 沈清 苏念 林夕 温念 江晚 许念 顾念 宋知意 沈知意 林知夏 苏清欢 叶知秋 姜宁 温言 许诺`)
)
/** 中文名的「名」部分命中即算烂俗（如 沈砚舟 / 慕容北辰） */
const BANNED_GIVEN = new Set(
  words('景琛 北辰 墨寒 司寒 霆琛 景深 言之 砚之 知意 晚晴 清欢 晚吟 念念')
)
/** 西式名按 . · 空格切段后逐段比对（含音译中文写法） */
const BANNED_WESTERN = new Set(
  words(`
    Elara Lyra Kael Aria Seraphina Thorne Vance Voss Elias Silas Kaelen Aurelia Zara Nyx
    艾拉拉 莱拉 凯尔 艾莉亚 塞拉菲娜 索恩 万斯 沃斯 伊莱亚斯 塞拉斯 奥蕾莉亚 妮克丝`)
)

/** 展平的烂俗名清单（给界面做提示 / 给测试做穷举断言用） */
export const BANNED_NAMES: readonly string[] = [
  ...new Set([...BANNED_FULL, ...BANNED_GIVEN, ...BANNED_WESTERN]),
]

/** 池子缺失时的兜底名 */
export const FALLBACK_NAME = '未命名角色'

/** 名字是不是 AI 常用的烂大街名字（port: names.ts 的 isClicheName） */
export function isBannedName(name: string): boolean {
  const text = (typeof name === 'string' ? name : '').trim()
  if (!text) {
    return false
  }
  if (BANNED_FULL.has(text)) {
    return true
  }
  if (text.split(/[\s·・.]+/).some((part) => BANNED_WESTERN.has(part))) {
    return true
  }
  // 中文名：去掉一两个字的姓，看「名」是不是常见套路
  if (/^[一-龥]{2,4}$/.test(text)) {
    return BANNED_GIVEN.has(text.slice(1)) || (text.length === 4 && BANNED_GIVEN.has(text.slice(2)))
  }
  return false
}

/** 按词库规则拼一个完整名字（port: names.ts 的 givenFirst / separator 约定） */
function joinName(table: NameTable, surname: string, given: string): string {
  const sep = table.separator ?? ''
  return table.givenFirst ? `${given}${sep}${surname}` : `${surname}${sep}${given}`
}

function tableOf(style: NameStyle): NameTable | undefined {
  return Object.prototype.hasOwnProperty.call(TABLES, style) ? TABLES[style] : undefined
}

/** 候选池缓存（懒计算：姓名交叉组合只在第一次用到时生成） */
const poolCache = new Map<string, readonly string[]>()

/**
 * 某个风格的全部可选名字（姓氏 × 女名/男名 的组合，已剔除烂俗名）。
 * 界面做预览、测试做穷举都走这里；`rollName` 就是从这张表里掷骰。
 */
export function namePool(style: NameStyle): readonly string[] {
  const hit = poolCache.get(style)
  if (hit) {
    return hit
  }
  const table = tableOf(style)
  const out: string[] = []
  if (table && table.surnames.length > 0 && (table.female.length > 0 || table.male.length > 0)) {
    const seen = new Set<string>()
    for (const surname of table.surnames) {
      for (const given of [...table.female, ...table.male]) {
        const name = joinName(table, surname, given)
        if (seen.has(name) || isBannedName(name)) {
          continue
        }
        seen.add(name)
        out.push(name)
      }
    }
  }
  const frozen: readonly string[] = Object.freeze(out)
  poolCache.set(style, frozen)
  return frozen
}

/** 归一化随机源：非函数回退 Math.random；非数/越界由取值处夹取；抛异常按 0 处理 */
function normalizeRng(rng?: () => number): () => number {
  if (typeof rng !== 'function') {
    return Math.random
  }
  return () => {
    try {
      const value = Number(rng())
      return Number.isFinite(value) ? value : 0
    } catch {
      return 0
    }
  }
}

/** 在 [0, len) 内取索引：支持负数、>1、NaN（与 macro.ts 的掷骰夹取口径一致） */
function indexOf(len: number, roll: number): number {
  if (!(len > 0)) {
    return -1
  }
  let i = Math.floor(roll * len)
  if (!Number.isFinite(i)) {
    i = 0
  }
  i %= len
  return i < 0 ? i + len : i
}

/**
 * 随机起一个名字：从对应风格的池子里掷骰，池子在建表阶段已经避开烂俗名。
 * 找不到风格 / 池子为空时返回 {@link FALLBACK_NAME}。
 */
export function rollName(style: NameStyle, rng?: () => number): string {
  const pool = namePool(style)
  if (pool.length === 0) {
    return FALLBACK_NAME
  }
  const name = pool[indexOf(pool.length, normalizeRng(rng)())]
  return typeof name === 'string' && name ? name : FALLBACK_NAME
}

/* ============================================================
 * 二、快速设定 → 描述骨架（port: profile.ts / create.ts）
 * ============================================================ */

/** 快速设定栏目（源库 11 个 section 裁剪到酒馆模式常用的 8 个） */
export type QuickField =
  | 'appearance'
  | 'personality'
  | 'speech'
  | 'relationship'
  | 'outfit'
  | 'abilities'
  | 'routine'
  | 'background'

/** 栏目定义：中文标签 + 一行提示（label/hint 搬运自 profile.ts 的 section.label 与字段 placeholder） */
export const QUICK_FIELDS: { value: QuickField; label: string; hint: string }[] = [
  { value: 'appearance', label: '外貌', hint: '身形、头发、眼睛、肤色与特征（如泪痣、兽耳）' },
  { value: 'personality', label: '性格', hint: '先几个关键词，再写言行上怎么体现，越具体越好演' },
  { value: 'speech', label: '说话方式', hint: '语气、口癖、自称，例如：句尾爱加「的说」' },
  {
    value: 'relationship',
    label: '与 {{user}} 的关系',
    hint: '关系 + 态度，例如：青梅竹马，嘴上嫌弃但在意',
  },
  { value: 'outfit', label: '服装', hint: '常穿与配饰（白衬衫、斗篷、项链……）' },
  { value: 'abilities', label: '能力', hint: '擅长什么，顿号分隔：剑术、医术、占卜' },
  { value: 'routine', label: '日常作息', hint: '早上……；白天……；晚上……' },
  { value: 'background', label: '背景', hint: '出身、重要经历、现在的处境' },
]

/** 已填写的栏目值；未填 = 缺省或空串 */
export type QuickValues = Partial<Record<QuickField, string>>

/** 描述写法（对齐 profile.ts 的 ProfileFormat / create.ts 的 DESCRIPTION_TEMPLATES） */
export type DescriptionFormat = 'plain' | 'yaml' | 'wpp' | 'xml'

export const DESCRIPTION_FORMATS: { value: DescriptionFormat; label: string }[] = [
  { value: 'plain', label: '纯文本' },
  { value: 'yaml', label: 'YAML' },
  { value: 'wpp', label: 'W++' },
  { value: 'xml', label: 'XML 标签' },
]

/** YAML 键名：沿用源库 profile.ts 的 section.key 口径（含 {{user}} 宏） */
const YAML_KEYS: Record<QuickField, string> = {
  appearance: 'appearance',
  personality: 'personality',
  speech: 'speech_style',
  relationship: 'relationship_with_{{user}}',
  outfit: 'outfit',
  abilities: 'abilities',
  routine: 'daily_routine',
  background: 'background',
}

/** 适合写成 YAML 序列 / W++ 多值的栏目（源库 list: true 的对应项） */
const LIST_FIELDS = new Set<QuickField>(['abilities'])

/** 名字缺省时用宏占位，交给 macro.ts 在发送前渲染（源库模板同用 {{char}}） */
const CHAR_MACRO = '{{char}}'

/** 未填栏目的占位提示，如「（待补：外貌）」 */
function placeholderOf(label: string, tw: boolean): string {
  if (tw) {
    return `（待補：${label}）`
  }
  return `（待补：${label}）`
}

function labelOf(field: QuickField): string {
  const hit = QUICK_FIELDS.find((f) => f.value === field)
  return hit ? hit.label : field
}

function filledText(values: QuickValues, field: QuickField): string {
  const raw = values && values[field]
  return typeof raw === 'string' ? raw.trim() : ''
}

/** 把多行压成一行（port: profile.ts 的 wppValue 对 multiline 的处理） */
function inline(text: string): string {
  return text.replace(/\s*\n\s*/g, '；').trim()
}

/** 按顿号、逗号、分号、换行拆成多项（port: profile.ts 的 splitValues） */
function splitValues(text: string): string[] {
  return text
    .split(/[、,，;；\n]+/)
    .map((v) => v.trim())
    .filter(Boolean)
}

/** 卡片字段统一裁剪到 TAVERN_LIMITS.FIELD（与 chara.ts / store 落盘口径一致） */
function clampField(text: string): string {
  const limit = TAVERN_LIMITS.FIELD
  return text.length > limit ? text.slice(0, limit) : text
}

/* —— 纯文本：「名字，外貌：……；性格：……。」自然段落拼接 —— */

const FIELDS_TW = QUICK_FIELDS.map((field) => ({ ...field, label: tavernTW(field.label) }))

function renderPlain(head: string, values: QuickValues, tw: boolean): string {
  const parts = (tw ? FIELDS_TW : QUICK_FIELDS).map((f) => {
    const text = filledText(values, f.value)
    return `${f.label}：${text ? inline(text) : placeholderOf(f.label, tw)}`
  })
  return `${head}，${parts.join('；')}。`
}

/* —— YAML：key: value 行（port: profile.ts 的 yamlScalar / yamlField） —— */

/** 能安全写成 plain scalar 就直写，否则 JSON 引号兜底（YAML 是 JSON 的超集） */
const YAML_PLAIN = /^[^\s?:,[\]{}#&*!|>'"%@`-][^#]*$/
const YAML_RESERVED = /^(true|false|null|~|yes|no|on|off|[-+]?\d[\d._]*)$/i

function yamlScalar(text: string): string {
  if (!text) {
    return "''"
  }
  const ok =
    YAML_PLAIN.test(text) && !/:\s/.test(text) && !text.endsWith(':') && !YAML_RESERVED.test(text)
  return ok ? text : JSON.stringify(text)
}

function renderYaml(head: string, values: QuickValues, tw: boolean): string {
  const lines: string[] = [`name: ${yamlScalar(head)}`]
  for (const f of tw ? FIELDS_TW : QUICK_FIELDS) {
    const key = YAML_KEYS[f.value]
    const text = filledText(values, f.value)
    if (!text) {
      lines.push(`${key}: ${yamlScalar(placeholderOf(f.label, tw))}`)
      continue
    }
    if (LIST_FIELDS.has(f.value)) {
      const items = splitValues(text)
      lines.push(`${key}:`)
      if (items.length) {
        for (const item of items) {
          lines.push(`  - ${yamlScalar(item)}`)
        }
      } else {
        lines.push('  - ')
      }
    } else if (text.includes('\n')) {
      lines.push(`${key}: |`)
      for (const line of text.split('\n')) {
        lines.push(`  ${line}`)
      }
    } else {
      lines.push(`${key}: ${yamlScalar(text)}`)
    }
  }
  return `${lines.join('\n')}\n`
}

/* —— W++：紧凑属性写法（骨架按 [ Name ↔ 栏目 : {…} ] 方言，值内多值用 "a" + "b"） —— */

/** port: profile.ts 的 wppValue —— 引号包裹、内部双引号降级为单引号、多值用 + 连接 */
function wppValue(field: QuickField, text: string): string {
  const items = LIST_FIELDS.has(field) ? splitValues(text) : [inline(text)]
  const list = items.length ? items : ['']
  return list.map((v) => `"${v.replace(/"/g, "'")}"`).join(' + ')
}

function renderWpp(head: string, values: QuickValues, tw: boolean): string {
  const lines: string[] = [`[ ${head}`]
  for (const f of tw ? FIELDS_TW : QUICK_FIELDS) {
    const text = filledText(values, f.value)
    const body = text ? wppValue(f.value, text) : placeholderOf(f.label, tw)
    lines.push(`↔ ${f.label} : { ${body} }`)
  }
  lines.push(']')
  return `${lines.join('\n')}\n`
}

/* —— XML 标签：<外貌>…</外貌>，便于模型分段理解 —— */

function xmlEscape(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** 标签名要避开空白与 XML 保留字符，否则退回 ASCII 包标签 */
function wrapperTag(head: string): string {
  return /^[^\s<>&'"]+$/.test(head) ? head : 'character'
}

function renderXml(head: string, values: QuickValues, tw: boolean): string {
  const tag = wrapperTag(head)
  const lines: string[] = [`<${tag}>`, `<名字>${xmlEscape(head)}</名字>`]
  for (const f of tw ? FIELDS_TW : QUICK_FIELDS) {
    const text = filledText(values, f.value)
    const body = xmlEscape(text || placeholderOf(f.label, tw))
    lines.push(`<${f.label}>${body}</${f.label}>`)
  }
  lines.push(`</${tag}>`)
  return `${lines.join('\n')}\n`
}

/**
 * 按写法生成描述骨架。
 *
 * 口径：八个栏目固定出现在骨架里（这才叫「骨架」）——填了值的渲染成内容，
 * 没填的留占位提示「（待补：XX）」，界面收起快速设定时用户能一眼看到还缺什么；
 * 不会替用户编造设定。输出统一裁剪到 {@link TAVERN_LIMITS.FIELD}。
 *
 * @param name 角色名；空串时回退 `{{char}}` 宏
 * @param values 已填栏目（缺省/空串视为未填）
 * @param format 写法；未知值按纯文本处理
 */
export function buildQuickDescription(
  name: string,
  values: QuickValues,
  format: DescriptionFormat,
  locale = 'zh-CN'
): string {
  const head = (typeof name === 'string' ? name.trim() : '') || CHAR_MACRO
  const safeValues: QuickValues = values && typeof values === 'object' ? values : {}
  const body =
    format === 'yaml'
      ? renderYaml(head, safeValues, locale === 'zh-TW')
      : format === 'wpp'
        ? renderWpp(head, safeValues, locale === 'zh-TW')
        : format === 'xml'
          ? renderXml(head, safeValues, locale === 'zh-TW')
          : renderPlain(head, safeValues, locale === 'zh-TW')
  return clampField(body)
}

/**
 * 把生成的骨架并进已有描述：原文非空时**追加**为空行分隔的新段落（不覆盖、不改写原文）；
 * 原文为空时直接用生成结果。结果同样裁剪到 FIELD 上限。
 */
export function mergeIntoDescription(existing: string, generated: string): string {
  const before = (typeof existing === 'string' ? existing : '').replace(/\s+$/, '')
  const after = (typeof generated === 'string' ? generated : '').replace(/^\s+|\s+$/g, '')
  if (!after) {
    return before
  }
  if (!before) {
    return clampField(after)
  }
  return clampField(`${before}\n\n${after}`)
}

/** 界面一行摘要：已填栏目的中文名逗号连接；全空返回空串 */
export function quickFieldSummary(values: QuickValues): string {
  const safe: QuickValues = values && typeof values === 'object' ? values : {}
  const labels = QUICK_FIELDS.filter((f) => filledText(safe, f.value)).map((f) => f.label)
  return labels.join('，')
}

/** 校验并归一化风格 id（界面拿到存储里的脏值时用）；未知返回 undefined */
export function normalizeNameStyle(style: string): NameStyle | undefined {
  return NAME_STYLES.some((s) => s.value === style) ? (style as NameStyle) : undefined
}

/** 校验并归一化栏目 id；未知返回 undefined（避免把脏 key 写进描述） */
export function normalizeQuickField(field: string): QuickField | undefined {
  return QUICK_FIELDS.some((f) => f.value === field) ? (field as QuickField) : undefined
}

/** 取不到标签时的兜底（导出给界面渲染提示用） */
export function quickFieldLabel(field: QuickField): string {
  return labelOf(field)
}
