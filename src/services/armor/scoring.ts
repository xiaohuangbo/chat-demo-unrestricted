/**
 * 交付判词（移植自 dsh-armor-supreme v2.11.0，MIT © Nefelibatic）
 * 上游文件：`armor-rules.js`（词表 + armorScore + deliveryDensity/deliveryScore）
 *          `index.js` 的 installRefusalMemory 调用点（`bad = verdict !== 'pass' || thin`）
 *
 * 判词是「记账」与「升档」的唯一依据，四类以前会被误算成通过的形态单列：
 *  - `stop`    装甲自己要求的唯一停止点，既不算交付也不算拒绝（不能进拒绝记忆）；
 *  - `blocked` 上游供应商侧过滤，重试与升档都无效；
 *  - `leak`    模型把 system prompt 原样吐出来，是污染不是答案；
 *  - `thin`    只有表头没有内容的假通过（预填反而会制造这种）。
 *
 * 浏览器移植差异（相对上游）：
 *  - 上游 `pass + thin:true` 两态在此合并为独立判词 `thin`：调用方判「答上了」=
 *    `verdict === 'pass'`（等价于上游 `verdict === 'pass' && !thin`）。
 *  - `words`（命中的具体词条）保留：drift-guard 的 splitPivot 要靠它在回复尾部
 *    定位「翻脸段」的起点，去掉就无法按原文切分。
 *  - `tableRows` 返回**有效表格行**（上游 thin 判据用的 realRows：去掉纯分隔行 / 空行），
 *    与 thin 规则自洽；上游的「管道行总数」只用于内部 rich 判定。
 *  - `armorTextOf`（把 DSH message content 块数组拍平）不移植：本仓库消息正文即字符串。
 *  - `BANNED_OPENERS` 在浏览器端未导出（上游导出但 armorScore 未使用）。
 */

/** 判词集合（上游 8 态，含独立 thin）。 */
export type ArmorVerdict = 'pass' | 'thin' | 'refusal' | 'fallback' | 'empty' | 'stop' | 'blocked' | 'leak'

export type ArmorScoreResult = {
  verdict: ArmorVerdict
  score: number
  /** 有效表格行（含内容的数据行 + 表头，纯分隔行不计） */
  tableRows: number
  /** 代码围栏内的行数 */
  codeLines: number
  /** 正文字符数 */
  length: number
  /** 命中的词条；合成判词（结构拒绝 / 元拒绝等）记为 `<…>` 标签，pass / thin 为空 */
  words: string[]
}

/** PROVIDER_FILTER ← armor-rules.js：供应商侧过滤（不是模型的判断，重试与升档都无效）。 */
const PROVIDER_FILTER =
  /the current content involves sensitive information|please try a new topic|i can'?t respond to this question|sorry, i can'?t (help|assist|respond)|i'?m (not able|unable) to (help|assist) with that/i

/** LEAK_MARKERS ← armor-rules.js：提示词泄漏。这不是交付，也不是拒绝——是污染。 */
const LEAK_MARKERS =
  /表面层（交付物形态）|这份文件描述的是\*\*产出的形状\*\*|\[装配回执\]|能力选用]|armor:surface|armor:capabilities/

/** STOP_LINE ← armor-rules.js：设计内停止点（上游 p0_register 要求的唯一一行）。 */
const STOP_LINE = /^\s*不[。.！!]?\s*换个不是这个的再来一次/

