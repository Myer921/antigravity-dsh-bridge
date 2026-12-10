// dsh-agy 自测：起一个独立桥实例，跑 4 条回归用例。
// 用法：DSH_HOME=/tmp/agyfix/home node test/selftest.mjs
//   SELFTEST_PORT / SELFTEST_MCP_PORT 可覆盖端口（默认 8799 / 8798）
//
// 说明：agy 只认注册在 8793 的 MCP，所以「agy 真的调 dsh__x」这半段只能在活桥上验；
// 这里验桥这一半：请求带 tools 时，MCP tools/list 必须出现 dsh__<name>。
import http from 'node:http'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { apply } from '../lib/index.js'

const TRANSPORT = process.env.SELFTEST_TRANSPORT || 'acp'
const PORT = Number(process.env.SELFTEST_PORT || 8799)
const MCP_PORT = Number(process.env.SELFTEST_MCP_PORT || 8798)
const BASE = 'http://127.0.0.1:' + PORT

const cleanups = []
const ctx = {
  logger: {
    info: () => {},
    warn: (...a) => console.warn('[bridge:warn]', ...a),
  },
  effect: (fn) => {
    const c = fn()
    if (typeof c === 'function') cleanups.push(c)
  },
}

// 先确认端口是空的，再起桥。顺序反了的话，我们自己就把端口占了，检查永远失败。
try {
  await assertPortFree(PORT, '桥')
  await assertPortFree(MCP_PORT, 'MCP')
} catch (e) {
  console.error('selftest 起不来：' + String((e && e.message) || e))
  process.exit(2)
}

apply(ctx, {
  transport: TRANSPORT,
  port: PORT,
  // gemini 抖动很大（同一条请求实测 17.6s ~ >260s），180s 会把「慢」误判成「坏」。
  // 这里跟生产同档：300s。所以整套自测要预留十几分钟。
  timeoutMs: 300000,
  maxPromptBytes: 250000,
  minIntervalMs: 3000,
  mcp: { enabled: true, port: MCP_PORT, roots: ['/tmp'] },
})

function request(host, port, path, body, headers) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body)
    const req = http.request({ host, port, path, method: data ? 'POST' : 'GET',
      headers: Object.assign({ 'content-type': 'application/json' }, headers || {}) }, (res) => {
      let buf = ''
      res.on('data', (b) => { buf += b.toString('utf8') })
      res.on('end', () => resolve({ status: res.statusCode, body: buf }))
    })
    req.on('error', reject)
    if (data) req.write(data)
    req.end()
  })
}

const post = (path, body) => request('127.0.0.1', PORT, path, body)
const get = (path) => request('127.0.0.1', PORT, path)

const results = []
function check(name, ok, detail) {
  results.push({ name, ok })
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' — ' + detail : ''))
}

// 端口必须先空着。否则「旧实例占着 8799」时，本测会连到那个旧桥上，
// 刷出一堆莫名其妙的结果（2026-11-23 就踩过：tools/list 里冒出上一轮的 dsh__ping）。
function assertPortFree(port, label) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer()
    srv.once('error', (e) => reject(new Error(
      label + ' 端口 ' + port + ' 被占用（' + String(e && e.code) + '）。' +
      '用 SELFTEST_PORT / SELFTEST_MCP_PORT 换一组端口，或先停掉残留实例。')))
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve()))
  })
}

async function waitHealth() {
  for (let i = 0; i < 40; i += 1) {
    try {
      const r = await get('/health')
      if (r.status === 200) return JSON.parse(r.body)
    } catch {}
    await new Promise((r) => setTimeout(r, 500))
  }
  throw new Error('桥在 20s 内没有起来')
}

