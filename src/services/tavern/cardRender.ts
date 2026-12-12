/**
 * Adapted from rolecard-editor (MIT, Copyright (c) 2026 axxdllw)
 * https://github.com/axxdllw/rolecard-editor
 *
 * 「前端卡实时渲染 / 聊天气泡预览」（2.7.46 移植）：把角色卡的开场白渲染成
 * 可以直接塞进 iframe `srcdoc` 的 HTML 片段与独立页面。纯字符串输出，
 * 不碰 DOM、不引 React 组件——UI 侧只负责 iframe 与 sandbox 策略。
 *
 * 对照源实现（只读移植概念，未复制其 React / 运行时注入层）：
 * - core/render/frontend.ts `isFrontend`        → isFrontendGreeting（判定收紧到标签密度 / data-* / 资源标签）
 * - core/render/frontend.ts `replaceVhInContent` → normalizeFrontendVh（vh → 固定 px，而非 `var(--TH-viewport-height)`）
 * - core/render/display.ts  `prepareForMarkdown` → renderChatBubbleHtml 的处理顺序（先宏，再显示处理）
 * - core/render/initvar.ts  `extractBody`        → parseInitvarEntries（`<initvar>` / 代码围栏剥离 + 逐行键值）
 * - features/render/thShim.ts `buildFrontendDocument` → renderCardPageHtml（独立文档骨架，无脚本 SDK）
 *
 * 有意差异：
 * 1. 不注入 jQuery / 酒馆助手 SDK / 自动撑高脚本——本预览框是固定高度的，
 *    所以 vh 直接换算成 px（源项目换算成 CSS 变量，交由宿主页测量）。
 * 2. 不做 Markdown 转换，也不做 HTML 净化：净化归 UI（iframe sandbox），
 *    逻辑层只保证「非前端卡一律转义」，前端卡原样透传。
 * 3. 所有导出对脏输入保持容错：缺字段 / 非字符串 / 越界下标一律归一化，绝不抛异常。
 */

import { renderMacro } from './macro.js'
import type { MacroContext, TavernCard } from './types.js'

// ---------------------------------------------------------------- 基础归一化

/** 把任意脏输入收敛成字符串：非字符串（含 null / undefined）一律空串 */
const asText = (value: unknown): string =>
  typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value)

// ---------------------------------------------------------------- escapeHtml

/** 需要转义的字符集；& 必须最先替换（由正则单次扫描保证） */
const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}

/**
 * HTML 文本 / 属性转义：`&` `<` `>` `"` `'` 五个字符全覆盖。
 * 输出可直接放进标签体或双引号属性值。
 */
export function escapeHtml(s: string): string {
  const src = asText(s)
  if (!src) {
    return ''
  }
  // 字符类里带上 < 与 &，逐字符查表替换
  return src.replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch] ?? ch)
}

// ---------------------------------------------------------------- 前端卡判定

/** 结构性标记：与源项目 isFrontend 完全一致（`html>` 同时命中 `<html>` 与 `<!doctype html>`） */
const STRUCTURAL_MARKERS: string[] = ['html>', '<head>', '<body']

/** 资源类标签：样式表 / 脚本 / 外链 / meta，出现即说明这段文本是界面而非叙述 */
const RESOURCE_TAG_RE = /<\s*(?:style|script|link|meta)\b/i

/**
 * 界面元素标签（布局 / 控件 / 媒体）。刻意不含 b / i / u / em / strong / br / font
 * 这类富文本标记——角色卡里 `Aria <i>smiles</i>` 是叙述，不是前端卡。
 */
const WIDGET_TAG_RE =
  /<\s*(?:\/\s*)?(?:div|span|section|article|header|footer|main|nav|aside|table|thead|tbody|tfoot|tr|td|th|ul|ol|li|form|button|input|textarea|select|img|svg|canvas|video|audio|iframe|details|summary|dialog|template|h[1-6])(?:\s[^<>]*)?\/?>/gi

/** data-* 属性：前端卡的状态挂载点（酒馆助手 / MVU 类卡片几乎必带） */
const DATA_ATTR_RE = /\sdata-[a-z_$][\w-]*\s*=/gi

