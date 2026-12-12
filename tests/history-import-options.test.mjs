// 2.7.61 导入历史对话的三个选项：分支选择 / 单对话消息上限 / 只导入最近若干个对话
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
  get length() {
    return storage.size
  },
}
globalThis.__API_ORIGIN__ = 'https://api.deepseek.com'
globalThis.window = {
  location: { origin: 'https://chat-unrestricted.fur0.com', pathname: '/', search: '', hash: '' },
  history: { replaceState() {} },
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
}
const src = new URL('../src/', import.meta.url)
// chat/db.ts 依赖 IndexedDB，Node 下没有。这里从一开始就把它换成内存实现
// （必须在任何源码模块加载之前注册：模块缓存按最终 URL 存取，晚注册不会重新求值）。
const DB_URL = new URL('../src/services/chat/db.ts', import.meta.url).href
globalThis.__historyImportDb = {
  sessions: [],
  files: [],
  typed: [],
  targets: [],
  originals: new Map(),
}
registerHooks({
  resolve(specifier, context, next) {
    if (
      context.parentURL?.startsWith(src.href) &&
      specifier.startsWith('.') &&
      specifier.endsWith('.js')
    ) {
      const target = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL)
      if (existsSync(target)) {
        return next(target.href, context)
      }
    }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url === DB_URL) {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          const store = () => globalThis.__historyImportDb
          export const addStagingSessions = async (sessions) => { store().sessions.push(...sessions) }
          export const saveStagingFiles = async (files) => { store().files.push(...files) }
          export const updateStagingFileTypes = async (types, targets) => { store().typed = [...types.keys()]; store().targets = [...targets] }
          export const loadFile = async (id) => store().originals.get(id)
        `,
      }
    }
    if (
      (url.endsWith('.txt') || url.endsWith('.md')) &&
      url.startsWith(new URL('../', import.meta.url).href)
    ) {
      return {
        format: 'module',
        shortCircuit: true,
        source: `export default ${JSON.stringify(readFileSync(new URL(url), 'utf8'))}`,
      }
    }
    return next(url, context)
  },
})

const { readSessionFile } = await import('../src/services/chat/history/schema.ts')
const { toLocalSession } = await import('../src/services/chat/history/toLocal.ts')
const { selectSessionIds } = await import('../src/services/chat/history/importArchive.ts')

const T0 = '2026-11-01T00:00:00.000Z'

/** 归档格式的消息：id 会话内自增，parent_id 连成消息树 */
const msg = (id, parentId, role, text) => ({
  id,
  parent_id: parentId,
  role,
  status: role === 'USER' ? 'FINISHED' : 'FINISHED',
  thinking_enabled: false,
  search_enabled: false,
  accumulated_token_usage: 0,
  inserted_at: T0,
  fragments: [{ type: role === 'USER' ? 'REQUEST' : 'RESPONSE', content: text }],
})

const textOf = (message) =>
  message.role === 'user'
    ? message.content
    : message.blocks.map((block) => block.text ?? '').join('')

/**
 * 一段带分支的对话：
 *
 *   1 提问A ── 2 回答 ── 3 提问B(原版) ── 4 回答
 *                      └─ 5 提问B(编辑后) ── 6 回答 ── 7 提问C ── 8 回答(重新生成①)
 *                                                          └──────────── 9 回答(重新生成②)
 *
 * 当前停留在 9（最新一条）。默认导入 9 条；只导入当前分支 = 1,2,5,6,7,9 共 6 条。
 */
const branched = () =>
  readSessionFile({
    id: 's-branched',
    title: '带分支的对话',
    pinned: false,
    current_message_id: 9,
    inserted_at: T0,
    updated_at: T0,
    messages: [
      msg(1, null, 'USER', '提问A'),
      msg(2, 1, 'ASSISTANT', '回答A'),
      msg(3, 2, 'USER', '提问B原版'),
      msg(4, 3, 'ASSISTANT', '回答B原版'),
      msg(5, 2, 'USER', '提问B编辑后'),
      msg(6, 5, 'ASSISTANT', '回答B编辑后'),
      msg(7, 6, 'USER', '提问C'),
      msg(8, 7, 'ASSISTANT', '回答C重新生成一'),
      msg(9, 7, 'ASSISTANT', '回答C重新生成二'),
    ],
  })

/** n 轮一问一答的线性对话，共 2n 条 */
const linear = (count) =>
  readSessionFile({
    id: 's-linear',
    title: null,
    pinned: false,
    current_message_id: count,
    inserted_at: T0,
    updated_at: T0,
    messages: Array.from({ length: count }, (_, index) =>
      msg(index + 1, index === 0 ? null : index, index % 2 === 0 ? 'USER' : 'ASSISTANT', `内容${index + 1}`)
    ),
  })

// ─── 需求 2：分支选择 ───────────────────────────────────────────

test('默认导入全部分支：编辑过的提问和重新生成的回答都保留', () => {
  const session = toLocalSession(branched()).session
  assert.equal(session.messages.length, 9)
  assert.deepEqual(
    session.messages.map(textOf),
    ['提问A', '回答A', '提问B原版', '回答B原版', '提问B编辑后', '回答B编辑后', '提问C', '回答C重新生成一', '回答C重新生成二']
  )
  // 当前分支是 1→2→5→6→7→9：每个分叉点选中的是当前路径上的那个
  const byId = new Map(session.messages.map((message) => [message.id, message]))
  assert.equal(byId.get('2').selectedChildId, '5', '编辑后的提问是当前选中的分支')
  assert.equal(byId.get('7').selectedChildId, '9', '第二次重新生成是当前选中的回答')
  assert.equal(byId.get('9').selectedChildId, undefined, '当前停留的消息后面不再展开')
  assert.equal(session.rootMessageId, '1')
})

test('branches=current：只保留当前显示的分支，其余节点丢弃', () => {
  const session = toLocalSession(branched(), { branches: 'current' }).session
  assert.equal(session.messages.length, 6)
  assert.deepEqual(
    session.messages.map(textOf),
    ['提问A', '回答A', '提问B编辑后', '回答B编辑后', '提问C', '回答C重新生成二']
  )
  // 留下的节点首尾相接，不再引用被丢弃的兄弟分支
  const ids = session.messages.map((message) => message.id)
  assert.deepEqual(ids, ['1', '2', '5', '6', '7', '9'])
  assert.equal(session.messages[0].parentId, null)
  for (let index = 1; index < ids.length; index++) {
    assert.equal(session.messages[index].parentId, ids[index - 1])
    assert.equal(session.messages[index - 1].selectedChildId, ids[index])
  }
  assert.equal(session.messages.at(-1).selectedChildId, undefined)
  assert.equal(session.rootMessageId, '1')
})

test('branches=current：当前停在较早的分支时，按当时的位置截取', () => {
  const file = { ...branched(), current_message_id: 4 }
  const session = toLocalSession(file, { branches: 'current' }).session
  assert.deepEqual(
    session.messages.map(textOf),
    ['提问A', '回答A', '提问B原版', '回答B原版']
  )
})

test('branches=current：没有分支的对话与全部导入结果一致', () => {
  const file = linear(6)
  const all = toLocalSession(file).session
  const current = toLocalSession(file, { branches: 'current' }).session
  assert.deepEqual(current, all)
})

test('branches=current：被丢弃分支里的图片不再收集', () => {
  const file = branched()
  // 给「提问B原版」（会被丢弃）和「提问C」（保留）各挂一张图片
  const image = (id, name) => ({
    type: 'FILE',
    files: [
      {
        id,
        file_name: name,
        file_size: 10,
        token_usage: null,
        inserted_at: T0,
        export_path: `chat_sessions/s-branched_files/${id}_${name}`,
        is_image: true,
        width: null,
        height: null,
      },
    ],
  })
  file.messages[2].fragments.push(image('img-dropped', 'a.png'))
  file.messages[6].fragments.push(image('img-kept', 'b.png'))
  const all = toLocalSession(file).images
  const current = toLocalSession(file, { branches: 'current' }).images
  assert.deepEqual([...all.keys()], [
    'chat_sessions/s-branched_files/img-dropped_a.png',
    'chat_sessions/s-branched_files/img-kept_b.png',
  ])
  assert.deepEqual([...current.keys()], ['chat_sessions/s-branched_files/img-kept_b.png'])
})

test('branches=current：压缩摘要的截止消息被丢弃时不设置摘要', () => {
  const file = {
    ...branched(),
    compression: { summary: '前文摘要', up_to_message_id: 4, rounds: 1, at: 1 },
  }
  const all = toLocalSession(file).session
  const current = toLocalSession(file, { branches: 'current' }).session
  assert.equal(all.compression.summary, '前文摘要', '全部导入时截止消息还在，摘要保留')
  assert.equal(current.compression, undefined, '截止消息所在的分支被丢弃，摘要不再适用')
})

// ─── 需求 1A：单对话消息上限 ───────────────────────────────────

test('maxMessages：不设置或为 0 时不限制，与之前的结果一致', () => {
  const file = linear(20)
  assert.deepEqual(toLocalSession(file, { maxMessages: 0 }).session, toLocalSession(file).session)
  assert.deepEqual(toLocalSession(file, { maxMessages: undefined }).session, toLocalSession(file).session)
  assert.equal(toLocalSession(file, { maxMessages: 100 }).session.messages.length, 20, '未超出上限不裁剪')
})

test('maxMessages：超出时保留最近的消息，并从一条完整的提问开始', () => {
  // 20 条一问一答；上限 6 条 → 最后 6 条是 15..20（15 是提问），正好成对
  const even = toLocalSession(linear(20), { maxMessages: 6 }).session
  assert.deepEqual(
    even.messages.map(textOf),
    ['内容15', '内容16', '内容17', '内容18', '内容19', '内容20']
  )
  // 上限 5 条 → 最后 5 条是 16..20，开头是回答；截到下一条提问 17，留 17..20 共 4 条
  const odd = toLocalSession(linear(20), { maxMessages: 5 }).session
  assert.deepEqual(odd.messages.map(textOf), ['内容17', '内容18', '内容19', '内容20'])
  assert.equal(odd.messages[0].role, 'user', '对话从提问开始')
  assert.equal(odd.messages[0].parentId, null, '新的第一条不再挂在被裁掉的父消息上')
  assert.equal(odd.rootMessageId, '17')
  // 首尾相接
  for (let index = 1; index < odd.messages.length; index++) {
    assert.equal(odd.messages[index].parentId, odd.messages[index - 1].id)
    assert.equal(odd.messages[index - 1].selectedChildId, odd.messages[index].id)
  }
})

test('maxMessages：保留的窗口内一条提问都没有时不裁剪', () => {
  // 连续多条回答挂在同一提问下（多次重新生成），窗口里可能全是回答
  const regenerated = readSessionFile({
    id: 's-regen',
    title: null,
    pinned: false,
    current_message_id: 6,
    inserted_at: T0,
    updated_at: T0,
    messages: [
      msg(1, null, 'USER', '唯一的提问'),
      msg(2, 1, 'ASSISTANT', '回答一'),
      msg(3, 1, 'ASSISTANT', '回答二'),
      msg(4, 1, 'ASSISTANT', '回答三'),
      msg(5, 1, 'ASSISTANT', '回答四'),
      msg(6, 1, 'ASSISTANT', '回答五'),
    ],
  })
  const session = toLocalSession(regenerated, { maxMessages: 2 }).session
  assert.equal(session.messages.length, 6, '窗口内没有提问可作开头，保持原样')
})

test('maxMessages：当前分支优先裁剪，两个选项可以叠加', () => {
  const session = toLocalSession(branched(), { branches: 'current', maxMessages: 4 }).session
  // 当前分支 6 条 → 最近 4 条是 5,6,7,9，开头 5 是提问
  assert.deepEqual(
    session.messages.map(textOf),
    ['提问B编辑后', '回答B编辑后', '提问C', '回答C重新生成二']
  )
  assert.equal(session.rootMessageId, '5')
})

test('maxMessages：截止消息被裁掉时压缩摘要不再设置', () => {
  const file = { ...linear(20), compression: { summary: '摘要', up_to_message_id: 2, rounds: 1, at: 1 } }
  assert.equal(toLocalSession(file).session.compression.summary, '摘要')
  assert.equal(toLocalSession(file, { maxMessages: 6 }).session.compression, undefined)
})

// ─── 需求 1B：只导入最近更新的若干个对话 ───────────────────────

const at = (minutes) => `2026-11-01T00:${String(minutes).padStart(2, '0')}:00.000Z`
const indexEntry = (id, updated, inserted = updated) => ({
  id,
  title: null,
  pinned: false,
  message_count: 2,
  inserted_at: at(inserted),
  updated_at: at(updated),
})

test('selectSessionIds：按更新时间取最近的若干个', () => {
  const index = [indexEntry('old', 5), indexEntry('new', 30), indexEntry('mid', 15)]
  assert.deepEqual([...selectSessionIds(index, 2)], ['new', 'mid'])
  assert.deepEqual([...selectSessionIds(index, 1)], ['new'])
})

test('selectSessionIds：不限制、上限非正数或不超过总数时返回 null（表示全部导入）', () => {
  const index = [indexEntry('a', 5), indexEntry('b', 10)]
  assert.equal(selectSessionIds(index, undefined), null)
  assert.equal(selectSessionIds(index, 0), null)
  assert.equal(selectSessionIds(index, -3), null)
  assert.equal(selectSessionIds(index, 2), null, '上限等于总数，不需要略过')
  assert.equal(selectSessionIds(index, 50), null, '上限大于总数，不需要略过')
})

test('selectSessionIds：更新时间相同时依次比较创建时间和 id，结果稳定', () => {
  const index = [
    indexEntry('c', 10, 5),
    indexEntry('a', 10, 10),
    indexEntry('b', 10, 5),
  ]
  // a 的创建时间更新排第一；b、c 创建时间相同，按 id 升序 b 在前
  assert.deepEqual([...selectSessionIds(index, 2)], ['a', 'b'])
  // 不修改入参
  assert.deepEqual(index.map((entry) => entry.id), ['c', 'a', 'b'])
})

test('selectSessionIds：上限为 1 时只取最新的一个', () => {
  const index = [indexEntry('x', 1), indexEntry('y', 2), indexEntry('z', 3)]
  assert.deepEqual([...selectSessionIds(index, 1)], ['z'])
})

// ─── 端到端：真实 ZIP 走完整导入流程 ─────────────────────────────
//
// chat/db.ts 已在文件顶部换成内存实现（见 registerHooks），导入写入的会话与图片
// 存在 globalThis.__historyImportDb 里，供下面的断言读取。

const memory = globalThis.__historyImportDb

const { exportArchive } = await import('../src/services/chat/history/exportArchive.ts')
const { importArchive } = await import('../src/services/chat/history/importArchive.ts')

const localMessage = (id, parentId, role, text) =>
  role === 'user'
    ? { id, role, createdAt: 1, content: text, files: [], parentId }
    : {
        id,
        role,
        createdAt: 2,
        model: null,
        status: 'done',
        thinking: false,
        search: false,
        prefix: false,
        blocks: [{ type: 'text', text }],
        parentId,
      }

/** 本地会话：rounds 轮一问一答 */
const localSession = (id, rounds, updatedAt) => {
  const messages = []
  for (let round = 0; round < rounds; round++) {
    const user = localMessage(`${id}-u${round}`, round === 0 ? null : `${id}-a${round - 1}`, 'user', `${id} 问${round}`)
    const answer = localMessage(`${id}-a${round}`, user.id, 'assistant', `${id} 答${round}`)
    user.selectedChildId = answer.id
    messages.push(user, answer)
  }
  return { id, title: id, createdAt: 1, updatedAt, messages, rootMessageId: messages[0].id }
}

/** 三个对话：a 最新、b 次之、c 最旧；a 有 5 轮，b、c 各 1 轮 */
const buildArchive = async () => {
  memory.originals = new Map()
  const sessions = [
    { ...localSession('chat-a', 5, 3000), updatedAt: Date.parse('2026-11-01T00:30:00.000Z') },
    { ...localSession('chat-b', 1, 2000), updatedAt: Date.parse('2026-11-01T00:20:00.000Z') },
    { ...localSession('chat-c', 1, 1000), updatedAt: Date.parse('2026-11-01T00:10:00.000Z') },
  ]
  const blob = await exportArchive(sessions)
  return new File([blob], 'deepseek_data-test.zip', { type: 'application/zip' })
}

const resetMemory = () => {
  memory.sessions = []
  memory.files = []
  memory.typed = []
  memory.targets = []
}
const importedIds = () => memory.sessions.map((session) => session.id).sort()

test('端到端：不带选项时三个对话全部导入，摘要如实报告', async () => {
  resetMemory()
  const archive = await buildArchive()
  const summary = await importArchive(archive)
  assert.deepEqual(importedIds(), ['chat-a', 'chat-b', 'chat-c'])
  assert.deepEqual(summary, { total: 3, imported: 3, skippedBySessionLimit: 0 })
})

test('端到端：maxSessions=2 只导入最新的两个，最旧的对话及其索引校验仍通过', async () => {
  resetMemory()
  const archive = await buildArchive()
  const progress = []
  const summary = await importArchive(archive, (value) => progress.push({ ...value }), {
    maxSessions: 2,
  })
  assert.deepEqual(importedIds(), ['chat-a', 'chat-b'], '按更新时间取最近的 a、b')
  assert.deepEqual(summary, { total: 3, imported: 2, skippedBySessionLimit: 1 })
  // 进度的总数是被选中的会话数，不是归档里的总数
  assert.equal(progress[0].total, 2)
  assert.equal(progress.at(-1).done, 2)
})

test('端到端：maxSessions 大于对话数时全部导入，不报告略过', async () => {
  resetMemory()
  const archive = await buildArchive()
  const summary = await importArchive(archive, undefined, { maxSessions: 10 })
  assert.deepEqual(importedIds(), ['chat-a', 'chat-b', 'chat-c'])
  assert.equal(summary.skippedBySessionLimit, 0)
})

test('端到端：maxMessages 对每个对话分别生效', async () => {
  resetMemory()
  const archive = await buildArchive()
  await importArchive(archive, undefined, { maxMessages: 4 })
  const lengths = Object.fromEntries(memory.sessions.map((session) => [session.id, session.messages.length]))
  // a 有 10 条 → 保留最近 4 条；b、c 各 2 条，未超限
  assert.deepEqual(lengths, { 'chat-a': 4, 'chat-b': 2, 'chat-c': 2 })
  const a = memory.sessions.find((session) => session.id === 'chat-a')
  assert.equal(a.messages[0].role, 'user')
  assert.equal(a.messages[0].parentId, null)
})

test('端到端：branches=current 保留导出时记录的当前分支', async () => {
  resetMemory()
  // 给 chat-b 增加一个「重新生成」分支：第二个回答挂在同一提问下，并选中新回答
  memory.originals = new Map()
  const base = localSession('chat-b', 1, 2000)
  const regenerated = localMessage('chat-b-a1-regen', 'chat-b-u0', 'assistant', '重新生成的回答')
  base.messages[0].selectedChildId = regenerated.id
  base.messages.push(regenerated)
  const blob = await exportArchive([base])
  await importArchive(new File([blob], 'x.zip'), undefined, { branches: 'current' })
  assert.equal(memory.sessions.length, 1)
  assert.deepEqual(
    memory.sessions[0].messages.map((message) => message.content ?? message.blocks[0].text),
    ['chat-b 问0', '重新生成的回答']
  )
})

test('端到端：归档缺少索引时仍按不完整拒绝，不因选项而放过', async () => {
  resetMemory()
  // 构造一个没有 index 的最小归档
  const { writeArchive } = await import('../src/services/chat/history/zipWriter.ts')
  const manifest = new Blob([JSON.stringify({ export_format_version: 3 })], { type: 'application/json' })
  const session = localSession('chat-x', 1, 1000)
  const { toSessionFile } = await import('../src/services/chat/history/toArchive.ts')
  const body = new Blob([JSON.stringify(toSessionFile(session, () => null))], { type: 'application/json' })
  const bad = new File(
    [await writeArchive([
      { name: 'manifest.json', blob: manifest },
      { name: 'chat_sessions/chat-x.json', blob: body },
    ])],
    'bad.zip'
  )
  await assert.rejects(
    () => importArchive(bad, undefined, { maxSessions: 1 }),
    (error) => /backup|incomplete|unrecognized/i.test(String(error.message)) || error.key !== undefined
  )
  assert.deepEqual(importedIds(), [], '校验失败时不留下部分导入的会话')
})
