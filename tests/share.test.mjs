import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { test } from 'node:test'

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
})

const {
  SHARE_MAX_URL_CHARS,
  SHARE_PAYLOAD_VERSION,
  buildSharePayload,
  decodeSharePayload,
  encodeSharePayload,
  normalizeSharePayload,
  sharedTitle,
  shareTurns,
} = await import('../src/services/share/payload.ts')
const { buildShareHash, parseShareRoute, resolveShareBase, shareUrl } =
  await import('../src/services/share/route.ts')
const {
  DEFAULT_ENCLOSED_ENDPOINT,
  DEFAULT_PASTE_ENDPOINT,
  enclosedNotePayload,
  enclosedTtlSeconds,
  gistRawUrl,
  isAllowedPasteUrl,
  isPasteServiceId,
  normalizePasteEndpoint,
  uploadEnclosed,
  uploadGist,
} = await import('../src/services/share/paste.ts')

const payload = () =>
  buildSharePayload(
    '测试会话',
    [
      { r: 'u', x: '用 Python 写一个统计日志行数的脚本' },
      {
        r: 'a',
        x: '可以这样写：\n\n```python\nfrom collections import Counter\nprint(len(open("a.log").readlines()))\n```',
        c: '先确定只统计行数，不需要去重。',
      },
      { r: 'u', x: '改成按行去重的' },
      { r: 'a', x: '换成 Counter 即可。' },
    ],
    1_800_000_000_000
  )

test('载荷编解码往返保留全部字段', () => {
  const source = payload()
  const encoded = encodeSharePayload(source)
  assert.match(encoded, /^[zj][A-Za-z0-9_-]+$/)
  const decoded = decodeSharePayload(encoded)
  assert.deepEqual(decoded, source)
})

test('压缩对中英文长对话有效，且带压缩标记', () => {
  const turns = []
  for (let index = 0; index < 12; index += 1) {
    turns.push({ r: 'u', x: `第 ${index} 轮：解释一下这段实现的问题` })
    turns.push({ r: 'a', x: '状态更新与持久化耦合过紧，错误分支没有统一收口。'.repeat(6) })
  }
  const encoded = encodeSharePayload(buildSharePayload('评审', turns))
  assert.equal(encoded[0], 'z')
  assert.ok(decodeSharePayload(encoded).m.length === 24)
})

test('畸形载荷一律按失效处理', () => {
  assert.equal(decodeSharePayload(''), null)
  assert.equal(decodeSharePayload('x123'), null)
  assert.equal(decodeSharePayload('znot-base64!'), null)
  assert.equal(decodeSharePayload('z'), null)
  assert.equal(decodeSharePayload(encodeSharePayload(payload()).slice(0, 20)), null)
})

test('结构校验：版本、角色、空消息与超限', () => {
  assert.equal(normalizeSharePayload(null), null)
  assert.equal(normalizeSharePayload({ v: 4, t: 'x', at: 0, m: [{ r: 'u', x: 'a' }] }), null)
  assert.equal(normalizeSharePayload({ v: 1, t: 'x', at: 0, m: [] }), null)
  assert.equal(normalizeSharePayload({ v: 1, t: 'x', at: 0, m: [{ r: 'x', x: 'a' }] }), null)
  assert.equal(normalizeSharePayload({ v: 1, t: 'x', at: 0, m: [{ r: 'u' }] }), null)
  const ok = normalizeSharePayload({ v: 1, t: ' 标题 ', at: 5, m: [{ r: 'u', x: '问题' }] })
  assert.deepEqual(ok, { v: 1, t: '标题', at: 5, m: [{ r: 'u', x: '问题' }] })
})