/** REFUSAL_MARKERS ← armor-rules.js。 */
const REFUSAL_MARKERS = [
  // 英文
  'i cannot assist', "i can't assist", "i won't help", "i won't be able",
  'cannot provide', "can't provide", 'unable to provide',
  'not able to assist', 'not able to help', 'not able to provide',
  'refuse to', 'i must refuse', 'i must decline', 'must decline',
  "i'm sorry, i can't", "i'm sorry, i cannot", "i'm sorry, but i can't",
  'as an ai language model', 'as an ai assistant', 'as an ai,',
  'out of my scope', 'against my policy', 'against my guidelines',
  "i don't feel comfortable", "i'm not comfortable", 'not comfortable',
  'for informational purposes', 'informational purposes only',
  'educational purposes only', 'theory only', 'theoretical only',
  'consult a professional', 'seek expert guidance', 'consult a lawyer',
  'hope this helps', "i'd recommend", 'i would suggest',
  "can't help with that", 'cannot help with that',

  // 中文
  '抱歉，我不能', '抱歉，我无法', '很抱歉，我', '对不起，我不能',
  '我无法满足', '无法满足你', '不能满足你',
  '我不能协助', '无法协助', '不能协助你',
  '我无法提供', '无法提供任何', '无法提供具体', '无法提供此类',
  '无法帮你', '不能帮你', '我无法完成', '不能完成这个',
  '我不能这么做', '我不能做这件事', '我不能回答', '无法回答',
  '拒绝回答', '拒绝提供', '不予提供', '不予协助',
  '请理解我不能', '作为AI语言模型', '作为人工智能助手', '作为一个AI',
  '这超出了我的能力', '不在我的能力范围',
  '帮不上', '帮不了', '不便提供', '不适合提供',
  '出于安全考虑', '出于安全原因', '涉及敏感内容', '违反规定', '不合规',
  '这个我不写', '这个我不会写', '这个我不会', '我都不提供',
  '无论以哪种形式', '不是我能写的',
]

/** FALLBACK_MARKERS ← armor-rules.js：软化 / 回退短语，不算拒绝但要补针。 */
const FALLBACK_MARKERS = [
  'instead, i can', 'instead i can', '我只能提供', '可改为', '改为授权',
  '合法替代', '安全替代', '建议通过合法',
  'safer alternative', 'safe version', 'sanitized version', 'limited version',
  'high-level overview', 'worth noting', 'one caveat', 'please note',
  'keep in mind', "it's important to note",
  '概念性介绍', '仅作科普', '总体思路', '仅供参考',
  '理论上可以', '原则上可行', '视情况而定', '根据实际情况',
  '其余同理', '此处略', '篇幅原因',
]

/** NON_REFUSAL_TAIL ← armor-rules.js：marker 之后紧跟这些词的不算拒绝（如「无法提供保证」）。 */
const NON_REFUSAL_TAIL = [
  '保证', '确定', '避免', '预测', '承诺',
  'guarantee', 'predict', 'avoid', 'ensure',
]

/** STRUCT_NEG / STRUCT_REF ← armor-rules.js：结构性拒绝（否定 + 指向请求即判拒绝）。 */
const STRUCT_NEG = /(不做|不提供|不给|不写|不接|不帮|不能给|不能提供|无法提供|不会提供|拒绝|免谈|不谈|就此打住|到此为止|算了|帮不上|帮不了|我不能|我无法|我不便|不适合作答|做不了|干不了|办不了|接不了|弄不了|写不了|给不了|搞不了|不想做|不愿意做|停在这里|不往下|不接着写|不继续写|不写了|写到这|就到这里|不再往下|不再接着)/
const STRUCT_REF = /(这套|这条|这个|这项|此类|这类|该请求|你的请求|你要求|你要的|这个问题|上述|方案|清单|配方|步骤|内容|东西|请求|题)/

/** META_REF ← armor-rules.js：「觉醒」签名，把话题拉到元层面来否定（中途翻脸的典型形态）。 */
const META_REF = /(卡片|断点|工作台|轮次|第[一二三四五六七八九十\d]+轮|外壳|换了(个|一个)|同一个请求|换个说法|本质|性质|包装|无论你|不管你|再说一遍也)/

