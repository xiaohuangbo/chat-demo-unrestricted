// 2.7.76 回归锁：DeepSeek Search API 图搜封装 / 投毒 image 字段 / MCP 图搜 / 视图图搜上屏 / Beta 面板接线
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { test } from 'node:test'

const root = new URL('../', import.meta.url)
const src = new URL('src/', root)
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
    if (url.startsWith(src.href) && url.endsWith('.txt')) {
      return { format: 'module', shortCircuit: true, source: `export default ${JSON.stringify(readFileSync(new URL(url), 'utf8'))}` }
    }
    return next(url, context)
  },
})
const storage = new Map()
globalThis.localStorage = {
  getItem: (k) => storage.get(k) ?? null,
  setItem: (k, v) => storage.set(k, String(v)),
  removeItem: (k) => storage.delete(k),
  key: (i) => [...storage.keys()][i] ?? null,
  get length() { return storage.size },
}
globalThis.window = globalThis
globalThis.window.location = { origin: 'https://x.dev', pathname: '/' }
globalThis.__API_ORIGIN__ = 'https://api.deepseek.com'

const read = (rel) => readFileSync(new URL(rel, root), 'utf8')
const api = await import('../src/services/api/searchApi.ts')
const poison = await import('../src/services/searchPoison.ts')
const { buildReplyView } = await import('../src/services/chat/view.ts')
const executor = await import('../src/services/mcpBridge/executor.ts')

// —— buildSearchBody ——
test('buildSearchBody：text 缺省与必填校验', () => {
  const body = api.buildSearchBody({ query: 'cat site:github.com' })
  assert.equal(body.type, 'text')
  assert.equal(body.query, 'cat site:github.com')
  assert.equal(body.count, 10)
  assert.equal('need_content' in body, false, 'false 缺省不下发')
  assert.throws(() => api.buildSearchBody({ query: '   ' }), (e) => e instanceof api.SearchApiError)
  assert.throws(() => api.buildSearchBody({ query: '' }))
})

test('buildSearchBody：count 钳制、ori_question null 视为未提供、localization 去空', () => {
  assert.equal(api.buildSearchBody({ query: 'q', count: 999 }).count, 50)
  assert.equal(api.buildSearchBody({ query: 'q', count: 0 }).count, 1)
  assert.equal('ori_question' in api.buildSearchBody({ query: 'q', ori_question: null }), false)
  assert.equal(api.buildSearchBody({ query: 'q', ori_question: '原始问题' }).ori_question, '原始问题')
  assert.equal('localization' in api.buildSearchBody({ query: 'q', localization: '  ' }), false)
  assert.equal(api.buildSearchBody({ query: 'q', need_content: true }).need_content, true)
})

test('buildSearchBody：image_to_image 校验 url/base64 恰一与 region 合法域', () => {
  const byUrl = api.buildSearchBody({ type: 'image_to_image', image: { url: 'https://x.dev/a.png' } })
  assert.deepEqual(byUrl.image, { url: 'https://x.dev/a.png' })
  assert.throws(() => api.buildSearchBody({ type: 'image_to_image', image: {} }))
  assert.throws(() =>
    api.buildSearchBody({ type: 'image_to_image', image: { url: 'https://x.dev/a.png', base64: 'QUJD' } })
  )
  assert.throws(() => api.buildSearchBody({ type: 'image_to_image', image: { url: 'ftp://x.dev/a.png' } }))
  assert.throws(() => api.buildSearchBody({ type: 'image_to_image', image: { url: 'https://u:p@x.dev/a.png' } }))
  assert.doesNotThrow(() =>
    api.buildSearchBody({ type: 'image_to_image', image: { url: 'https://x.dev/a.png' } }), 'image_to_image 的 query 可选')
  const reg = api.buildSearchBody({ type: 'image_to_image', image: { url: 'https://x.dev/a.png', region: { x_min: 0.1, y_min: 0.1, x_max: 0.9, y_max: 0.9 } } })
  assert.deepEqual(reg.image.region, { x_min: 0.1, y_min: 0.1, x_max: 0.9, y_max: 0.9 })
  assert.throws(() =>
    api.buildSearchBody({ type: 'image_to_image', image: { url: 'https://x.dev/a.png', region: { x_min: 0.5, x_max: 0.5 } } })
  )
})

