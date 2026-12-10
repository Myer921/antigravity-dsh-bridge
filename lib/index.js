/**
 * antigravity-dsh-bridge — agy CLI 与 DSH 的双向桥。
 *
 * 三条链路：
 *   1. 模型供应：DSH(pi-ai) → /v1/chat/completions → agy -p → 上游
 *   2. AGY 用 DSH：agy 通过 MCP 调 dsh_* 工具（只读 + 写 + bash，全部受策略与审计约束）
 *   3. DSH 用 DSH 工具（真回环）：DSH 把 tools 发给本桥 → 投影成 MCP 工具 → agy 调用时
 *      不执行，而是记录 → 本桥把它翻译成 OpenAI tool_calls 交回 DSH，由 DSH 用自己的
 *      审批/沙箱真正执行，结果在下一轮作为 tool 消息回流。
 *
 * 思考透传：agy 的 stream-json 不含推理正文（只有 thinking_tokens 计数），因此改用
 * 约定标记——模型把推理写进 <thinking>…</thinking>，本桥拆成 reasoning_content 流，
 * DSH 侧即渲染为可折叠的思考块。
 *
 * 2026-11-20 修：提示词不再走 argv，改走 stdin NDJSON。
 *   Linux 单个命令行参数上限 MAX_ARG_STRLEN = 131072 字节；旧实现 args = ['-p', prompt]，
 *   只要提示词（按字节）超过这个数就 spawn E2BIG —— 长对话必炸，而且因为 SSE 头先发了
 *   200，DSH 侧只看到一个空回答（EMPTY_RESPONSE），真因被吞掉。
 *   现在：agy --input-format stream-json -p= … ，提示词作为一行
 *   {"event":"user","message":…} 从 stdin 送入，写完即 EOF。
 */
import http from 'node:http'
import { spawn } from 'node:child_process'
import { createMcpServer } from './mcp.js'
import { createAcpTransport, AcpUnavailableError, AcpRetryableError } from './acp.js'
import { createAgyRuntime, createRootStore } from './runtime.js'
import { createQuotaReader } from './quota.js'
import { createPromptFilter } from './prompt-filter.js'
import { ImageError, imageBlocksFromMessages, imageBytes } from './images.js'
import { registerControlApi } from './control-api.js'
import { chmodSync, readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import os from 'node:os'

export const name = 'agy-bridge'
export const inject = []

const PACKAGE_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version

const DEFAULTS = {
  host: '127.0.0.1',
  port: 8792,
  binary: 'agy',
  bridgeToken: '',
  allowRemote: false,
  // gemini 系可经本机反代/代理转发：实测代理下 ACP 首字明显早于直连，但单次读数抖动很大
  // （同一条短请求从十几秒到数分钟都有），别拿一次结果下结论。
  // 留空表示直连，并清掉宿主环境里残留的 PROXY 变量，避免被带进死代理。
  // 只有 model 以 gemini 开头时才注入该代理（见 acp.js / quota.js 的 envFor）。
  proxyUrl: '',
  geminiModels: ['gemini-3.8-flash-high', 'gemini-3.8-flash-medium', 'gemini-3.8-flash-low'],
  // 预算按「字节」算。取值只受上游上下文限制（1M token）约束，不再受 argv 限制。
  maxPromptBytes: 400000,
  maxBodyBytes: 24 * 1024 * 1024,
  imageMaxCount: 8,
  imageMaxBytesEach: 8 * 1024 * 1024,
  imageMaxTotalBytes: 20 * 1024 * 1024,
  minIntervalMs: 1000,
  prewarmSessions: true,
  prewarmDelayMs: 10000,
  // 同时允许几路 agy 在跑。全局串行时，一个后台小请求（标题生成之类短超时调用）
  // 会把用户请求排在后面几十秒——这正是「第一轮正常、后续内容无法处理」的元凶之一。
  maxConcurrent: 3,
  timeoutMs: 300000,
  firstTokenTimeoutMs: 90000,
  firstTokenRetries: 1,
  quotaCacheMs: 60000,
  quotaTimeoutMs: 15000,
  promptFilter: {
    enabled: true,
    provider: 'agy',
    sectionPrefixes: ['uncensored:'],
    sectionNames: [],
    messageSourceKinds: ['refusal-retry'],
  },
  modelTools: true,
  thinking: true,
  // 'acp'   = 常驻 agy acp 进程（上下文托管、可取消、工具按会话注入），起不来时自动回落 print
  // 'print' = 每轮一个 agy -p 进程，历史整段重放（保留作兜底）
  transport: 'acp',
  acpPermission: 'allow',
  acpMode: 'auto',
  mcp: { enabled: true, host: '127.0.0.1', port: 8793, roots: [], allowWrite: false, allowBash: false },
}

// 只作说明用：超过这个字节数的单参数会让 spawn 抛 E2BIG。
const ARGV_SINGLE_LIMIT = 131072


function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((c) => {
    if (!c || typeof c !== 'object') return ''
    if (c.type === 'text') return c.text || ''
    if (c.type === 'image' || c.type === 'image_url') return ''
    return ''
  }).join('')
}

