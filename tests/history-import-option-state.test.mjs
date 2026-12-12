// 导入历史对话的选项状态（2.7.61）：开关方向与默认值的行为锁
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

const { defaultImportOptions, toImportOptions } = await import(
  '../src/components/settings/importOptions.ts'
)

test('默认值：分支开关开启，表示导入全部分支', () => {
  const defaults = defaultImportOptions()
  assert.equal(defaults.importAllBranches, true, '开关默认开启')
  assert.equal(toImportOptions(defaults).branches, 'all', '开启 = 导入全部分支')
})

test('默认值：另外两项留空，导入全部对话且不限制消息数', () => {
  const options = toImportOptions(defaultImportOptions())
  assert.deepEqual(options, { branches: 'all' })
  assert.equal('maxSessions' in options, false, '留空时不传该字段')
  assert.equal('maxMessages' in options, false, '留空时不传该字段')
})

test('开关方向：开启 = 导入全部分支，关闭 = 只导入当前显示的分支', () => {
  const base = defaultImportOptions()
  assert.equal(toImportOptions({ ...base, importAllBranches: true }).branches, 'all')
  assert.equal(toImportOptions({ ...base, importAllBranches: false }).branches, 'current')
})

test('两项数字：填写后传入，清空后不再传', () => {
  const base = defaultImportOptions()
  assert.deepEqual(toImportOptions({ ...base, maxSessions: 20, maxMessages: 500 }), {
    branches: 'all',
    maxSessions: 20,
    maxMessages: 500,
  })
  assert.deepEqual(toImportOptions({ ...base, maxSessions: 20, maxMessages: null }), {
    branches: 'all',
    maxSessions: 20,
  })
  assert.deepEqual(toImportOptions({ ...base, maxSessions: null, maxMessages: 500 }), {
    branches: 'all',
    maxMessages: 500,
  })
})

test('每次调用 defaultImportOptions 都返回新的对象，互不影响', () => {
  const first = defaultImportOptions()
  first.importAllBranches = false
  first.maxSessions = 5
  assert.deepEqual(defaultImportOptions(), {
    importAllBranches: true,
    maxSessions: null,
    maxMessages: null,
  })
})

test('文案：开关开启时显示「导入全部分支」，关闭时显示「只导入当前显示的分支」', async () => {
  const { zh } = await import('../src/i18n/zh.ts')
  const { zhTW } = await import('../src/i18n/zhTW.ts')
  const { en } = await import('../src/i18n/en.ts')
  for (const [locale, all, current] of [
    ['zh', zh.historyImportBranchesAll, zh.historyImportBranchesCurrent],
    ['zhTW', zhTW.historyImportBranchesAll, zhTW.historyImportBranchesCurrent],
    ['en', en.historyImportBranchesAll, en.historyImportBranchesCurrent],
  ]) {
    assert.ok(all, `${locale} 缺少全部分支的文案`)
    assert.ok(current, `${locale} 缺少当前分支的文案`)
    assert.notEqual(all, current, `${locale} 两种状态的文案不应相同`)
  }
  // 方向：开 = 全部。文案本身要把两种状态说清楚，用户不需要猜开关的含义。
  assert.match(zh.historyImportBranchesAll, /全部分支/)
  assert.match(zh.historyImportBranchesCurrent, /当前显示/)
  assert.match(en.historyImportBranchesAll, /[Aa]ll branches/)
  assert.match(en.historyImportBranchesCurrent, /currently shown/)
})

test('文案：更新日志如实说明分支开关默认开启', async () => {
  const { zh } = await import('../src/i18n/zh.ts')
  assert.match(zh.changelogV2761Import, /分支开关默认开启/)
  assert.ok(!zh.changelogV2761Import.includes('默认都关闭'), '不再说三个选项默认都关闭')
})