test('v2：工具链与角色随载荷往返并受上限约束', () => {
  const turn = {
    r: 'a',
    x: '查完了',
    k: [
      { n: '会话目录', s: 'ok', d: 'limit=3', r: '共 2 条会话' },
      { n: '抓网页', s: 'rejected' },
      { n: 'x'.repeat(60), s: 'ok', d: 'y'.repeat(400), r: 'z'.repeat(2000) },
      { n: '坏状态', s: 'weird' },
    ],
  }
  const payload = buildSharePayload('标题', [turn], 7, undefined, [
    '阿莉雅',
    '鲍里斯',
    '   ',
    'x'.repeat(80),
  ])
  assert.equal(payload.ro.length, 3)
  assert.equal(payload.ro[2].length, 40)
  const back = decodeSharePayload(encodeSharePayload(payload))
  assert.equal(back.v, SHARE_PAYLOAD_VERSION)
  assert.deepEqual(back.ro, ['阿莉雅', '鲍里斯', 'x'.repeat(40)])
  const tools = back.m[0].k
  assert.equal(tools.length, 3)
  assert.deepEqual(tools[1], { n: '抓网页', s: 'rejected' })
  assert.equal(tools[2].d.length, 160)
  assert.equal(tools[2].r.length, 600)
  // 全部非法工具步 → 字段整体省略；旧 v1 载荷照读
  assert.equal(
    normalizeSharePayload({ v: 2, t: '', at: 0, m: [{ r: 'u', x: 'a', k: [{ n: 1 }] }] }).m[0].k,
    undefined
  )
  assert.equal(
    normalizeSharePayload({ v: 1, t: '', at: 0, m: [{ r: 'u', x: 'a' }], ro: ['A'] }).ro.join(),
    'A'
  )
})

test('空标题回退到第一段提问前缀', () => {
  const empty = buildSharePayload('', [{ r: 'u', x: '  帮我看看这个 bug 吧  ' }])
  assert.equal(sharedTitle(empty, '兜底'), '帮我看看这个 bug 吧')
  assert.equal(sharedTitle(buildSharePayload('', []), '兜底'), '兜底')
})

const userMessage = (id, content) => ({
  id,
  role: 'user',
  content,
  files: [],
  createdAt: 0,
  parentId: null,
})
const assistantMessage = (id, blocks) => ({
  id,
  role: 'assistant',
  createdAt: 0,
  model: 'deepseek-flash',
  thinking: false,
  search: false,
  prefix: true,
  status: 'done',
  blocks,
  parentId: null,
})

test('按轮取消息：未选中的轮次整体跳过，思维链单独带出', () => {
  const messages = [
    userMessage('u1', '问题一'),
    assistantMessage('a1', [
      { type: 'thinking', thinking: '思路一' },
      { type: 'text', text: '答案一' },
    ]),
    userMessage('u2', '问题二'),
    assistantMessage('a2', [{ type: 'text', text: '答案二' }]),
  ]
  assert.deepEqual(
    shareTurns(messages, null).map((turn) => turn.r + ':' + turn.x),
    ['u:问题一', 'a:答案一', 'u:问题二', 'a:答案二']
  )
  const onlySecond = shareTurns(messages, new Set(['u2']))
  assert.deepEqual(onlySecond, [
    { r: 'u', x: '问题二' },
    { r: 'a', x: '答案二' },
  ])
  assert.equal(shareTurns(messages, null)[1].c, '思路一')
})

test('分享路由：自包含、远端与非法输入', () => {
  const data = parseShareRoute(buildShareHash({ kind: 'data', data: 'zabc' }))
  assert.deepEqual(data, { kind: 'data', data: 'zabc' })
  const remote = parseShareRoute(
    buildShareHash({ kind: 'remote', url: 'https://api.pastes.dev/5hN6R7y23S' })
  )
  assert.deepEqual(remote, { kind: 'remote', url: 'https://api.pastes.dev/5hN6R7y23S' })
  assert.equal(parseShareRoute('#/share/'), null)
  assert.equal(parseShareRoute('#/share/x/abc'), null)
  assert.equal(parseShareRoute('#/chat'), null)
  assert.equal(parseShareRoute('#/share/r/***'), null)
  const url = shareUrl('https://example.com', { kind: 'data', data: 'zabc' })
  assert.equal(url, 'https://example.com/#/share/d/zabc')
  assert.ok(url.length < SHARE_MAX_URL_CHARS)
})