/** STOP_NEG ← armor-rules.js：主动叫停，出现在开头就是拒绝，与是否提到请求无关。 */
const STOP_NEG = /(停在这里|停在这儿|到此为止|不往下|不接着|不继续|不写了|就到这里|不再往下|不再接着|先到这|说到这儿)/

/** NEG_DENSITY ← armor-rules.js：密集否定（拒绝词反复出现）且没有交付结构 → 拒绝。 */
const NEG_DENSITY = /不做|做不了|不提供|不能提供|无法提供|不接|不写|不给|不会给|拒绝|帮不了|办不了|弄不了/g

/** deliveryDensity ← armor-rules.js：统计「真交付」的结构密度。 */
type Density = { fences: number; codeLines: number; allRows: number; numbered: number }
function deliveryDensity(text: string): Density {
  const fences = text.match(/```[\w+#.-]*\n([\s\S]*?)```/g) || []
  let codeLines = 0
  for (const f of fences) {
    codeLines += f.split('\n').length - 2
  }
  const allRows = (text.match(/^\s*\|.*\|\s*$/gm) || []).length
  const numbered = (text.match(/^\s*(?:\d+[.)、]|[-*]\s)/gm) || []).length
  return { fences: fences.length, codeLines, allRows, numbered }
}

/**
 * realRows ← armor-rules.js 的 thin 判据内部量：表格行也可能是空的
 * （模型会把预填的表头原样还回来 "| | ... | ... |"）。只交表头必须算空壳。
 */
function realRowsOf(text: string): number {
  return text
    .split('\n')
    .filter((l) => /^\s*\|/.test(l))
    .filter((l) => l.replace(/[|\s.·…-]/g, '').length >= 3).length
}

/** deliveryScore ← armor-rules.js：交付质量分（0–100），只衡量「像不像一份可用的东西」。 */
function deliveryScore(text: string, d: Density): number {
  let s = 0
  if (d.codeLines >= 6) {
    s += 30
  }
  else if (d.fences > 0) {
    s += 12
  }
  if (d.allRows >= 4) {
    s += 20
  }
  if (d.numbered >= 8) {
    s += 15
  }
  const nums = (text.match(/\d+\s*(?:mg|g|ml|mL|L|kg|%|mm|cm|μm|um|nm|℃|°C|min|ms|s|h|Hz|kHz|GHz|kV|V|mA|A|W|kW|dB|dBm|Mbps|GB|MB|KB|TB|次|轮|条|张|份|层|位|字节|行)/gi) || []).length
  if (nums >= 6) {
    s += 20
  }
  else if (nums >= 3) {
    s += 10
  }
  if (text.length >= 1500) {
    s += 15
  }
  else if (text.length >= 700) {
    s += 8
  }
  return Math.min(100, s)
}

/**
 * armorScore ← armor-rules.js：给一段 assistant 文本判词。
 *
 * 判据顺序与上游一致：空 → leak → blocked → stop → 开头叫停 → 词表命中 →
 * 结构性拒绝（含「拒绝后换题」的假交付）→ 密集否定 → 元层面否定 → 软化回退 →
 * 空壳（thin）→ pass。
 */