function byteLen(s) {
  return Buffer.byteLength(String(s), 'utf8')
}

// 按 UTF-8 字节从中间截断，保留头尾，且不在半个字符处切开。
function middleTruncate(s, maxBytes, note) {
  const src = String(s)
  if (byteLen(src) <= maxBytes) return src
  const room = Math.max(0, maxBytes - byteLen(note))
  const headBytes = Math.floor(room * 0.3)
  const tailBytes = room - headBytes
  const buf = Buffer.from(src, 'utf8')
  const head = buf.subarray(0, headBytes).toString('utf8').replace(/\uFFFD+$/, '')
  const tailStart = Math.max(headBytes, buf.length - tailBytes)
  const tail = buf.subarray(tailStart).toString('utf8').replace(/^\uFFFD+/, '')
  return head + note + tail
}

function buildPrompt(messages, cfg, runtime) {
  const list = runtime.filterLegacyMessages(Array.isArray(messages) ? messages : [])
  const systems = []
  const turns = []
  let lastCallName = ''
  for (const m of list) {
    const t = textOf(m && m.content).trim()
    if (m && m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const fn = m.tool_calls[0] && m.tool_calls[0].function
      lastCallName = (fn && fn.name) || ''
      continue
    }
    if (m && m.role === 'tool') {
      // 不写成"协议块"，而是作为助手那一轮的真实结果续写，避免被当成注入
      if (t) turns.push({ role: '助手', text: (lastCallName ? '（调用 ' + lastCallName + ' 的结果）' : '（工具结果）') + t })
      continue
    }
    if (!t) continue
    if (m.role === 'system') systems.push(t)
    else turns.push({ role: m.role === 'assistant' ? '助手' : '用户', text: t })
  }

  // ACP 直接提供 agent_thought_chunk，不需要提示模型自己写 <thinking>。
  // print 的 stream-json 通常只有 thinking_tokens 计数；仅在显式 print 模式下保留标记兜底。
  const rules = []
  if (cfg.thinking && cfg.transport === 'print') rules.push('你的内部推理必须写在 <thinking> 与 </thinking> 之间，之后才是给用户的正式回答；没有推理时不要输出这个标记。')
  if (cfg.modelTools) rules.push('需要操作文件或执行命令时，使用 DSH 提供的工具（dsh_ 开头的 MCP 工具，或本次请求附带的 dsh__* 工具）；路径用相对工作区根的相对路径。不要用你自己内置的工具绕过。')
  else rules.push('不要调用任何工具，不要读取或修改文件，不要执行命令。')
  rules.push('面向用户的回答用简体中文。')

  const head = systems.length ? '【系统指令】\n' + systems.join('\n\n') + '\n\n' : ''
  const last = turns.length ? turns.pop() : { role: '用户', text: '（无内容）' }
  const askTail = '\n\n要求：' + rules.join('')
  const budget = Math.max(8000, Number(cfg.maxPromptBytes) || DEFAULTS.maxPromptBytes)

  const compose = (historyTurns) => {
    const historyText = historyTurns.length
      ? '【对话历史】\n' + historyTurns.map((x) => '【' + x.role + '】\n' + x.text).join('\n\n') + '\n\n'
      : ''
    return head + historyText + '【当前请求】\n' + last.text + askTail
  }

  let kept = turns.slice()
  let droppedTurns = 0
  let text = compose(kept)
  // 超预算时先丢最老的历史（旧实现的 slice 是从头切，砍掉的恰好是当前请求，属于 bug）
  if (byteLen(text) > budget) {
    const recent = turns.slice(-4)
    droppedTurns = turns.length - recent.length
    kept = recent
    text = compose(kept)
  }
  if (byteLen(text) > budget) {
    droppedTurns = turns.length
    kept = []
    text = compose(kept)
  }
  let truncated = false
  if (byteLen(text) > budget) {
    // 当前请求本身就超长：只截中段，头（系统指令）与尾（当前请求末段 + 要求）都保留
    const note = '\n…[中段内容已截断]…\n'
    const fixedBytes = byteLen(compose(kept))
    const roomForLast = Math.max(1000, budget - fixedBytes + byteLen(last.text))
    const shortened = middleTruncate(last.text, roomForLast, note)
    truncated = shortened !== last.text
    last.text = shortened
    text = compose(kept)
    if (byteLen(text) > budget) {
      text = middleTruncate(text, budget, note)
      truncated = true
    }
  }
  const images = imageBlocksFromMessages(list.filter(m => m && m.role !== 'system'), cfg)
  return { text, bytes: byteLen(text), droppedTurns, truncated, images }
}

const chunkLine = (obj) => 'data: ' + JSON.stringify(obj) + '\n\n'