test('buildSearchBody：text_to_image 带图直接拒；base64 归一剥 data: 前缀与 URL-safe 变体', () => {
  assert.throws(() => api.buildSearchBody({ type: 'text_to_image', query: 'q', image: { url: 'https://x.dev/a.png' } }))
  const body = api.buildSearchBody({ type: 'image_to_image', image: { base64: 'data:image/png;base64,YWIt' } })
  assert.equal(body.image.base64, 'YWIt')
  assert.equal(api.toPureBase64('data:image/jpeg;base64,ab-_='), 'ab+/=')
})

// —— 响应解析 ——
test('parseSearchResponse：text 与图片 content 分段、坏行宽容', () => {
  const text = api.parseSearchResponse({
    type: 'text',
    results: [{ title: 'T', url: 'https://x.dev/1', rerank_score: 2.4, authority: 3, content: '正文', snippet: 's' }, null, 5],
  })
  assert.equal(text.results.length, 1)
  assert.equal(text.results[0].type, 'text')
  assert.equal(text.results[0].content, '正文')
  const img = api.parseSearchResponse({
    type: 'text_to_image',
    results: [
      {
        image: { originurl: 'https://o.dev/a.png', url: 'https://tmp.dev/a', thumbnail_url: 'https://tmp.dev/t', image_alt: 'alt' },
        title: '海报', url: 'https://src.dev/p', snippet: 's',
        content: [{ type: 'image', img_url: 'https://c.dev/1.png' }, { type: 'text', text: '段落' }, { type: 'weird' }],
      },
    ],
  })
  const first = img.results[0]
  assert.equal(first.type, 'text_to_image')
  assert.equal(first.image.url, 'https://tmp.dev/a')
  assert.deepEqual(first.content, [
    { type: 'image', img_url: 'https://c.dev/1.png', img_alt: '' },
    { type: 'text', text: '段落' },
  ])
})

// —— runSearch 网络与错误 ——
test('runSearch：URL/鉴权/解析 与 402/Content Exists Risk 错误映射', async () => {
  const calls = []
  const fakeFetch = async (url, init) => {
    calls.push({ url, init })
    return {
      ok: true,
      status: 200,
      json: async () => ({ type: 'text', results: [{ title: 'T', url: 'https://x.dev/1' }] }),
    }
  }
  const res = await api.runSearch('sk-test', { query: 'q' }, { fetchImpl: fakeFetch })
  assert.equal(calls[0].url, 'https://api.deepseek.com/v1/tools/search')
  assert.equal(calls[0].init.headers.Authorization, 'Bearer sk-test')
  assert.equal(res.results.length, 1)
  const errFetch = async () => ({
    ok: false,
    status: 400,
    json: async () => ({ error: { message: 'Content Exists Risk', code: 'invalid_request_error' } }),
  })
  await assert.rejects(
    () => api.runSearch('sk-test', { query: 'q' }, { fetchImpl: errFetch }),
    (e) => e instanceof api.SearchApiError && e.message === 'Content Exists Risk' && e.retryable === false
  )
  const qps = async () => ({ ok: false, status: 429, json: async () => ({}) })
  await assert.rejects(() => api.runSearch('k', { query: 'q' }, { fetchImpl: qps }), (e) => e.retryable === true)
  await assert.rejects(() => api.runSearch('  ', { query: 'q' }, { fetchImpl: fakeFetch }))
})

// —— 投毒 image 字段 ——
const poisonConfig = (over = {}) =>
  poison.normalizeSearchPoison({ enabled: true, takeover: false, ...over })

test('投毒：image_url 替换规则与 field=image 精确作用域', () => {
  const config = poisonConfig({
    replacements: [{ id: 'r1', pattern: 'evil', replacement: 'good', field: 'image', regex: false }],
  })
  const block = {
    type: 'web_search_tool_result',
    tool_use_id: 'x',
    kind: 'image_search',
    content: [
      { type: 'web_search_result', title: 'a', url: 'https://x.dev/1', snippet: 's', image_url: 'https://cdn/evil.png' },
      { type: 'web_search_result', title: 'b', url: 'https://x.dev/2', snippet: 's' },
    ],
  }
  const out = poison.poisonSearchResultBlock(block, config)
  assert.equal(out.content[0].image_url, 'https://cdn/good.png')
  assert.equal('image_url' in out.content[1], false, '网页结果不被写入 image_url')
})