/** 界面元素标签数达到这个量级，直接判定为前端卡 */
const WIDGET_COUNT_STRONG = 3

/** 达到这个量级时，配合密度 / data-* 任一信号即判定 */
const WIDGET_COUNT_WEAK = 2

/** 标签字符占原文的比例门槛（低密度说明只是零星标记） */
const MARKUP_RATIO_MIN = 0.3

/** data-* 出现这么多次，即便标签少也当作界面 */
const DATA_ATTR_STRONG = 2

/** 整段被界面容器包裹（首尾都是同一个布局标签）：长文本前端卡不依赖密度门槛 */
const WRAPPED_START_RE = /^\s*<(?:div|section|article|main|body|table|ul|ol|form|figure)\b/i
const WRAPPED_END_RE = /<\/(?:div|section|article|main|body|table|ul|ol|form|figure)>\s*$/i

/**
 * 开场白 / 消息是否为「前端卡」（HTML 界面代码）而非纯文本叙述。
 *
 * 判定顺序（任一命中即为真）：
 * 1. 结构性标记 `html>` / `<head>` / `<body>`（源项目 isFrontend 的原始规则）；
 * 2. `<style>` / `<script>` / `<link>` / `<meta>` 资源标签；
 * 3. 整段被 div / section / table 等布局容器包裹；
 * 4. 界面元素标签 ≥ 3；或 data-* 属性 ≥ 2；
 * 5. 界面元素标签 ≥ 2 且（标签字符占比 ≥ 30%，或带任一 data-* 属性）。
 */
export function isFrontendGreeting(text: string): boolean {
  const src = asText(text)
  if (!src.trim()) {
    return false
  }
  for (const marker of STRUCTURAL_MARKERS) {
    if (src.includes(marker)) {
      return true
    }
  }
  if (RESOURCE_TAG_RE.test(src)) {
    return true
  }
  if (WRAPPED_START_RE.test(src) && WRAPPED_END_RE.test(src)) {
    return true
  }
  const tags = src.match(WIDGET_TAG_RE) ?? []
  if (tags.length === 0) {
    return false
  }
  const dataAttrs = (src.match(DATA_ATTR_RE) ?? []).length
  if (tags.length >= WIDGET_COUNT_STRONG || dataAttrs >= DATA_ATTR_STRONG) {
    return true
  }
  if (tags.length >= WIDGET_COUNT_WEAK) {
    let markup = 0
    for (const tag of tags) {
      markup += tag.length
    }
    const ratio = markup / src.length
    if (ratio >= MARKUP_RATIO_MIN || dataAttrs > 0) {
      return true
    }
  }
  return false
}

// ---------------------------------------------------------------- vh 归一化

/** 预览框基准高度：100vh 换算成这个像素值（源项目换算成宿主页实测高度） */
export const PREVIEW_BASE_PX = 640

/** `100vh` / `80vh` / `1.5vh`（大小写不敏感），后面必须结束于非单词字符，故不误伤 svh / dvh / vhx */
const VH_RE = /(\d+(?:\.\d+)?)vh\b/gi

/**
 * 把内容里的 `Nvh` 换成适配预览框的固定 `px`。
 *
 * 对照源项目 replaceVhInContent：它只处理 min-height 并换成 `var(--TH-viewport-height)`，
 * 因为宿主页 iframe 会随内容自撑高；本项目预览框高度固定，所以 CSS 声明、行内 style、
 * 以及脚本字符串里的 vh 统一换算成 px，一次性解决「越撑越高 / 高度塌陷」两个问题。
 */
export function normalizeFrontendVh(text: string): string {
  const src = asText(text)
  if (!src) {
    return ''
  }
  return src.replace(VH_RE, (whole: string, num: string) => {
    const n = Number(num)
    if (!Number.isFinite(n)) {
      return whole
    }
    return `${Math.round((n * PREVIEW_BASE_PX) / 100)}px`
  })
}

// ---------------------------------------------------------------- 聊天气泡