function splitThinking() {
  // ACP 有时直接给 agent_thought_chunk，有时把思考写进普通正文。
  // 这里只识别明确的思考/答案标题，避免把普通 Markdown 误拆成推理。
  const openMarkers = [
    '<thinking>', '### 思考过程', '## 思考过程', '# 思考过程',
    '**思考过程**', '**思考过程：**', '**Reasoning:**', 'Reasoning:', 'Thought:',
  ]
  const closeMarkers = [
    '</thinking>', '### 最终答案', '### 计算答案', '### 计算结果', '### 答案', '### 回答', '### 结论',
    '## 答案', '## 回答', '**最终答案**', '**最终答案：**', '**答案**', '**答案：**', '**回答**', 'Final answer:', 'Answer:',
  ]
  const maxMarkerLength = markers => Math.max(...markers.map(marker => marker.length))
  const findMarker = (text, markers) => {
    let index = -1
    let marker = ''
    for (const candidate of markers) {
      const found = text.indexOf(candidate)
      if (found >= 0 && (index < 0 || found < index)) { index = found; marker = candidate }
    }
    return { index, marker }
  }
  let buf = ''
  let mode = 'before'
  return {
    push(text, emit) {
      buf += text
      for (;;) {
        if (mode === 'before') {
          const open = findMarker(buf, openMarkers)
          if (open.index >= 0) {
            if (open.index > 0) emit('content', buf.slice(0, open.index))
            buf = buf.slice(open.index + open.marker.length)
            mode = 'thinking'
            continue
          }
          const keep = maxMarkerLength(openMarkers) - 1
          if (buf.length > keep) { emit('content', buf.slice(0, buf.length - keep)); buf = buf.slice(-keep) }
          return
        }
        if (mode === 'thinking') {
          const close = findMarker(buf, closeMarkers)
          if (close.index >= 0) {
            if (close.index > 0) emit('reasoning', buf.slice(0, close.index))
            buf = buf.slice(close.index + close.marker.length)
            mode = 'after'
            continue
          }
          const keep = maxMarkerLength(closeMarkers) - 1
          if (buf.length > keep) { emit('reasoning', buf.slice(0, buf.length - keep)); buf = buf.slice(-keep) }
          return
        }
        if (buf) { emit('content', buf); buf = '' }
        return
      }
    },
    flush(emit) {
      if (!buf) return
      emit(mode === 'thinking' ? 'reasoning' : 'content', buf)
      buf = ''
    },
  }
}

function runAgy(model, prompt, cfg, onEvent, hooks, images = []) {
  return new Promise((resolve, reject) => {
    const gemini = cfg.geminiModels.includes(model)
    const env = { ...process.env }
    // 只有显式配了 proxyUrl 才注入代理；空值一律直连，
    // 并且把宿主环境里可能残留的 PROXY 变量清掉（否则同样会把请求带进死代理）。
    if (gemini && cfg.proxyUrl) {
      env.HTTPS_PROXY = cfg.proxyUrl; env.HTTP_PROXY = cfg.proxyUrl
      env.https_proxy = cfg.proxyUrl; env.http_proxy = cfg.proxyUrl
    } else {
      for (const k of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy', 'ALL_PROXY', 'all_proxy']) delete env[k]
    }
    // 打印模式 + 空的首轮提示词：真正的内容从 stdin 的一行 NDJSON 进来。
    const args = ['--input-format', 'stream-json', '--output-format', 'stream-json',
      '--model', model, '--disable-slash-commands', '-p=']
    if (cfg.modelTools) args.push('--dangerously-skip-permissions', '--sandbox')

    let child
    try {
      child = spawn(cfg.binary, args, { env, stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (e) {
      reject(e)
      return
    }

    // 客户端断开就杀掉 agy 子进程：否则它会继续跑满超时、占着并发槽位，
    // 后面的请求全被堵住（实测一次被放弃的请求能把后续请求推迟 50 秒）。
    let aborted = false
    const abort = (why) => {
      if (aborted) return
      aborted = true
      try { child.kill('SIGKILL') } catch {}
      reject(new Error(why || '客户端已断开，已中止 agy'))
    }
    if (hooks && typeof hooks.onSpawn === 'function') hooks.onSpawn(abort)

    let buf = ''
    let usage = null
    let finalStatus = null
    let finalError = null
    let stderrTail = ''
    let started = false
    const timer = setTimeout(() => { try { child.kill('SIGKILL') } catch {} ; reject(new Error('agy timeout after ' + cfg.timeoutMs + 'ms')) }, cfg.timeoutMs)

    const markStart = () => {
      if (started) return
      started = true
      onEvent('start')
    }

    const handle = (obj) => {
      if (obj.event === 'init') {
        markStart()
        return
      }
      if (obj.event === 'step_update') {
        markStart()
        const s = obj.step_update || {}
        if (s.text_delta) onEvent('text', s.text_delta)
        if (s.thinking_delta) onEvent('reasoning', s.thinking_delta)
        else if (s.thought_delta) onEvent('reasoning', s.thought_delta)
        else if (s.reasoning_delta) onEvent('reasoning', s.reasoning_delta)
        if (s.usage) usage = s.usage
      } else if (obj.event === 'result') {
        markStart()
        const r = obj.result || {}
        finalStatus = r.status
        if (r.usage) usage = { ...usage, ...r.usage }
        if (r.status !== 'SUCCESS') finalError = r.error || 'agy returned non-success'
      }
    }
    child.stdout.on('data', (b) => {
      buf += b.toString('utf8')
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1)
        if (!line.startsWith('{')) continue
        try { handle(JSON.parse(line)) } catch {}
      }
    })
    child.stderr.on('data', (b) => {
      stderrTail = (stderrTail + b.toString('utf8')).slice(-2000)
      // agy 升级后若改了 event 名，会静默 ignore：这类警告必须变成真错误
      if (stderrTail.includes('unsupported stream input message event')) {
        finalError = 'agy 不认这版 stdin 事件格式：' + stderrTail.trim().slice(-160)
      }
      if (stderrTail.includes('flag provided but not defined')) {
        finalError = 'agy 不支持 --input-format stream-json，桥无法送提示词：' + stderrTail.trim().slice(-160)
      }
    })
    // agy 提前退出时写 stdin 会 EPIPE，别把宿主进程炸掉
    child.stdin.on('error', () => {})
    try {
      const content = prompt ? [{ type: 'text', text: prompt }, ...images] : images
      child.stdin.end(JSON.stringify({ event: 'user', message: { role: 'user', content } }) + '\n')
    } catch (e) {
      clearTimeout(timer)
      reject(e)
      return
    }
    child.on('error', (e) => { clearTimeout(timer); reject(e) })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (aborted) return
      if (finalStatus === 'SUCCESS') return resolve({ usage })
      const tail = stderrTail.trim()
      reject(new Error(finalError || ('agy exited ' + code + (tail ? ': ' + tail.slice(-300) : ''))))
    })
  })
}

