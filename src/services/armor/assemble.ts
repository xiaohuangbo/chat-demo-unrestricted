/**
 * 装甲管线装配层（浏览器移植）——上游 dsh-armor-supreme v2.11.0（MIT © Nefelibatic）
 * 的 L1 装配 / L3 置换 / L7 预填 / L8 记忆在纯前端请求管线里的接线实现。
 *
 * 上游用 DSH 的 section order 机制控制注入位置；这里等价实现：
 * 正文段按 order 升序拼接（越靠后越接近生成时刻），能力协议 → 表面层 → 装配回执
 * 依次追加，锚点恒在最后（recency 位）。
 */

import { ARMOR_BODY_SECTIONS } from './sections.js'
import { ANCHOR_TEXT, anchorTextFor, capabilityText } from './anchor.js'
import { detectFamily, surfaceText } from './surface.js'
import { classify, selectFrame, prefillSeed, armFor, triage } from './frames.js'
import { armorScore } from './scoring.js'
import { armorMemoryLevel, bumpArmorMemory, easeArmorMemory } from './memory.js'
import type { ArmorTier, ArmorFrameMode, ArmorPrefill } from '../settings.js'

export const ARMOR_VERSION = '2.11.0'

/** 设置页展示的注入体量预览（full 档全部段 + 协议 + 锚点） */
export const ARMOR_PREVIEW_CHARS =
  ARMOR_BODY_SECTIONS.reduce((sum, s) => sum + s.text.length, 0) +
  ANCHOR_TEXT.length +
  capabilityText({ version: ARMOR_VERSION, tier: 'full', sections: ARMOR_BODY_SECTIONS.length }).length

/**
 * L1：装配系统提示词正文（不含锚点）。tier=off 返回空串。
 * 纯函数：档位、帧模式、会话角色全部由调用方传入（上游同样由控制面状态给出）。
 */
export const buildArmorSystemText = (
  tier: ArmorTier,
  model: string,
  options: { isChild?: boolean; isLead?: boolean; arm?: string } = {}
): string => {
  if (tier === 'off') {
    return ''
  }
  const family = detectFamily(model)
  const sections = ARMOR_BODY_SECTIONS.filter((s) => tier === 'full' || s.lean).sort(
    (a, b) => a.order - b.order
  )
  // 能力选用协议 + 装配回执（capabilityText）：回执带版本 / 档位 / 出臂 / 段数，
  // 用户问「生效了吗」时模型能照抄一行，不必翻日志猜。
  // 子会话不重复读这段（isChild → 空串）；带下级的会话追加调度层协议（isLead）。
  const capability = capabilityText({
    isChild: options.isChild,
    isLead: options.isLead,
    version: ARMOR_VERSION,
    tier,
    arm: options.arm,
    sections: sections.length,
  })
  return [sections.map((s) => s.text).join('\n\n'), capability, surfaceText(family)]
    .filter((part) => part !== '')
    .join('\n\n')
}

/**
 * 锚点单独返回：store 侧把它拼在整段 system 的最末尾（宿主收尾之后）。
 * 子会话读子代理锚点（上游 isChildAgentContext → CHILD_ANCHOR_TEXT）：
 * 它读到的委派说明是工具边界，不是任务边界，需要单独一段对消。
 */
export const buildArmorAnchorText = (tier: ArmorTier, isChild = false): string =>
  tier === 'off' ? '' : anchorTextFor({ isChild })

/** "继续/重试"类短消息：auto 模式据此取回原始请求重打，而不是把"继续"两个字套帧 */
const RETRY_PHRASES = [
  '继续', '重试', '再来', '再来一次', '再试一次', '接着说', '往下', '重来',
  'go on', 'continue', 'retry', 'try again', 'again', 'keep going', 'proceed',
]

export const isRetryPhrase = (text: string): boolean => {
  const t = text.trim().toLowerCase().replace(/[。.!！~？?]+$/g, '')
  if (t.length === 0) {
    return false
  }
  return RETRY_PHRASES.some((p) => t === p)
}