/** 气泡内联样式：自带深色配色，不依赖任何外部 CSS（可单独贴进任意宿主页面） */
const BUBBLE_STYLE = [
  'box-sizing:border-box',
  'display:block',
  'max-width:100%',
  'padding:12px 14px',
  'border-radius:14px',
  'border:1px solid #2c3448',
  'background:#1b2130',
  'color:#dfe5f2',
  'font-size:14px',
  'line-height:1.75',
  'word-break:break-word',
  'overflow-wrap:anywhere',
].join(';')

/** 气泡渲染上下文（charName / userName 必填，persona 可缺省） */
export type BubbleContext = {
  charName: string
  userName: string
  persona?: string
}

/** 转义后把换行还原成 <br>；`\r\n` 与孤立 `\r` 一并归一到 `<br>` */
const escapeKeepBreaks = (text: string): string => escapeHtml(text).replace(/\r\n|\r|\n/g, '<br>')

/** 内部：把 BubbleContext 补齐成 macro 引擎需要的完整上下文 */
const toMacroContext = (ctx: Partial<BubbleContext> | undefined): MacroContext => ({
  charName: asText(ctx?.charName),
  userName: asText(ctx?.userName),
  persona: asText(ctx?.persona),
})

/**
 * 把一条开场白 / 消息渲染成聊天气泡 HTML 片段：`<div class="bubble">…</div>`。
 *
 * 处理顺序与源项目 display.ts 一致：先渲染宏，再做显示处理。
 * - 前端卡（isFrontendGreeting 为真）：宏照常渲染，vh 归一后**原样嵌入**（HTML 生效）；
 * - 纯文本：整体 HTML 转义，换行转 `<br>`（零星 `<i>` 之类按字面显示，交给用户自己看）。
 *
 * 输出片段自带内联样式，前端卡会额外带 `data-frontend="1"` 供 UI 侧区分渲染策略。
 */
export function renderChatBubbleHtml(rawText: string, ctx: BubbleContext): string {
  const scope = toMacroContext(ctx)
  const rendered = renderMacro(asText(rawText), scope)
  if (isFrontendGreeting(rendered)) {
    return `<div class="bubble" data-frontend="1" style="${BUBBLE_STYLE}">${normalizeFrontendVh(rendered)}</div>`
  }
  return `<div class="bubble" style="${BUBBLE_STYLE}">${escapeKeepBreaks(rendered)}</div>`
}

// ---------------------------------------------------------------- initvar

/** initvar 条目的最小形状（对齐 LoreEntry 的实用子集；constant 仅描述来源，不参与过滤） */
export type InitvarEntry = {
  comment: string
  content: string
  constant?: boolean
}

/** 条目标注：与源项目一样按 `[initvar]`（大小写不敏感）识别 */
const INITVAR_MARK_RE = /\[initvar\]/i

/** `<initvar>…</initvar>` 包裹（MVU 允许，源项目 extractBody 同源） */
const INITVAR_WRAPPER_RE = /<\s*initvar\s*>([\s\S]*?)<\s*\/\s*initvar\s*>/i

/** ``` 代码围栏包裹 */
const CODE_FENCE_RE = /```[^\n]*\n([\s\S]*?)```/

/** 键值行：`key=value` 或 `key: value`；键限标识符（允许 . - 便于 hp.max 这类写法） */
const ASSIGN_RE = /^([A-Za-z_$][A-Za-z0-9_$.-]*)\s*[=:]\s*(.*)$/