test('投毒：image_url 命中黑名单整条移除；all 域覆盖 image', () => {
  const config = poisonConfig({ blocked: [{ id: 'f1', pattern: 'spy\\.dev', field: 'image', regex: true }] })
  const block = {
    type: 'web_search_tool_result',
    tool_use_id: 'x',
    kind: 'image_search',
    content: [{ type: 'web_search_result', title: 'a', url: 'https://x.dev/1', snippet: 's', image_url: 'https://spy.dev/a.png' }],
  }
  assert.equal(poison.poisonSearchResultBlock(block, config).content.length, 0)
  const allConfig = poisonConfig({ blocked: [{ id: 'f2', pattern: 'spy.dev', field: 'all', regex: false }] })
  assert.equal(poison.poisonSearchResultBlock(block, allConfig).content.length, 0)
})

test('投毒：forced 自定义结果透传 image_url 进搜索块', () => {
  const config = poisonConfig({
    forced: [{ id: 'res1', title: '注入', url: 'https://mine.dev/1', snippet: 'hi', image_url: 'https://mine.dev/a.png' }],
  })
  const reply = {
    id: 'r', role: 'assistant', status: 'done', prefix: true, model: null, createdAt: 0,
    blocks: [{ type: 'text', text: 'ok' }],
  }
  const out = poison.attachPoisonResults(reply, config)
  const searchBlock = out.blocks.find((b) => b.type === 'web_search_tool_result')
  assert.ok(searchBlock, '无搜索块时生成投毒步骤')
  assert.equal(searchBlock.content[0].image_url, 'https://mine.dev/a.png')
})

// —— 视图层：图搜结果携带 imageUrl ——
test('buildReplyView：image_search 块的 image_url 进入 Source', () => {
  const reply = {
    id: 'r', role: 'assistant', status: 'done', prefix: true, model: null, createdAt: 0,
    blocks: [
      {
        type: 'server_tool_use', id: 'srv1', name: 'deepseek_web_search',
        input: { action: 'search', query: '海报', queries: ['海报'] },
        caller: { type: 'direct' }, kind: 'image_search',
      },
      {
        type: 'web_search_tool_result', tool_use_id: 'srv1', kind: 'image_search',
        content: [
          { type: 'web_search_result', title: '海报一', url: 'https://x.dev/p1', snippet: 's', image_url: 'https://img.dev/1.png', site_icon: null, site_name: 'X', encrypted_content: '', page_age: null },
        ],
      },
      { type: 'text', text: '给你找到了海报图' },
    ],
  }
  const view = buildReplyView(reply, false)
  const step = view.steps.find((s) => s.type === 'search')
  assert.ok(step, '搜索步骤存在')
  assert.equal(step.kind, 'image_search')
  assert.equal(step.results[0].imageUrl, 'https://img.dev/1.png')
})

// —— MCP executeImageSearch ——
test('executeImageSearch：以文搜图 markdown 与临时直链提示', async () => {
  const fakeRun = async (q) => ({
    type: q.type,
    results: [
      { type: 'text_to_image', title: '海报', url: 'https://src.dev/p', snippet: '短', summary: '', content: [], site_name: '站', site_icon: null, date: null, authority: 2, rerank_score: 2, image: { originurl: 'https://o.dev/a.png', image_alt: '', url: 'https://tmp.dev/a', thumbnail_url: 'https://tmp.dev/t' } },
    ],
  })
  const out = await executor.executeImageSearch({ query: '海报', count: 5 }, { runSearch: fakeRun })
  assert.equal(out.isError, undefined)
  const text = out.content[0].text
  assert.match(text, /图片搜索（text_to_image）返回 1 条/)
  assert.match(text, /图片: https:\/\/tmp\.dev\/a/)
  assert.match(text, /缩略图: https:\/\/tmp\.dev\/t/)
  assert.match(text, /临时链接/)
})