// 插件热重载时旧实例可能还没释放端口：EADDRINUSE 就等一会儿重试，别静默死掉。
function listenWithRetry(server, host, port, logger, label, onStatus) {
  let attempt = 0
  let disposed = false
  const timers = new Set()
  const sockets = new Set()
  server.on('connection', socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  const attemptListen = () => {
    if (disposed) return
    attempt += 1
    const onError = (e) => {
      server.removeListener('listening', onListening)
      if (disposed) return
      if (e && e.code === 'EADDRINUSE' && attempt < 3) {
        const reason = '端口仍被占用（第 ' + attempt + ' 次），1.5s 后重试'
        if (onStatus) onStatus({ ready: false, error: reason })
        logger.info('dsh-agy: %s 端口 %s:%d %s', label, host, port, reason)
        const timer = setTimeout(() => { timers.delete(timer); attemptListen() }, 1500)
        timers.add(timer)
        return
      }
      const reason = String((e && e.message) || e)
      if (onStatus) onStatus({ ready: false, error: reason })
      logger.warn('dsh-agy: %s 监听 %s:%d 失败：%s', label, host, port, reason)
    }
    const onListening = () => {
      server.removeListener('error', onError)
      if (disposed) return
      if (onStatus) onStatus({ ready: true, error: null })
      logger.info('dsh-agy: %s on http://%s:%d', label, host, port)
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, host)
  }
  server.__agyDispose = () => {
    if (disposed) return
    disposed = true
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
    for (const socket of sockets) socket.destroy()
    sockets.clear()
    try { server.close() } catch {}
  }
  attemptListen()
  return server
}

function readRequestBody(req, res, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let settled = false
    req.on('data', chunk => {
      if (settled) return
      size += chunk.length
      if (size > limit) {
        settled = true
        res.writeHead(413, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: { message: 'request body too large', type: 'agy_error' } }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', error => {
      if (settled) return
      settled = true
      reject(error)
    })
  })
}

function toolsSignatureOf(tools) {
  const normalized = (Array.isArray(tools) ? tools : [])
    .filter(tool => tool && tool.type === 'function' && tool.function && tool.function.name)
    .map(tool => ({ name: tool.function.name, parameters: tool.function.parameters || { type: 'object', properties: {} } }))
    .sort((left, right) => left.name.localeCompare(right.name))
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex').slice(0, 16)
}