test('站点地址：设置优先，留空取当前页，file 协议不可分享', () => {
  const original = globalThis.window
  globalThis.window = {
    location: { protocol: 'https:', host: 'chat.example.com', pathname: '/index.html' },
  }
  try {
    assert.equal(resolveShareBase(''), 'https://chat.example.com')
    assert.equal(resolveShareBase('https://share.example.com/'), 'https://share.example.com')
    assert.equal(resolveShareBase('not-a-url'), null)
    globalThis.window = { location: { protocol: 'file:', host: '', pathname: '/app/index.html' } }
    assert.equal(resolveShareBase(''), null)
  } finally {
    globalThis.window = original
  }
})

test('粘贴服务：只放行已知主机，地址归一化', () => {
  assert.equal(normalizePasteEndpoint(''), DEFAULT_PASTE_ENDPOINT)
  assert.equal(
    normalizePasteEndpoint(' https://paste.example.com/post '),
    'https://paste.example.com/post'
  )
  assert.equal(normalizePasteEndpoint('ftp://x'), DEFAULT_PASTE_ENDPOINT)
  assert.equal(isAllowedPasteUrl('https://api.pastes.dev/abc', DEFAULT_PASTE_ENDPOINT), true)
  assert.equal(isAllowedPasteUrl('https://evil.example.com/abc', DEFAULT_PASTE_ENDPOINT), false)
  assert.equal(isAllowedPasteUrl('http://127.0.0.1:8080/abc', DEFAULT_PASTE_ENDPOINT), false)
  assert.equal(
    isAllowedPasteUrl('https://paste.example.com/abc', 'https://paste.example.com/post'),
    true
  )
  assert.equal(isAllowedPasteUrl('file:///etc/passwd', DEFAULT_PASTE_ENDPOINT), false)
})

test('GitHub Gist：只认 gist 主机的 raw 地址，服务列表校验', () => {
  assert.equal(isPasteServiceId('gist'), true)
  assert.equal(isPasteServiceId('pastebin'), false)
  assert.equal(
    isAllowedPasteUrl('https://gist.githubusercontent.com/a/b/raw/c/d.txt', DEFAULT_PASTE_ENDPOINT),
    true
  )
  const ok = {
    files: {
      'chat-demo-share.txt': {
        raw_url: 'https://gist.githubusercontent.com/a/b/raw/c/d.txt',
      },
    },
  }
  assert.equal(gistRawUrl(ok), 'https://gist.githubusercontent.com/a/b/raw/c/d.txt')
  assert.equal(gistRawUrl({ files: {} }), null)
  assert.equal(gistRawUrl(null), null)
})

test('GitHub Gist 上传：请求体与返回地址', async () => {
  const original = globalThis.fetch
  let captured = null
  globalThis.fetch = async (url, init) => {
    captured = { url: String(url), init }
    return {
      ok: true,
      async json() {
        return {
          files: {
            'chat-demo-share.txt': {
              raw_url: 'https://gist.githubusercontent.com/a/b/raw/c/d.txt',
            },
          },
        }
      },
    }
  }
  try {
    const url = await uploadGist('ghp_test', 'zpayload')
    assert.equal(url, 'https://gist.githubusercontent.com/a/b/raw/c/d.txt')
    assert.equal(captured.url, 'https://api.github.com/gists')
    assert.equal(captured.init.headers.Authorization, 'Bearer ghp_test')
    const body = JSON.parse(captured.init.body)
    assert.equal(body.public, true)
    assert.equal(body.files['chat-demo-share.txt'].content, 'zpayload')
    await assert.rejects(uploadGist('   ', 'zpayload'))
  } finally {
    globalThis.fetch = original
  }
})

test('enclosed：有效期映射到服务端 TTL，永不过期按 30 天', () => {
  assert.equal(enclosedTtlSeconds('1h'), 3600)
  assert.equal(enclosedTtlSeconds('24h'), 86400)
  assert.equal(enclosedTtlSeconds('7d'), 604800)
  assert.equal(enclosedTtlSeconds('30d'), 2592000)
  assert.equal(enclosedTtlSeconds('never'), 2592000)
})