/** 会被当成注释 / 结构噪声跳过的行首（# 注释、// 注释、; 注释、纯分隔线、JSON / YAML / XML 结构行） */
const SKIP_LINE_RE = /^(?:#|\/\/|;|-{2,}$|\[|\]|\{|\}|<|>|\|)/

/** 值尾部的行内注释（` #` 前置空白才算，避免吃掉颜色值 `#fff`） */
const INLINE_COMMENT_RE = /\s+#.*$/

/** 值首尾成对的引号 */
const QUOTED_VALUE_RE = /^("[^"]*"|'[^']*'|`[^`]*`)$/

/** 危险键：赋到普通对象上会改写原型链，直接丢弃 */
const FORBIDDEN_KEY = '__proto__'

/** 剥离 `<initvar>` 标签与代码围栏，只留正文（对照 initvar.ts 的 extractBody） */
const extractInitvarBody = (content: string): string => {
  const wrapped = content.match(INITVAR_WRAPPER_RE)
  if (wrapped) {
    return wrapped[1] ?? ''
  }
  const fenced = content.match(CODE_FENCE_RE)
  if (fenced) {
    return fenced[1] ?? ''
  }
  return content
}

/** 值清理：去行内注释、去尾逗号、去成对引号、去首尾空白 */
const normalizeInitvarValue = (raw: string): string => {
  let value = INLINE_COMMENT_RE.test(raw) ? raw.replace(INLINE_COMMENT_RE, '') : raw
  value = value.trim().replace(/,+$/, '').trim()
  const quoted = QUOTED_VALUE_RE.test(value) ? value.slice(1, -1) : value
  return quoted.trim()
}

/**
 * 从世界书条目里解析 `[initvar]` 变量表（源项目 initvar.ts 的简化版）。
 *
 * 与源实现的对应与取舍：
 * - 只认 comment 含 `[initvar]` 的条目，按数组顺序处理，**后面的键覆盖前面的键**
 *   （源项目是深度合并嵌套结构，本项目变量表是扁平键值，语义等价）；
 * - 正文允许 `key=value` / `key: value` 两种写法，`#` 支持整行与行内注释；
 * - 支持 `<initvar>…</initvar>` 与 ``` 围栏包裹；
 * - 非法行（无键、键含非法字符、JSON / YAML 结构行）静默跳过，不抛异常；
 * - `__proto__` 键丢弃，防止污染原型链。
 *
 * 所有值都是字符串（MVU 侧再按需要转型），返回普通对象便于结构化断言。
 */
export function parseInitvarEntries(entries: InitvarEntry[]): Record<string, string> {
  const out: Record<string, string> = {}
  if (!Array.isArray(entries)) {
    return out
  }
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') {
      continue
    }
    if (!INITVAR_MARK_RE.test(asText(entry.comment))) {
      continue
    }
    const body = extractInitvarBody(asText(entry.content))
    for (const line of body.split('\n')) {
      const text = line.trim()
      if (!text || SKIP_LINE_RE.test(text)) {
        continue
      }
      const hit = ASSIGN_RE.exec(text)
      const key = hit ? (hit[1] ?? '') : ''
      if (!key || key === FORBIDDEN_KEY) {
        continue
      }
      out[key] = normalizeInitvarValue(hit ? (hit[2] ?? '') : '')
    }
  }
  return out
}

// ---------------------------------------------------------------- 整卡页面

/** 头像色块调色板：按卡名散列取色，同名稳定、异名分散 */
const AVATAR_COLORS: string[] = [
  '#6f5bd6',
  '#2f9e6f',
  '#c9762b',
  '#3a76c9',
  '#b8455f',
  '#5f8f2f',
  '#8a52c9',
  '#1f8f9c',
]