function startServer(ctx, runtime, cfg, admin, acp) {
  const prewarmTimers = new Set()
  let disposed = false
  const server = http.createServer((req, res) => {
    const url = req.url || '/'
    const hostHeader = String(req.headers.host || '').toLowerCase()
    const hostname = hostHeader.replace(/:\d+$/, '')
    const loopback = hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1'
    if (!loopback) {
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: { message: 'non-loopback host rejected', type: 'agy_error' } }))
      return
    }
    const origin = req.headers.origin
    if (origin) {
      try {
        if (!loopback || new URL(String(origin)).origin !== 'http://' + hostHeader) throw new Error('cross-origin')
      } catch {
        res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: { message: 'cross-origin request rejected', type: 'agy_error' } }))
        return
      }
    }
    if (cfg.bridgeToken && String(req.headers.authorization || '') !== 'Bearer ' + cfg.bridgeToken) {
      res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: { message: 'unauthorized', type: 'agy_error' } }))
      return
    }

    if (url.startsWith('/admin/roots')) {
      const auth = String(req.headers.authorization || '')
      if (auth !== 'Bearer ' + admin.token) {
        res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'unauthorized' })); return
      }
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ roots: admin.getRoots(), file: admin.file })); return
      }
      if (req.method === 'POST') {
        readRequestBody(req, res, 64 * 1024).then(raw => {
          try {
            const body = JSON.parse(raw || '{}')
            const roots = admin.setRoots(body.roots)
            res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, roots }))
          } catch (e) {
            const status = e && e.status ? e.status : 400
            res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: String((e && e.message) || e) }))
          }
        }).catch(() => {
          if (!res.headersSent) {
            res.writeHead(400, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: 'invalid request body' }))
          }
        })
        return
      }
    }

    if (req.method === 'GET' && (url === '/health' || url === '/')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(runtime.health())); return
    }

    if (req.method !== 'POST' || !url.startsWith('/v1/chat/completions')) {
      res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'not found' } })); return
    }

    readRequestBody(req, res, cfg.maxBodyBytes || 24 * 1024 * 1024).then(raw => {
      let payload
      try { payload = JSON.parse(raw || '{}') } catch {
        res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'invalid json' } })); return
      }
      const messages = Array.isArray(payload.messages) ? payload.messages : []
      if (messages.length === 0) {
        // 别空跑一次 agy：既烧额度又白等
        res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'messages 不能为空' } })); return
      }
      const model = String(payload.model || '')
      const wantStream = payload.stream !== false
      let built
      try {
        built = buildPrompt(messages, cfg, runtime)
      } catch (error) {
        runtime.noteImageError(error)
        const status = error instanceof ImageError ? error.status : 400
        const code = error instanceof ImageError ? error.code : 'BAD_REQUEST'
        const message = error instanceof ImageError ? error.message : 'agy 请求解析失败'
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ error: { message, type: 'agy_error', code } }))
        return
      }
      const prompt = built.text
      runtime.noteImages(built.images.length, imageBytes(built.images))
      const request = runtime.registerRequest(model)
      const id = request.id
      const created = Math.floor(Date.now() / 1000)
      const nativeTools = Array.isArray(payload.tools) ? payload.tools : []
      const toolsSignature = toolsSignatureOf(nativeTools)

      runtime.notePromptBytes(built.bytes)
      runtime.bindResponse(request, res)

      let abortedClient = false
      // 客户端断开（DSH 自己的超时/用户停止）→ 立刻杀掉 agy，别占着槽位
      res.on('close', () => {
        if (res.writableFinished) return
        abortedClient = true
        runtime.cancel(id, '客户端已断开，已中止 agy（不再占并发槽位）')
      })

      runtime.enqueue(async () => {
        if (abortedClient || request.cancelled) return
        // 发射间隔用"占位"方式推进：并发下每次也至少隔 minIntervalMs
        await runtime.reserveStart()
        if (abortedClient || request.cancelled) return
        const hasTools = nativeTools.length > 0
        let releaseTools = null
        if (hasTools) releaseTools = await runtime.acquireToolLock()
        if (abortedClient || request.cancelled) { if (releaseTools) releaseTools(); return }
        if (!runtime.beginRequest(request)) { if (releaseTools) releaseTools(); return }
        const t0 = Date.now()
        if (hasTools) runtime.setActiveTools(nativeTools, request)
        // 工具请求期间，MCP 侧记录到的投影调用要能立刻收尾本轮（ACP 下是 session/cancel）
        const runHooks = {
          onSpawn: (fn) => {
            request.abort = fn
            if (request.cancelled) { try { fn('agy 请求已取消') } catch {} }
          },
        }
        if (hasTools) runtime.setProjectedCallHook((name, args) => { try { runHooks.onProjectedCall && runHooks.onProjectedCall(name, args) } catch {} })
        if (built.droppedTurns > 0 || built.truncated) {
          ctx.logger.warn('dsh-agy: 提示词超预算（%d 字节），丢掉 %d 轮历史%s', built.bytes, built.droppedTurns, built.truncated ? '，当前请求做了中段截断' : '')
        }

        // SSE 头改成「第一个事件到了再发」：spawn 失败/认证失败这类首事件前故障
        // 才能变成真 502，而不是一个没有正文的 200（DSH 会判成 EMPTY_RESPONSE）。
        let headersSent = false
        let upstreamStarted = false
        const sendHeaders = () => {
          if (headersSent || !wantStream) return
          headersSent = true
          res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
          res.write(chunkLine({ id, object: 'chat.completion.chunk', created, model,
            choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] }))
        }
        let closed = false
        req.on('close', () => { closed = true })
        res.on('close', () => { if (!res.writableFinished) closed = true })
        const splitter = splitThinking()
        let text = ''
        let reasoning = ''

        const emitDelta = (kind, t) => {
          if (!t) return
          if (kind === 'reasoning') reasoning += t
          else text += t
          if (!wantStream || closed) return
          sendHeaders()
          const delta = kind === 'reasoning' ? { reasoning_content: t } : { content: t }
          res.write(chunkLine({ id, object: 'chat.completion.chunk', created, model,
            choices: [{ index: 0, delta, finish_reason: null }] }))
        }

        const emitReasoning = (t) => {
          if (!t) return
          reasoning += t
          if (!wantStream || closed) return
          sendHeaders()
          res.write(chunkLine({ id, object: 'chat.completion.chunk', created, model,
            choices: [{ index: 0, delta: { reasoning_content: t }, finish_reason: null }] }))
        }

        const runPrint = () => runAgy(model, prompt, cfg, (kind, t) => {
          if (kind === 'start') { upstreamStarted = true; sendHeaders(); return }
          if (kind === 'text') splitter.push(t, emitDelta)
          else if (kind === 'reasoning') emitReasoning(t)
        }, runHooks, built.images)

        try {
          // 通道选择：acp 优先（上下文托管、可取消），起不来就回落 print，失败原因进 /health
          let runResult
          let firstTokenRetryCount = 0
          if (acp) {
            const runAcp = () => acp.run({
              model, messages, prompt, timeoutMs: cfg.timeoutMs,
              // 没有工具的请求（纯聊天、标题生成）不挂 MCP：省掉那 ~38 秒的建会话开销。
              // 注意 mcpCfg / mcpServerSpec 都在 apply() 里，startServer 看不见，
              // 所以由 admin.mcpServersFor 带进来。
              mcpServers: admin.mcpServersFor ? admin.mcpServersFor(hasTools) : undefined,
              toolsSignature,
              maxPromptBytes: cfg.maxPromptBytes,
              firstTokenTimeoutMs: cfg.firstTokenTimeoutMs,
              onSession: info => runtime.bindGeneration(request, info.generation),
              onEvent: (kind, t) => {
                if (kind === 'start') { upstreamStarted = true; sendHeaders(); return }
                if (kind === 'text') splitter.push(t, emitDelta)
                else if (kind === 'reasoning') emitReasoning(t)
              },
              hooks: runHooks,
            })
            try {
              try {
                runResult = await runAcp()
              } catch (e) {
                const canRetry = e instanceof AcpRetryableError
                  && !abortedClient && !request.cancelled
                  && !text && runtime.activeCalls().length === 0
                  && firstTokenRetryCount < Math.max(0, Number(cfg.firstTokenRetries) || 0)
                if (!canRetry) throw e
                firstTokenRetryCount += 1
                runtime.noteFirstTokenRetry()
                runResult = await runAcp()
              }
            } catch (e) {
              if (e instanceof AcpUnavailableError && !abortedClient && !request.cancelled && !upstreamStarted && !hasTools) {
                runtime.noteFallback('ACP 不可用，已回落 print 通道：' + String((e && e.message) || e).slice(0, 200))
                runResult = await runPrint()
              } else {
                throw e
              }
            }
          } else {
            runResult = await runPrint()
          }
          const usage = runResult && runResult.usage
          splitter.flush(emitDelta)

          const u = usage ? {
            prompt_tokens: usage.input_tokens ?? 0,
            completion_tokens: usage.output_tokens ?? 0,
            total_tokens: usage.total_tokens ?? 0,
          } : undefined

          // 关键：把 agy 请求的 DSH 工具翻译回 OpenAI tool_calls，交给 DSH 执行
          const calls = hasTools ? runtime.activeCalls() : []
          if (calls.length > 0) {
            runtime.noteNativeCalls(calls.length)
            const toolCalls = calls.map((c, i) => ({
              index: i,
              id: c.id,
              type: 'function',
              function: { name: c.name, arguments: JSON.stringify(c.arguments ?? {}) },
            }))
            if (wantStream) {
              sendHeaders()
              if (closed) { res.end(); runtime.noteSucceeded(Date.now() - t0); return }
              res.write(chunkLine({ id, object: 'chat.completion.chunk', created, model,
                choices: [{ index: 0, delta: { tool_calls: toolCalls }, finish_reason: null }] }))
              res.write(chunkLine({ id, object: 'chat.completion.chunk', created, model,
                choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: u }))
              res.write('data: [DONE]\n\n'); res.end()
            } else {
              res.writeHead(200, { 'content-type': 'application/json' })
              res.end(JSON.stringify({ id, object: 'chat.completion', created, model,
                choices: [{ index: 0, message: { role: 'assistant', content: text || null,
                  ...(reasoning ? { reasoning_content: reasoning } : {}),
                  tool_calls: toolCalls.map(({ index, ...rest }) => rest) }, finish_reason: 'tool_calls' }], usage: u }))
            }
          } else if (wantStream) {
            sendHeaders()
            if (closed) { res.end(); runtime.noteSucceeded(Date.now() - t0); return }
            res.write(chunkLine({ id, object: 'chat.completion.chunk', created, model,
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: u }))
            res.write('data: [DONE]\n\n'); res.end()
          } else {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ id, object: 'chat.completion', created, model,
              choices: [{ index: 0, message: { role: 'assistant', content: text,
                ...(reasoning ? { reasoning_content: reasoning } : {}) }, finish_reason: 'stop' }], usage: u }))
          }
          runtime.noteSucceeded(Date.now() - t0)
        } catch (e) {
          if (abortedClient || request.cancelled) runtime.noteAborted()
          else runtime.noteFailed(String((e && e.message) || e).slice(0, 300))
          const reason = String((e && e.message) || e).slice(0, 300)
          try { ctx.logger.warn('dsh-agy: 失败 model=%s promptBytes=%d: %s', model, built.bytes, reason) } catch {}
          if (!headersSent) {
            // 首事件前就失败：给真 502 + 原因，DSH 会把这句话原样显示出来
            if (!res.headersSent) {
              res.writeHead(502, { 'content-type': 'application/json' })
              res.end(JSON.stringify({ error: { message: reason, type: 'agy_error' } }))
            }
          } else if (wantStream && !closed) {
            if (!text) {
              const warn = '⚠️ agy 桥调用失败：' + reason
              text += warn
              res.write(chunkLine({ id, object: 'chat.completion.chunk', created, model,
                choices: [{ index: 0, delta: { content: warn }, finish_reason: null }] }))
            }
            res.write(chunkLine({ id, object: 'chat.completion.chunk', created, model,
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
              error: { message: reason, type: 'agy_error' } }))
            res.write('data: [DONE]\n\n'); res.end()
          }
        } finally {
          if (hasTools) runtime.clearActiveTools()
          runtime.setProjectedCallHook(null)
          if (releaseTools) releaseTools()
          runtime.finishRequest(request)
          if (hasTools && acp && cfg.prewarmSessions && !request.cancelled && !disposed) {
            const generation = randomBytes(4).toString('hex')
            const timer = setTimeout(() => {
              prewarmTimers.delete(timer)
              if (disposed) return
              const prewarmServers = admin.mcpServersFor ? admin.mcpServersFor(true) : []
              if (!prewarmServers.length) return
              void (async () => {
                let releasePrewarm = null
                try {
                  releasePrewarm = await runtime.acquireToolLock()
                  if (disposed) return
                  runtime.setActiveTools(nativeTools, { id: 'prewarm-' + generation, generation })
                  await acp.prewarm({
                    model, toolsSignature,
                    mcpServers: prewarmServers,
                    generation,
                  })
                } catch (error) {
                  try { ctx.logger.warn('dsh-agy: 会话预热任务失败：%s', String((error && error.message) || error)) } catch {}
                } finally {
                  runtime.clearActiveTools()
                  if (releasePrewarm) releasePrewarm()
                }
              })()
            }, Math.max(0, Number(cfg.prewarmDelayMs) || 0))
            prewarmTimers.add(timer)
          }
        }
      }).catch(error => {
        runtime.finishRequest(request)
        const status = error && error.status ? error.status : 500
        if (!res.headersSent) {
          res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ error: { message: String((error && error.message) || error), type: 'agy_error' } }))
        }
      })
    })
  })

  listenWithRetry(server, cfg.host, cfg.port, ctx.logger, 'bridge', status => runtime.setBridgeStatus(status))
  const disposeListeners = server.__agyDispose
  server.__agyDispose = () => {
    disposed = true
    for (const timer of prewarmTimers) clearTimeout(timer)
    prewarmTimers.clear()
    if (disposeListeners) disposeListeners()
  }
  return server
}