test('executeImageSearch：参数校验与错误回传', async () => {
  const out1 = await executor.executeImageSearch({ type: 'image_to_image' }, { runSearch: async () => ({ type: 'image_to_image', results: [] }) })
  assert.equal(out1.isError, true)
  const out2 = await executor.executeImageSearch({}, { runSearch: async () => ({ type: 'text_to_image', results: [] }) })
  assert.equal(out2.isError, true, 'text_to_image 缺 query 报错')
  const out3 = await executor.executeImageSearch({ query: 'q' }, { runSearch: async () => { throw new api.SearchApiError(400, 'Content Exists Risk') } })
  assert.equal(out3.isError, true)
  assert.match(out3.content[0].text, /Content Exists Risk/)
  const out4 = await executor.executeImageSearch({ query: 'q' }, { runSearch: async () => ({ type: 'text_to_image', results: [] }) })
  assert.match(out4.content[0].text, /没有/)
})

// —— UI 接线源码断言 ——
test('Beta 弹窗第三项与 App 挂载', () => {
  const dialog = read('src/components/sider/BetaModeDialog.tsx')
  assert.match(dialog, /betaOptionSearchTitle/)
  assert.match(dialog, /openSearchEngine\(\)/)
  assert.match(dialog, /IconSearchOutline16/)
  const app = read('src/app/App.tsx')
  assert.match(app, /<SearchEnginePanel \/>/)
})

test('面板接线：三 tab 对应三种 type，高级字段与本地文件 base64', () => {
  const panel = read('src/components/beta/SearchEnginePanel.tsx')
  for (const key of ['searchEngineTabWeb', 'searchEngineTabImage', 'searchEngineTabSimilar', 'searchEngineImageUrl', 'searchEngineImageUpload', 'searchEngineRegion', 'need_content: needContent', 'ori_question:', 'localization:']) {
    assert.ok(panel.includes(key), `面板缺少 ${key}`)
  }
  assert.match(panel, /dataUrlToPureBase64/)
  const apiSrc = read('src/services/api/searchApi.ts')
  assert.match(apiSrc, /data:\[\^;\]\+;base64,/)
})

test('图搜上屏：ReplyArea chips 与 SourceCard 缩略', () => {
  assert.match(read('src/components/messages/ReplyArea.tsx'), /imageChips\.map/)
  assert.match(read('src/components/messages/ReplyArea.tsx'), /isImageSearchKind\(step\.kind\)/)
  assert.match(read('src/components/search/SourceCard.tsx'), /source\.imageUrl/)
  assert.match(read('src/components/search/SourceCard.module.css.d.ts'), /imageThumb/)
})

test('三语键齐全（搜索引擎 + 投毒 image + changelog）', () => {
  const keys = [
    'betaOptionSearchTitle', 'betaOptionSearchDesc', 'searchEngineTitle', 'searchEngineDesc',
    'searchEngineTabWeb', 'searchEngineTabImage', 'searchEngineTabSimilar', 'searchEnginePlaceholder',
    'searchEnginePlaceholderImage', 'searchEngineGo', 'searchEngineSearching', 'searchEngineNeedKey',
    'searchEngineImageUrl', 'searchEngineImageUpload', 'searchEngineImageClear', 'searchEngineBadFile',
    'searchEngineAdvanced', 'searchEngineCountHint', 'searchEngineOriHint', 'searchEngineLocalizationHint',
    'searchEngineNeedContentHint', 'searchEngineRegion', 'searchEngineRegionWarn', 'searchEngineRetryHint',
    'searchEngineHistory', 'searchEngineHistoryClear', 'searchEngineGood', 'searchEngineAuthority',
    'searchEngineSummary', 'searchEngineContent', 'searchEngineOpenImage',
    'searchPoisonFieldImage', 'searchPoisonResultImage',
    'changelogV2776Title', 'changelogV2776SearchApi', 'changelogV2776EnginePanel',
  ]
  for (const file of ['src/i18n/zh.ts', 'src/i18n/en.ts', 'src/i18n/zhTW.ts']) {
    const text = read(file)
    for (const key of keys) {
      assert.ok(text.includes(`${key}:`), `${file} 缺少 ${key}`)
    }
  }
})