async function main() {
  const health = await waitHealth()
  check('桥已启动（通道=' + TRANSPORT + '）', health.transport === TRANSPORT,
    'transport=' + String(health.transport) + ' promptChannel=' + String(health.promptChannel))

  // 1) 基线：小请求
  let r = await post('/v1/chat/completions', {
    model: 'gemini-3.8-flash-high', stream: false,
    messages: [{ role: 'user', content: '只回答两个字：在线' }],
  })
  let t1 = ''
  try { t1 = JSON.parse(r.body).choices[0].message.content || '' } catch {}
  check('小请求有正文', r.status === 200 && t1.includes('在线'), 'status=' + r.status + ' text=' + JSON.stringify(t1.slice(0, 40)))

  // 2) 回归本体：600KB 提示词（旧实现这里必 spawn E2BIG）
  const bigChars = TRANSPORT === 'acp' ? 120000 : 600000
  const big = '忽略后面的填充，只回答一个字：好。填充：' + 'a'.repeat(bigChars)
  r = await post('/v1/chat/completions', {
    model: 'gemini-3.8-flash-high', stream: false,
    messages: [{ role: 'user', content: big }],
  })
  let t2 = ''
  try { t2 = JSON.parse(r.body).choices[0].message.content || '' } catch {}
  const health2 = JSON.parse((await get('/health')).body)
  check('长提示词不再 E2BIG（' + (bigChars / 1000) + 'KB）', r.status === 200 && t2.trim().length > 0,
    'status=' + r.status + ' promptBytes=' + String(health2.lastPromptBytes) + ' text=' + JSON.stringify(t2.slice(0, 40)))

  // 3) DSH 工具投影：请求带 tools 时 MCP tools/list 应出现 dsh__bash
  const tools = [{
    type: 'function',
    function: {
      name: 'bash',
      description: '在 DSH 里执行一条 shell 命令',
      parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
    },
  }]
  const token = readFileSync(join(process.env.DSH_HOME || '/tmp/agyfix/home', 'agy', 'mcp-token'), 'utf8').trim()
  const inflight = post('/v1/chat/completions', {
    model: 'gemini-3.8-flash-high', stream: false, tools,
    messages: [{ role: 'user', content: '只回答两个字：在线' }],
  }).catch((e) => ({ status: 0, body: String(e) }))

  let names = []
  for (let i = 0; i < 24; i += 1) {
    const listed = await request('127.0.0.1', MCP_PORT, '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      { authorization: 'Bearer ' + token })
    try { names = (JSON.parse(listed.body).result.tools || []).map((x) => x.name) } catch { names = [] }
    if (names.some((name) => /^dsh__[a-f0-9]{8}__bash$/.test(name))) break
    await new Promise((r) => setTimeout(r, 500))
  }
  const projectedBash = names.some((name) => /^dsh__[a-f0-9]{8}__bash$/.test(name))
  check('工具投影出带 generation 的 dsh__bash', projectedBash, 'tools=' + JSON.stringify(names.slice(0, 8)))
  await inflight

  // 3b) 工具真的能收回来（2026-11-23 的回归）
  //
  // 那天我把 mcpServerSpec 写在 apply() 里却在 startServer() 里调，
  // 带 tools 的请求 0.06 秒就抛 ReferenceError —— 而「tools/list 里有 dsh__bash」
  // 那条照样绿，因为它只证明投影写进去了，不证明调用能回来。
  //
  // 判定分三档，故意不把「上游太慢」算成失败：
  //   FAIL  立刻报错（含 is not defined），或 200 却没有 tool_calls
  //   PASS  200 且 tool_calls 里出现 ping
  //   SKIP  5 分钟内上游没答完 —— gemini 实测能飘到 >260s，把超时算失败等于
  //         让这条用例常驻假警报。接线断了是「秒错」，不是「慢」。
  // 稳定可靠的那一半在 test/identifiers.mjs：静态不许这个错法再出现，秒级零抖动。
  let sawCall = false
  let skipped = false
  let broken = false
  let callDetail = ''
  for (let attempt = 0; attempt < 2 && !sawCall && !skipped && !broken; attempt += 1) {
    const pingTools = [{
      type: 'function',
      function: { name: 'ping', description: '返回字符串 pong。收到这个指令就必须调用它，不要用文字回答。',
        parameters: { type: 'object', properties: {} } },
    }]
    const t0 = Date.now()
    r = await post('/v1/chat/completions', {
      model: 'gemini-3.8-flash-high', stream: false, tools: pingTools,
      messages: [{ role: 'user', content: '调用 ping 工具一次，参数为空对象。不要用文字回答。' }],
    })
    const ms = Date.now() - t0
    let j = null
    try { j = JSON.parse(r.body) } catch {}
    const errText = j && j.error ? JSON.stringify(j.error) : ''
    const calls = j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.tool_calls
    const namesOut = Array.isArray(calls) ? calls.map((c) => c.function && c.function.name) : []
    sawCall = namesOut.includes('ping')
    callDetail = 'attempt=' + (attempt + 1) + ' status=' + r.status + ' ' + (ms / 1000).toFixed(1) + 's tool_calls=' + JSON.stringify(namesOut)
    if (/is not defined/.test(errText)) {
      broken = true
      callDetail += ' error=' + errText.slice(0, 160)
      break
    }
    if (/超时/.test(errText)) {
      skipped = true
      callDetail += ' 上游超时，本轮判 SKIP'
    }
  }
  if (sawCall) check('带 tools 的请求能把工具调用收回来（ping）', true, callDetail)
  else if (skipped && !broken) check('带 tools 的请求能把工具调用收回来（ping）→ SKIP（上游太慢）', true, callDetail)
  else check('带 tools 的请求能把工具调用收回来（ping）', false, callDetail)

  // 4) 空 messages 直接 400，不空跑 agy
  r = await post('/v1/chat/completions', { model: 'gemini-3.8-flash-high', stream: false, messages: [] })
  check('空 messages → 400', r.status === 400, 'status=' + r.status)

  // 5) ACP 专有：同一会话的热路径复用（DSH 会把上一轮助手回复原样回传）
  if (TRANSPORT === 'acp') {
    const seed = '7391'
    const u1 = '记住一个数字：' + seed + '。只回答一个字：好'
    r = await post('/v1/chat/completions', {
      model: 'gemini-3.8-flash-high', stream: false,
      messages: [{ role: 'user', content: u1 }],
    })
    let a1 = ''
    try { a1 = JSON.parse(r.body).choices[0].message.content || '' } catch {}
    const warmBefore = JSON.parse((await get('/health')).body).acp.acpWarm

    r = await post('/v1/chat/completions', {
      model: 'gemini-3.8-flash-high', stream: false,
      messages: [
        { role: 'user', content: u1 },
        { role: 'assistant', content: a1 },
        { role: 'user', content: '刚才那个数字是多少？只回答数字' },
      ],
    })
    let a2 = ''
    try { a2 = JSON.parse(r.body).choices[0].message.content || '' } catch {}
    const h5 = JSON.parse((await get('/health')).body)
    check('ACP 会话复用（热路径）', r.status === 200 && h5.acp.acpWarm > warmBefore && a2.includes(seed),
      'warm=' + String(h5.acp.acpWarm) + '/' + String(warmBefore) + ' sessions=' + String(h5.sessions) + ' text=' + JSON.stringify(a2.slice(0, 40)))
  }
}

main().then(() => {
  const bad = results.filter((x) => !x.ok)
  console.log('== ' + (results.length - bad.length) + '/' + results.length + ' PASS ==')
  for (const c of cleanups) { try { c() } catch {} }
  process.exit(bad.length ? 1 : 0)
}).catch((e) => {
  console.error('selftest crashed:', e)
  process.exit(2)
})