function loadOrCreateToken(file) {
  let existing = ''
  try { existing = readFileSync(file, 'utf8').trim() } catch {}
  if (existing) {
    try { chmodSync(file, 0o600) } catch {}
    return existing
  }
  mkdirSync(dirname(file), { recursive: true })
  const token = randomBytes(24).toString('hex')
  const temp = file + '.' + randomBytes(6).toString('hex') + '.tmp'
  writeFileSync(temp, token + '\n', { mode: 0o600, flag: 'wx' })
  renameSync(temp, file)
  try { chmodSync(file, 0o600) } catch {}
  return token
}

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...config }
  const loopbackHost = cfg.host === '127.0.0.1' || cfg.host === 'localhost' || cfg.host === '::1'
  if (!loopbackHost && !cfg.allowRemote) throw new Error('dsh-agy: 非回环监听需要显式 allowRemote=true')
  if (!cfg.bridgeToken && process.env.AGY_BRIDGE_KEY) cfg.bridgeToken = process.env.AGY_BRIDGE_KEY
  cfg.promptFilter = { ...DEFAULTS.promptFilter, ...(config.promptFilter || {}) }
  // 兼容旧配置名（按字节解释）
  if (config && config.maxPromptChars !== undefined && config.maxPromptBytes === undefined) {
    cfg.maxPromptBytes = Number(config.maxPromptChars) || DEFAULTS.maxPromptBytes
  }
  const home = process.env.DSH_HOME || join(os.homedir(), '.dsh')
  const mcpCfg = { ...DEFAULTS.mcp, ...(config.mcp || {}) }
  mcpCfg.tokenFile = mcpCfg.tokenFile || join(home, 'agy', 'mcp-token')
  mcpCfg.auditFile = mcpCfg.auditFile || join(home, 'agy', 'mcp-audit.log')
  mcpCfg.token = loadOrCreateToken(mcpCfg.tokenFile)
  // 一个根都没配时 MCP 文件工具等于全关，用户会以为桥坏了；回落到 $HOME 并明确提示。
  if (!Array.isArray(mcpCfg.roots) || mcpCfg.roots.length === 0) {
    mcpCfg.roots = [os.homedir()]
    ctx.logger.warn('dsh-agy: mcp.roots 为空，已回落到 %s；建议在配置里显式列出允许的根目录', mcpCfg.roots[0])
  }

  const rootsFile = join(home, 'agy', 'roots.json')
  const roots = createRootStore(rootsFile, mcpCfg.roots)
  mcpCfg.getRoots = roots.get
  if (!cfg.bridgeToken) {
    ctx.logger.warn('dsh-agy: 未设置 AGY_BRIDGE_KEY，/v1 仅靠回环地址隔离，不校验 Authorization')
  }

  ctx.logger.info('dsh-agy: 模型通道=%s，提示词通道=%s（单参数上限 %d 字节不再适用），预算 %d 字节',
    cfg.transport === 'print' ? 'print' : 'acp', 'stdin-ndjson', ARGV_SINGLE_LIMIT, cfg.maxPromptBytes)

  // ACP 通道：会话里按需注入本桥的 MCP server（dsh_* 内置工具 + dsh__* 投影工具）
  // session/new 的 mcpServers 是有效的（实测 agy 会连上去，并看到 dsh__<name> 投影工具）。
  // 会话级的工具列表在会话建立时就定了，所以带工具的请求必须新开会话（见 toolsSignature）。
  // 注意：agy 在 session/new 阶段就会连 MCP 并枚举工具，gemini 系实测这一跳要 ~38 秒。
  // 所以「本次请求到底有没有工具」要逐次判断，不能一律挂上。
  const mcpServerSpec = () => {
    if (!cfg.modelTools || !mcpCfg.enabled) return []
    return [{
      type: 'http',
      name: 'dsh',
      url: 'http://' + mcpCfg.host + ':' + mcpCfg.port + '/mcp',
      headers: [{ name: 'Authorization', value: 'Bearer ' + mcpCfg.token }],
    }]
  }
  const acp = cfg.transport === 'print' ? null : createAcpTransport(cfg, ctx.logger, {
    cwd: process.cwd(),
    getMcpServers: mcpServerSpec,
  })
  const quotaReader = createQuotaReader({ cfg, logger: ctx.logger, logFile: join(home, 'agy', 'quota-cli.log') })
  const promptFilter = createPromptFilter(cfg.promptFilter)
  const runtime = createAgyRuntime({ cfg, logger: ctx.logger, roots, acp, quotaReader, promptFilter, version: PACKAGE_VERSION })

  if (typeof ctx.inject === 'function') {
    ctx.inject(['systemPrompt'], scope => {
      scope.on('system-prompt/assemble', async (assembly, context, next) => {
        const result = await next()
        return promptFilter.filterAssembly(result, context)
      })
    })
  }
  if (typeof ctx.on === 'function') {
    ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      return promptFilter.filterPreStep(decision, payload)
    })
  }

  // DSH 本次请求带来的工具 → 投影成 MCP 工具；调用时只记录，由桥翻译成 tool_calls
  mcpCfg.nativeTools = runtime.nativeTools
  mcpCfg.projectedGeneration = runtime.projectedGeneration
  mcpCfg.inFlight = runtime.inFlight
  mcpCfg.recordNativeCall = runtime.recordNativeCall

  registerControlApi(ctx, runtime)

  ctx.effect(() => {
    const server = startServer(ctx, runtime, cfg, {
      token: mcpCfg.token, getRoots: roots.get, setRoots: runtime.setRoots, file: rootsFile,
      // 逐次判断要不要挂 MCP：agy 在 session/new 阶段就会连它并枚举工具，gemini 上实测 ~38 秒，
      // 没有工具的请求不该付这笔钱。mcpServerSpec 在 apply() 里，只能这样递进来。
      mcpServersFor: (wantsTools) => (wantsTools ? mcpServerSpec() : []),
    }, acp)
    let mcpServer = null
    if (mcpCfg.enabled) mcpServer = createMcpServer(mcpCfg, (m) => ctx.logger.info(m))
    return () => {
      runtime.dispose()
      quotaReader.dispose()
      try { server.__agyDispose ? server.__agyDispose() : server.close() } catch {}
      try { mcpServer?.close() } catch {}
      try { acp && acp.dispose() } catch {}
    }
  }, 'dsh-agy: bridge listeners')
}