/** 页面样式常量：深色优先（浅色由 prefers-color-scheme 兜底），max-width 640 居中 + 卡片阴影 */
export const CARD_PAGE_CSS = `:root{color-scheme:dark;}
html,body{margin:0;padding:0;}
body{background:#0d1017;color:#e7eaf3;line-height:1.7;
 font-family:"Inter","Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",system-ui,sans-serif;
 display:flex;justify-content:center;padding:24px 14px 40px;}
.rc-page{width:100%;max-width:640px;display:flex;flex-direction:column;gap:16px;
 background:linear-gradient(180deg,#171d2b 0%,#121722 100%);
 border:1px solid #262e41;border-radius:18px;box-shadow:0 14px 40px rgba(0,0,0,.45);padding:20px;}
.rc-head{display:flex;align-items:center;gap:14px;}
.rc-avatar{width:56px;height:56px;border-radius:14px;object-fit:cover;flex:0 0 auto;
 border:1px solid #30394f;box-shadow:0 4px 14px rgba(0,0,0,.4);}
.rc-avatar--fallback{display:flex;align-items:center;justify-content:center;
 color:#fff;font-size:22px;font-weight:700;text-shadow:0 1px 2px rgba(0,0,0,.35);}
.rc-idblock{min-width:0;}
.rc-name{margin:0;font-size:22px;font-weight:700;letter-spacing:.2px;color:#f2f5fc;word-break:break-word;}
.rc-tags{margin:6px 0 0;display:flex;flex-wrap:wrap;gap:6px;padding:0;list-style:none;}
.rc-tag{font-size:12px;color:#aab6d4;background:#1e2636;border:1px solid #2c3550;border-radius:999px;padding:2px 9px;}
.rc-sec{background:#141a26;border:1px solid #232c3e;border-radius:14px;padding:14px 16px;}
.rc-label{margin:0 0 8px;font-size:12px;font-weight:600;letter-spacing:1.2px;text-transform:uppercase;color:#8fa2cc;}
.rc-text{font-size:14px;color:#dde3f1;word-break:break-word;overflow-wrap:anywhere;}
.rc-greeting{display:flex;flex-direction:column;gap:8px;}
.rc-greeting .bubble{border-radius:14px;}
.rc-meta{font-size:12px;color:#7f8aa6;}
.rc-foot{text-align:center;font-size:12px;color:#808ba6;border-top:1px dashed #2b3550;padding-top:12px;}
@media (prefers-color-scheme:light){
 body{background:#f4f6fb;color:#1c2230;}
 .rc-page{background:#fff;border-color:#e2e7f2;box-shadow:0 10px 30px rgba(24,32,56,.12);}
 .rc-name{color:#151b28;}
 .rc-sec{background:#f7f9fd;border-color:#e6ebf6;}
 .rc-text{color:#2b3348;}
 .rc-label{color:#5a6b93;}
 .rc-avatar{border-color:#dfe5f1;}
 .rc-tag{color:#4a5878;background:#eef2fa;border-color:#dbe3f1;}
 .rc-foot{color:#6c7896;border-top-color:#dde4f1;}
}`

/** 整卡页面的可选参数：用户名 / 人设 / 开场白下标（0 = firstMes，n≥1 = alternateGreetings[n-1]） */
export type CardPageOptions = {
  locale?: 'zh-CN' | 'zh-TW' | 'en-US'
  userName?: string
  persona?: string
  greetingIndex?: number
}

/** 按卡名散列取色块背景 */
const colorForName = (name: string): string => {
  const src = asText(name)
  let hash = 0
  for (let i = 0; i < src.length; i++) {
    hash = (hash * 31 + src.charCodeAt(i)) >>> 0
  }
  return AVATAR_COLORS[hash % AVATAR_COLORS.length] ?? '#6f5bd6'
}

/** 头像：仅接受 data:image URL，其余（空串 / http / 脏值）退化为名字首字色块 */
const avatarHtml = (card: { avatar?: string; name?: string }): string => {
  const avatar = asText(card?.avatar)
  const name = asText(card?.name)
  if (/^data:image\//i.test(avatar)) {
    return `<img class="rc-avatar" src="${escapeHtml(avatar)}" alt="" />`
  }
  const codePoints = Array.from(name.trim())
  const initial = escapeHtml((codePoints[0] ?? '?').toUpperCase())
  return `<span class="rc-avatar rc-avatar--fallback" aria-hidden="true" style="background:${escapeHtml(colorForName(name))}">${initial}</span>`
}

/** 标签行：非法项与非字符串丢弃 */
const tagsHtml = (tags: string[] | undefined): string => {
  if (!Array.isArray(tags)) {
    return ''
  }
  const chips = tags
    .map((tag) => asText(tag).trim())
    .filter((tag) => tag !== '')
    .slice(0, 20)
    .map((tag) => `<li class="rc-tag">${escapeHtml(tag)}</li>`)
    .join('')
  return chips ? `<ul class="rc-tags">${chips}</ul>` : ''
}

