// 2.7.59 跨对话记忆：scope 过滤与相关性检索（纯内存，不触 IndexedDB）
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { test } from 'node:test'

const storage = new Map()
globalThis.localStorage = {
  getItem: (key) => storage.get(key) ?? null,
  setItem: (key, value) => storage.set(key, String(value)),
  removeItem: (key) => storage.delete(key),
  key: (i) => [...storage.keys()][i] ?? null,
  get length() { return storage.size },
}
globalThis.__API_ORIGIN__ = 'https://api.deepseek.com'
globalThis.window = {
  location: { origin: 'https://x.com', pathname: '/', search: '', hash: '' },
  history: { replaceState() {} },
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
}
const src = new URL('../src/', import.meta.url)
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(src.href) && specifier.startsWith('.') && specifier.endsWith('.js')) {
      const target = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL)
      if (existsSync(target)) {
        return next(target.href, context)
      }
    }
    return next(specifier, context)
  },
  load(url, context, next) {
    if ((url.endsWith('.txt') || url.endsWith('.md')) && url.startsWith(new URL('../', import.meta.url).href)) {
      return { format: 'module', shortCircuit: true, source: `export default ${JSON.stringify(readFileSync(new URL(url), 'utf8'))}` }
    }
    return next(url, context)
  },
})

const { buildCrossChatMemory } = await import('../src/services/chat/crossChatMemory.ts')

const mkSession = (id, title, qa) => {
  const messages = []
  qa.forEach(([u, a], i) => {
    messages.push({ id: `${id}-u${i}`, role: 'user', createdAt: i, content: u, parentId: null, selectedChildId: `${id}-a${i}`, files: [] })
    messages.push({ id: `${id}-a${i}`, role: 'assistant', createdAt: i, model: null, status: 'done', thinking: false, search: false, prefix: false, blocks: [{ type: 'text', text: a }], parentId: `${id}-u${i}` })
  })
  return { id, title, createdAt: 0, updatedAt: 100 + i0(id), messages, rootMessageId: messages[0]?.id ?? null }
}
function i0(id) { return id.charCodeAt(id.length - 1) }

const sessions = [
  mkSession('cur', '当前对话', [['现在问', '答']]),
  mkSession('coffee', '咖啡爱好', [['我喜欢喝手冲咖啡', '手冲风味丰富'], ['耶加雪菲怎么样', '明亮酸质']]),
  mkSession('rust', 'Rust 学习', [['所有权 borrow checker', '借用规则保证内存安全']]),
]
const sessionCache = Object.fromEntries(sessions.map((s) => [s.id, s]))
const summaries = sessions.map((s) => ({ id: s.id, title: s.title, createdAt: 0, updatedAt: s.updatedAt }))

test('scope=all：按相关性召回含关键词的历史会话，排除当前会话', async () => {
  const out = await buildCrossChatMemory({
    currentSessionId: 'cur',
    query: '手冲咖啡的酸质',
    sessions: summaries,
    sessionCache,
    maxSessions: 4,
    scope: 'all',
  })
  assert.ok(out.includes('咖啡爱好'), out.slice(0, 80))
  assert.ok(!out.includes('当前对话'))
})

test('scope=selected：仅召回勾选的互通会话，未勾选的即便相关也不注入', async () => {
  const out = await buildCrossChatMemory({
    currentSessionId: 'cur',
    query: '借用规则 borrow checker',
    sessions: summaries,
    sessionCache,
    maxSessions: 4,
    scope: 'selected',
    selectedSessionIds: ['coffee'],
  })
  assert.ok(!out.includes('Rust'), '未勾选的 rust 不应出现')
  // 只勾了 coffee，但 query 与 coffee 不相关 → selected 模式仍会兜底注入 coffee 近况
  assert.ok(out.includes('咖啡爱好') || out === '', out.slice(0, 60))
})

test('scope=selected 未勾选任何会话 → 空串（无候选）', async () => {
  const out = await buildCrossChatMemory({
    currentSessionId: 'cur',
    query: '随便聊聊',
    sessions: summaries,
    sessionCache,
    maxSessions: 4,
    scope: 'selected',
    selectedSessionIds: [],
  })
  assert.equal(out, '')
})

test('maxSessions<=0 直接不注入', async () => {
  const out = await buildCrossChatMemory({
    currentSessionId: 'cur',
    query: '手冲咖啡',
    sessions: summaries,
    sessionCache,
    maxSessions: 0,
    scope: 'all',
  })
  assert.equal(out, '')
})