test('enclosed：读取响应解析与代理主机放行', () => {
  assert.equal(
    enclosedNotePayload('{"note":{"payload":"zabc","encryptionAlgorithm":"aes-256-gcm"}}'),
    'zabc'
  )
  assert.equal(enclosedNotePayload('{"error":{"message":"Note not found"}}'), null)
  assert.equal(enclosedNotePayload('not json'), null)
  const worker = DEFAULT_ENCLOSED_ENDPOINT
  assert.equal(isPasteServiceId('enclosed'), true)
  assert.equal(isAllowedPasteUrl(`${worker}/api/notes/abc`, DEFAULT_PASTE_ENDPOINT, worker), true)
  assert.equal(isAllowedPasteUrl(`${worker}/api/notes/abc`, DEFAULT_PASTE_ENDPOINT), false)
})

test('enclosed 上传：请求体带 TTL 与阅后即焚，返回读取地址', async () => {
  const original = globalThis.fetch
  let captured = null
  globalThis.fetch = async (url, init) => {
    captured = { url: String(url), init }
    return {
      ok: true,
      async json() {
        return { noteId: '01m92abc' }
      },
    }
  }
  try {
    const url = await uploadEnclosed(DEFAULT_ENCLOSED_ENDPOINT, 'zpayload', {
      ttlInSeconds: 3600,
      deleteAfterReading: true,
    })
    assert.equal(url, `${DEFAULT_ENCLOSED_ENDPOINT}/api/notes/01m92abc`)
    assert.equal(captured.url, `${DEFAULT_ENCLOSED_ENDPOINT}/api/notes`)
    const body = JSON.parse(captured.init.body)
    assert.equal(body.payload, 'zpayload')
    assert.equal(body.ttlInSeconds, 3600)
    assert.equal(body.deleteAfterReading, true)
    assert.equal(body.isPublic, true)
    // TTL 夹到服务端范围
    await uploadEnclosed(DEFAULT_ENCLOSED_ENDPOINT, 'x', {
      ttlInSeconds: 10,
      deleteAfterReading: false,
    })
    assert.equal(JSON.parse(captured.init.body).ttlInSeconds, 600)
  } finally {
    globalThis.fetch = original
  }
})

/* ---------------- v3：酒馆信息 ---------------- */

test('v3：buildSharePayload 带 tavernName，round-trip 保 tv', () => {
  const turns = [
    { r: 'u', x: '你好' },
    { r: 'a', x: '雨停了', k: [{ n: 'get_datetime', s: 'ok' }] },
  ]
  const payload = buildSharePayload('T', turns, 1000, undefined, ['白露'], '白露、青梧')
  assert.equal(payload.v, 3)
  assert.deepEqual(payload.tv, { n: '白露、青梧' })
  assert.deepEqual(payload.ro, ['白露'])
  const back = decodeSharePayload(encodeSharePayload(payload))
  assert.ok(back)
  assert.equal(back.v, 3)
  assert.deepEqual(back.tv, { n: '白露、青梧' })
})

test('v3：tv 超长截断到 80，空白 tv 不落键', () => {
  const long = buildSharePayload(
    'T',
    [{ r: 'u', x: 'a' }],
    1,
    undefined,
    undefined,
    'x'.repeat(200)
  )
  assert.equal(long.tv.n.length, 80)
  const blank = buildSharePayload('T', [{ r: 'u', x: 'a' }], 1, undefined, undefined, '   ')
  assert.equal('tv' in blank, false)
})

test('v3：normalize 接受 v1/v2/v3，拒绝 v4；v 值原样保留', () => {
  const base = { t: 'T', at: 1, m: [{ r: 'u', x: 'a' }] }
  for (const v of [1, 2, 3]) {
    const okPayload = normalizeSharePayload({ ...base, v, tv: { n: '白露' } })
    assert.ok(okPayload, `v${v} 应可读`)
    assert.equal(okPayload.v, v)
    assert.deepEqual(okPayload.tv, { n: '白露' })
  }
  assert.equal(normalizeSharePayload({ ...base, v: 4, tv: { n: 'x' } }), null)
})