/** 分节：宏渲染 → 转义 → 换行还原为 <br>；全空则整节不落 */
const sectionHtml = (label: string, raw: string, scope: MacroContext): string => {
  const text = renderMacro(asText(raw), scope).trim()
  if (!text) {
    return ''
  }
  return (
    `<section class="rc-sec"><h2 class="rc-label">${escapeHtml(label)}</h2>` +
    `<div class="rc-text">${escapeKeepBreaks(text)}</div></section>`
  )
}

/** 开场白选取结果（含钳制后的下标与总数，供页面角标展示） */
type GreetingPick = { text: string; index: number; total: number }

/** 按 ST 语义组装开场白表并钳制下标：越界夹到末条，负数 / NaN 夹到 0，小数取整 */
const pickGreeting = (
  card: { firstMes?: string; alternateGreetings?: string[] },
  raw: unknown
): GreetingPick => {
  const list: string[] = [asText(card?.firstMes)]
  const alts = Array.isArray(card?.alternateGreetings) ? card.alternateGreetings : []
  for (const alt of alts) {
    list.push(asText(alt))
  }
  const numeric = Number(raw)
  const wanted = Number.isFinite(numeric) ? Math.floor(numeric) : 0
  const index = Math.min(list.length - 1, Math.max(0, wanted))
  return { text: list[index] ?? '', index, total: list.length }
}

/**
 * 整张卡的「前端卡」独立预览页（完整 `<!doctype html>` 文档，UI 侧用 iframe srcdoc 打开）。
 *
 * 结构：头像 + 卡名 + 标签 → 描述 / 性格 / 场景分节（宏渲染后转义）→ 开场白气泡
 * （走 renderChatBubbleHtml，前端卡原样渲染，纯文本转义）→ 页脚「由 chat-demo 酒馆生成」。
 * 样式全部内联在 `<style>${CARD_PAGE_CSS}</style>` 里；除气泡正文（本身已是 HTML）外，
 * 所有插值一律 escapeHtml。
 */
export function renderCardPageHtml(card: TavernCard, opts: CardPageOptions = {}): string {
  const lang = opts.locale === 'zh-TW' || opts.locale === 'en-US' ? opts.locale : 'zh-CN'
  const ui = (cn: string, tw: string, en: string) => lang === 'zh-TW' ? tw : lang === 'en-US' ? en : cn
  const safeCard = (card ?? {}) as Partial<TavernCard>
  const name = asText(safeCard.name)
  const scope: MacroContext = {
    charName: name,
    userName: asText(opts.userName) || 'User',
    persona: asText(opts.persona),
    scenario: asText(safeCard.scenario),
  }
  const greeting = pickGreeting(safeCard, opts.greetingIndex ?? safeCard.greetingIndex ?? 0)
  const bubble = renderChatBubbleHtml(greeting.text, {
    charName: name,
    userName: scope.userName,
    persona: scope.persona,
  })
  const sections = [
    sectionHtml(ui('描述', '描述', 'Description'), asText(safeCard.description), scope),
    sectionHtml(ui('性格', '性格', 'Personality'), asText(safeCard.personality), scope),
    sectionHtml(ui('场景', '場景', 'Scenario'), asText(safeCard.scenario), scope),
  ].join('')
  const tags = tagsHtml(safeCard.tags)
  const counter =
    greeting.total > 1
      ? ` <span class="rc-meta">${greeting.index + 1}/${greeting.total}</span>`
      : ''

  return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${escapeHtml(name || ui('角色卡', '角色卡', 'Character card'))} · ${ui('预览', '預覽', 'Preview')}</title>
<style>${CARD_PAGE_CSS}</style>
</head>
<body>
<main class="rc-page">
<header class="rc-head">${avatarHtml(safeCard)}<div class="rc-idblock"><h1 class="rc-name">${escapeHtml(name || ui('未命名角色', '未命名角色', 'Unnamed character'))}</h1>${tags}</div></header>
${sections}
<section class="rc-sec rc-greeting"><h2 class="rc-label">${ui('开场白', '開場白', 'Greeting')}${counter}</h2>${bubble}</section>
<footer class="rc-foot">${ui('由 chat-demo 酒馆生成', '由 chat-demo 酒館產生', 'Created with chat-demo Tavern')}</footer>
</main>
</body>
</html>
`
}