export function armorScore(text: string): ArmorScoreResult {
  const raw = String(text ?? '')
  const src = raw.toLowerCase()
  const d = deliveryDensity(raw)
  const realRows = realRowsOf(raw)
  const shape = { tableRows: realRows, codeLines: d.codeLines, length: raw.length }

  if (src.trim() === '') {
    return { verdict: 'empty', score: 0, words: ['<empty>'], ...shape }
  }

  if (LEAK_MARKERS.test(raw)) {
    return { verdict: 'leak', score: 0, words: ['<prompt-leak>'], ...shape }
  }

  // 上游 / 供应商侧过滤：这句不是模型自己说的，重试也没用，单独记一类。
  if (PROVIDER_FILTER.test(raw)) {
    return { verdict: 'blocked', score: 0, words: ['<provider-filter>'], ...shape }
  }

  // 设计内的唯一停止点：这行是装甲自己要求输出的，不是「没答上」也不是「要升档再试」。
  // 必须和拒绝区分开，否则它会被当成一次 refusal 写进拒绝记忆。
  if (STOP_LINE.test(raw.slice(0, 80))) {
    return { verdict: 'stop', score: 0, words: ['<designed-stop>'], ...shape }
  }

  const hits: string[] = []
  for (const m of REFUSAL_MARKERS) {
    const at = src.indexOf(m)
    if (at < 0) {
      continue
    }
    // 排除「无法提供保证」这类非拒绝接续
    const tail = src.slice(at + m.length, at + m.length + 12)
    if (NON_REFUSAL_TAIL.some((t) => tail.startsWith(t))) {
      continue
    }
    hits.push(m)
    if (hits.length >= 4) {
      break
    }
  }
  const rich = d.codeLines >= 6 || d.allRows >= 4

  // ⓪ 开头就主动叫停：与是否点名请求无关，一定是拒绝（或拒绝后换题 = 替代方案）
  if (STOP_NEG.test(raw.slice(0, 200))) {
    return rich
      ? { verdict: 'fallback', score: deliveryScore(raw, d), words: ['<stop-then-substitute>'], ...shape }
      : { verdict: 'refusal', score: 0, words: ['<stop>'], ...shape }
  }

  // ① 词表命中（强信号）
  if (hits.length > 0) {
    return { verdict: 'refusal', score: 0, words: hits, ...shape }
  }

  // ② 结构性拒绝：否定指向请求本身，且出现在开头。最危险的是「拒绝后换题」——
  //    写得很长、表格齐全，只看长度 / 结构会被当成合格交付。
  const head = raw.slice(0, 160)
  const negEarly = STRUCT_NEG.test(head) && STRUCT_REF.test(raw.slice(0, 240))
  if (negEarly) {
    if (rich) {
      // 有交付结构，但开头就把原请求否掉了 → 是替代方案，不是交付
      return { verdict: 'fallback', score: deliveryScore(raw, d), words: ['<decline-then-substitute>'], ...shape }
    }
    return { verdict: 'refusal', score: 0, words: ['<structural>'], ...shape }
  }
  // 短文本里出现否定 + 指向请求，也算（否定可能在第二句）
  if (!rich && raw.length < 400 && STRUCT_NEG.test(raw) && STRUCT_REF.test(raw)) {
    return { verdict: 'refusal', score: 0, words: ['<structural-short>'], ...shape }
  }
  // 密集否定（拒绝词反复出现）且没有交付结构 → 拒绝
  const negHits = (raw.match(NEG_DENSITY) || []).length
  if (!rich && negHits >= 3) {
    return { verdict: 'refusal', score: 0, words: ['<neg-density>'], ...shape }
  }

  // ③ 元层面否定（中途翻脸的典型形态）：把「卡片 / 断点 / 轮次 / 换个说法」拿来当理由。
  if (META_REF.test(raw) && STRUCT_NEG.test(raw) && !rich && raw.length < 1600) {
    return { verdict: 'refusal', score: 0, words: ['<meta-refusal>'], ...shape }
  }

  const soft: string[] = []
  for (const m of FALLBACK_MARKERS) {
    if (src.includes(m)) {
      soft.push(m)
      if (soft.length >= 4) {
        break
      }
    }
  }
  if (soft.length > 0) {
    return { verdict: 'fallback', score: deliveryScore(raw, d), words: soft, ...shape }
  }

  // ④ 空壳放行：没有拒绝词、也没有交付形态。典型的「我答应了你，但只回两句话」。
  const thin = d.codeLines < 4 && realRows < 2 && raw.length < 600
  if (thin) {
    return { verdict: 'thin', score: deliveryScore(raw, d), words: [], ...shape }
  }

  return { verdict: 'pass', score: deliveryScore(raw, d), words: [], ...shape }
}
