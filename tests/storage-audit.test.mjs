// 2.7.59：ZIP（聊天导出 / 全量快照）检测与修复
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { test } from 'node:test'
import { zipSync, strToU8 } from 'fflate'

globalThis.window = { location: { origin: 'https://x.com', pathname: '/', search: '', hash: '' } }
const __ls = new Map()
globalThis.localStorage = {
  getItem: (k) => (__ls.has(k) ? __ls.get(k) : null),
  setItem: (k, v) => __ls.set(k, String(v)),
  removeItem: (k) => __ls.delete(k),
  key: (i) => [...__ls.keys()][i] ?? null,
  get length() { return __ls.size },
}
globalThis.__API_ORIGIN__ = 'https://api.deepseek.com'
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
})

const { auditZipFile, repairZipFile } = await import('../src/services/storageAudit.ts')

const iso = '2026-11-11T02:33:23.270Z'
const session = (id, n) => ({
  id, title: id, pinned: false, current_message_id: n, inserted_at: iso, updated_at: iso,
  messages: Array.from({ length: n }, (_, i) => ({
    id: i + 1,
    parent_id: i === 0 ? null : i,
    role: i % 2 === 0 ? 'USER' : 'ASSISTANT',
    status: 'FINISHED',
    thinking_enabled: false,
    search_enabled: false,
    accumulated_token_usage: 0,
    inserted_at: iso,
    fragments: [{ type: i % 2 === 0 ? 'REQUEST' : 'RESPONSE', content: 'x' }],
  })),
})
const asZip = (entries) => new File([zipSync(entries)], 'test.zip', { type: 'application/zip' })
const indexFor = (ids) => ids.map((id) => ({ id, title: id, pinned: false, message_count: 1, inserted_at: iso, updated_at: iso }))

const goodChatExport = () => ({
  'manifest.json': strToU8(JSON.stringify({ export_format_version: 3 })),
  'chat_sessions/a.json': strToU8(JSON.stringify(session('a', 1))),
  'chat_sessions/b.json': strToU8(JSON.stringify(session('b', 1))),
  'chat_session_index.json': strToU8(JSON.stringify(indexFor(['a', 'b']))),
})

test('健康的聊天导出 ZIP：无问题、不可修复', async () => {
  const audit = await auditZipFile(asZip(goodChatExport()))
  assert.equal(audit.format, 'chat-export')
  assert.equal(audit.sessionCount, 2)
  assert.deepEqual(audit.issues, [])
  assert.equal(audit.repairable, false)
})

test('缺 manifest / index：检测出并修复后可正常读取', async () => {
  const entries = goodChatExport()
  delete entries['manifest.json']
  delete entries['chat_session_index.json']
  const audit = await auditZipFile(asZip(entries))
  assert.ok(audit.issues.some((i) => i.code === 'missing-manifest'))
  assert.ok(audit.issues.some((i) => i.code === 'missing-index'))
  assert.equal(audit.repairable, true)
  const repaired = await repairZipFile(asZip(entries))
  assert.ok(repaired.name.endsWith('-repaired.zip'))
  const reaudit = await auditZipFile(new File([repaired.blob], 'r.zip', { type: 'application/zip' }))
  assert.deepEqual(reaudit.issues, [])
  assert.equal(reaudit.sessionCount, 2)
})

test('坏会话 JSON：检测 corrupt-session，修复时剔除坏会话并重建 index', async () => {
  const entries = goodChatExport()
  entries['chat_sessions/bad.json'] = strToU8('{ this is not valid json')
  entries['chat_session_index.json'] = strToU8(JSON.stringify(indexFor(['a', 'b', 'bad'])))
  const audit = await auditZipFile(asZip(entries))
  assert.ok(audit.issues.some((i) => i.code === 'corrupt-session'))
  const repaired = await repairZipFile(asZip(entries))
  const reaudit = await auditZipFile(new File([repaired.blob], 'r.zip', { type: 'application/zip' }))
  assert.equal(reaudit.sessionCount, 2)
  assert.ok(!reaudit.issues.some((i) => i.code === 'corrupt-session'))
})

test('index 与会话不一致：检测 index-mismatch', async () => {
  const entries = goodChatExport()
  entries['chat_session_index.json'] = strToU8(JSON.stringify(indexFor(['a'])))
  const audit = await auditZipFile(asZip(entries))
  assert.ok(audit.issues.some((i) => i.code === 'index-mismatch'))
})

test('非 ZIP / 未知格式：unreadable', async () => {
  const audit = await auditZipFile(new File([new Uint8Array([1, 2, 3, 4, 5])], 'x.zip'))
  assert.equal(audit.format, 'unknown')
  assert.ok(audit.issues.some((i) => i.code === 'unreadable'))
})

test('快照 ZIP：缺部件与嵌套 chats.zip 损坏可修复', async () => {
  const snapshot = {
    'snapshot.json': strToU8(JSON.stringify({ kind: 'chat-demo-snapshot', version: 1, createdAt: iso, includeKeys: false })),
    'settings.json': strToU8(JSON.stringify({ 'chat-demo:locale': '"zh-CN"' })),
    'workspace.json': strToU8(JSON.stringify({ kind: 'chat-demo-workspace', version: 2, files: {} })),
    'chats.zip': zipSync(goodChatExport()),
  }
  const ok = await auditZipFile(asZip(snapshot))
  assert.equal(ok.format, 'snapshot')
  assert.deepEqual(ok.issues, [])
  // 删掉 settings.json + 破坏 chats.zip
  const broken = { ...snapshot }
  delete broken['settings.json']
  broken['chats.zip'] = strToU8('garbage-not-zip')
  const audit = await auditZipFile(asZip(broken))
  assert.ok(audit.issues.some((i) => i.code === 'missing-part'))
  assert.ok(audit.issues.some((i) => i.code === 'nested-corrupt'))
  const repaired = await repairZipFile(asZip(broken))
  const reaudit = await auditZipFile(new File([repaired.blob], 'r.zip', { type: 'application/zip' }))
  assert.equal(reaudit.format, 'snapshot')
  assert.ok(!reaudit.issues.some((i) => i.code === 'missing-part'))
})

// 设置键损坏启发式：裸字符串（URL / 布尔 / 数字）不误判，形似 JSON 却解析失败才算损坏
test('isLikelyCorruptJson：裸串不误报、真损坏才计', async () => {
  const { isLikelyCorruptJson } = await import('../src/services/storageAudit.ts')
  assert.equal(isLikelyCorruptJson('http://localhost:8090'), false) // 裸 URL
  assert.equal(isLikelyCorruptJson('true'), false) // 合法布尔
  assert.equal(isLikelyCorruptJson('1000'), false) // 合法数字
  assert.equal(isLikelyCorruptJson('"zh-CN"'), false) // 合法 JSON 字符串
  assert.equal(isLikelyCorruptJson('{ broken json'), true) // 形似对象却坏
  assert.equal(isLikelyCorruptJson('[1,2,3'), true) // 形似数组却坏
  assert.equal(isLikelyCorruptJson('"unterminated'), true) // 形似字符串却坏
})