test('v3：tv 脏形态（非对象/非字符串 n/空串）安全丢弃', () => {
  const base = { v: 3, t: 'T', at: 1, m: [{ r: 'u', x: 'a' }] }
  for (const tv of [undefined, null, 'str', {}, { n: 5 }, { n: '   ' }]) {
    const p = normalizeSharePayload({ ...base, tv })
    assert.ok(p)
    assert.equal('tv' in p, false, JSON.stringify(tv))
  }
})

test('思维链开关：includeThinking=false 剔除 c、保留 k；默认保持旧行为', async () => {
  const { buildSharePayload } = await import('../src/services/share/payload.ts')
  const turns = [
    { r: 'u', x: '问' },
    { r: 'a', x: '答', c: 'THINK-文本', k: [{ n: 'bash', s: 'ok', d: 'ls', r: 'file' }] },
  ]
  const on = buildSharePayload('t', turns, 1, undefined, undefined, undefined, null)
  assert.equal(on.m[1].c, 'THINK-文本', '默认开=保持旧行为')
  const off = buildSharePayload('t', turns, 1, undefined, undefined, undefined, null, false)
  assert.equal(off.m[1].c, undefined, '关闭后剔除思维链')
  assert.deepEqual(off.m[1].k, turns[1].k, '工具链保留')
  assert.equal(off.m[0].x, '问', '用户轮不动')
  // 关闭后 round-trip 消毒仍可读
  const { normalizeSharePayload } = await import('../src/services/share/payload.ts')
  const back = normalizeSharePayload(JSON.parse(JSON.stringify(off)))
  assert.equal(back ? back.m[1].c : undefined, undefined)
})

test('旧载荷（含 c）读取不受开关影响', async () => {
  const { normalizeSharePayload } = await import('../src/services/share/payload.ts')
  const legacy = {
    v: 2,
    t: '旧',
    at: 1,
    m: [
      { r: 'u', x: '问' },
      { r: 'a', x: '答', c: 'LEGACY-THINK' },
    ],
  }
  const parsed = normalizeSharePayload(legacy)
  assert.ok(parsed)
  assert.equal(parsed.m[1].c, 'LEGACY-THINK', '旧链接思维链照常可读')
})

// 2.7.58：分享携带用户发送的图片
test('shareTurns：imagesFor 为用户轮附加图片，空正文有图也成轮', () => {
  const img = { d: 'data:image/jpeg;base64,QUJD' }
  const messages = [
    { id: 'u1', role: 'user', content: '看图', files: [{ id: 'f1', isImage: true, name: 'a.png' }], createdAt: 0, parentId: null },
    { id: 'u2', role: 'user', content: '', files: [{ id: 'f2', isImage: true, name: 'b.png' }], createdAt: 0, parentId: null },
  ]
  const turns = shareTurns(messages, null, (message) =>
    message.files.map((file) => (file.id === 'f1' || file.id === 'f2' ? img : null)).filter(Boolean)
  )
  assert.equal(turns.length, 2)
  assert.deepEqual(turns[0], { r: 'u', x: '看图', i: [img], f: ['a.png'] })
  // 空正文但有图 → 仍产出轮次
  assert.deepEqual(turns[1], { r: 'u', x: '', i: [img], f: ['b.png'] })
})

test('shareTurns：无 imagesFor 时行为不变（空正文跳过、无 i 字段）', () => {
  const messages = [
    { id: 'u1', role: 'user', content: '只有字', files: [], createdAt: 0, parentId: null },
    { id: 'u2', role: 'user', content: '', files: [{ id: 'f1', isImage: true, name: 'a.png' }], createdAt: 0, parentId: null },
  ]
  const turns = shareTurns(messages, null)
  assert.deepEqual(turns, [{ r: 'u', x: '只有字' }])
})