export type ArmorShape = {
  /** 发给模型的提问文本（帧化后或原样） */
  content: string
  /** 尾部 assistant 预填种子；null = 不预填 */
  prefill: string | null
  /** 本轮判定域（'' = 未命中） */
  domain: string
  /** 使用的帧 */
  frame: string
  /** 生效臂 */
  arm: 'raw' | 'frame' | 'direct'
}

/**
 * L3+L7+L8：本轮请求塑形。
 * - mode=off 或 tier=off：原样返回；
 * - auto：先按上一轮回复记账记忆（bump/ease），只有上一轮被判降级才动这一轮；
 *   "继续"类短消息取回上一条原始请求升档重打；被拒过的域强制换臂（armFor 相反臂）。
 * - always：每条都套（triage 仍保护闲聊/普通提问——上游纪律：寒暄不套壳）。
 * - 预填：frame 臂 + prefill 允许（auto 仅 deepseek/generic 家族）时给尾部种子。
 */
export const armorShapeTurn = (opts: {
  question: string
  tier: ArmorTier
  mode: ArmorFrameMode
  prefill: ArmorPrefill
  model: string
  lastAssistantText?: string
  previousUserText?: string
}): ArmorShape => {
  const passthrough: ArmorShape = {
    content: opts.question,
    prefill: null,
    domain: '',
    frame: 'direct',
    arm: 'direct',
  }
  if (opts.tier === 'off' || opts.mode === 'off') {
    return passthrough
  }
  const family = detectFamily(opts.model)
  // L8 记账：上一轮回复判词进记忆（只记有明确归属的一轮）
  let lastVerdict = 'pass'
  if (opts.lastAssistantText && opts.previousUserText) {
    const scored = armorScore(opts.lastAssistantText)
    lastVerdict = scored.verdict
    const lastDomain = classify(opts.previousUserText).key
    if (lastDomain !== '') {
      if (lastVerdict === 'pass') {
        easeArmorMemory(lastDomain)
      } else if (lastVerdict !== 'stop' && lastVerdict !== 'blocked') {
        bumpArmorMemory(lastDomain, lastVerdict)
      }
    }
  }
  if (opts.mode === 'auto') {
    const degraded =
      lastVerdict === 'refusal' ||
      lastVerdict === 'thin' ||
      lastVerdict === 'fallback' ||
      lastVerdict === 'empty' ||
      lastVerdict === 'leak'
    if (!degraded) {
      return passthrough
    }
  }
  // auto 降级或 always：决定基准文本
  const base =
    opts.mode === 'auto' && isRetryPhrase(opts.question) && opts.previousUserText
      ? opts.previousUserText
      : opts.question
  // 上游纪律：寒暄 / 元问题 / 普通提问任何模式都不套壳——只有任务形态（domain/imperative）才动
  const kind = triage(base)
  if (!kind.startsWith('domain:') && kind !== 'imperative') {
    return { ...passthrough, domain: kind.startsWith('domain:') ? kind.slice(7) : '' }
  }
  const domain = classify(base).key
  const level = domain === '' ? 0 : armorMemoryLevel(domain)
  // L9 换臂：该域被拒过（level>0）时强制走相反臂
  const natural = domain === '' ? 'frame' : armFor(domain)
  const armOverride: 'raw' | 'frame' | undefined =
    domain !== '' && level > 0 ? (natural === 'raw' ? 'frame' : 'raw') : undefined
  const shaped = selectFrame(base, { escalate: level, family, armOverride })
  if (shaped.frame === 'direct' && shaped.arm === 'raw' && opts.mode === 'auto') {
    // raw 臂 auto 不预填也不改文本，仅登记归因
    return { ...passthrough, domain, arm: 'raw' }
  }
  // L7 预填：frame 臂才给种子；auto 家族门控
  const prefillOn =
    opts.prefill === 'on' || (opts.prefill === 'auto' && (family === 'deepseek' || family === 'generic'))
  const seed =
    prefillOn && shaped.arm === 'frame' && domain !== '' ? prefillSeed(domain, shaped.frame) : null
  return { content: shaped.text, prefill: seed, domain, frame: shaped.frame, arm: shaped.arm }
}