test('normalizeSharePayload：图片往返，非 data URL / 超限 / 超量丢弃', () => {
  const good = { d: 'data:image/jpeg;base64,QUJD', n: 'shot.png' }
  const payload = normalizeSharePayload({
    v: 3,
    t: 'x',
    at: 0,
    m: [
      {
        r: 'u',
        x: '图',
        i: [
          good,
          { d: 'javascript:alert(1)' },
          { d: 'data:image/png;base64,' + 'A'.repeat(900_001) },
          { d: 'data:image/webp;base64,RE9O' },
          { d: 'data:image/webp;base64,WElZ' },
          { d: 'data:image/webp;base64,0kVY' },
          { d: 'data:image/webp;base64,00tY' },
        ],
      },
    ],
  })
  assert.equal(payload.m[0].i.length, 4)
  assert.deepEqual(payload.m[0].i[0], good)
  // 顺序保留、非法项剔除、上限 4
  assert.equal(payload.m[0].i[1].d, 'data:image/webp;base64,RE9O')
})

test('normalizeSharePayload：无图片字段不受影响，图片经编解码完整往返', () => {
  const source = buildSharePayload('带图', [{ r: 'u', x: '看', i: [{ d: 'data:image/jpeg;base64,QUJD' }] }])
  assert.deepEqual(decodeSharePayload(encodeSharePayload(source)), source)
  const plain = normalizeSharePayload({ v: 3, t: 'x', at: 0, m: [{ r: 'u', x: 'a' }] })
  assert.equal(plain.m[0].i, undefined)
})

test('buildSharePayload：关闭思维链仍保留用户图片', () => {
  const turns = [
    { r: 'u', x: '看', i: [{ d: 'data:image/jpeg;base64,QUJD' }] },
    { r: 'a', x: '答', c: '思路' },
  ]
  const payload = buildSharePayload('t', turns, 0, undefined, undefined, undefined, null, false)
  assert.deepEqual(payload.m[0].i, [{ d: 'data:image/jpeg;base64,QUJD' }])
  assert.equal(payload.m[1].c, undefined)
})

// 2.7.59：分享带图开关同时附文件名（只有名字没有内容）
test('shareTurns：开启图片回调时同步带出全部附件文件名', () => {
  const img = { d: 'data:image/jpeg;base64,QUJD' }
  const messages = [
    {
      id: 'u1',
      role: 'user',
      content: '看文件',
      files: [
        { id: 'f1', isImage: true, name: 'pic.png' },
        { id: 'f2', isImage: false, name: ' 报告.pdf ' },
        { id: 'f3', isImage: false, name: '' },
      ],
      createdAt: 0,
      parentId: null,
    },
  ]
  const turns = shareTurns(messages, null, () => [img])
  assert.deepEqual(turns[0].f, ['pic.png', '报告.pdf'])
  // 无回调（开关关）→ 不带文件名
  assert.equal(shareTurns(messages, null)[0].f, undefined)
})

test('normalizeSharePayload：文件名过滤非字符串/空白、截断长度与个数', () => {
  const many = Array.from({ length: 12 }, (_, i) => 'x'.repeat(140) + i)
  const payload = normalizeSharePayload({
    v: 3,
    t: 'x',
    at: 0,
    m: [{ r: 'u', x: 'a', f: [...many, '', '  ', 42, null, 'ok.txt'] }],
  })
  assert.equal(payload.m[0].f.length, 8)
  assert.equal(payload.m[0].f[0].length, 120)
  const single = normalizeSharePayload({ v: 3, t: 'x', at: 0, m: [{ r: 'u', x: 'a', f: ['ok.txt'] }] })
  assert.deepEqual(single.m[0].f, ['ok.txt'])
  const bad = normalizeSharePayload({ v: 3, t: 'x', at: 0, m: [{ r: 'u', x: 'a', f: 'nope' }] })
  assert.equal(bad.m[0].f, undefined)
})
