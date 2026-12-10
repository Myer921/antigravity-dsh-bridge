// ACP 传输层：常驻 `agy acp` 进程 + 会话池 + 事件映射。
//
// 与 print 通道（每轮起一个 agy 进程、重放整段历史）相比：
//   - 上下文由 agy 自己托管（实测 cachedReadTokens 约 7.5k/轮），只在冷启动时重放
//   - 中断发 session/cancel，不杀进程、不丢会话
//   - 工具走 session/new 的 mcpServers 按会话注入；权限走 session/request_permission
// 失败形态分两类：AcpUnavailableError（起不来/协议不支持）可以回落 print 通道；
// 其它错误（超时、模型报错）必须原样上抛，不能悄悄换通道跑两遍。

import { spawn } from 'node:child_process'
import { imageBlocksFromContent, imageBlocksFromMessages, imageFingerprint } from './images.js'

const PROTOCOL_VERSION = 1

export class AcpUnavailableError extends Error {
  constructor(message) {
    super(message)
    this.name = 'AcpUnavailableError'
  }
}

export class AcpCancelledError extends Error {
  constructor(message) {
    super(message)
    this.name = 'AcpCancelledError'
  }
}

export class AcpTerminalError extends Error {
  constructor(message) {
    super(message)
    this.name = 'AcpTerminalError'
  }
}

export class AcpRetryableError extends Error {
  constructor(message) {
    super(message)
    this.name = 'AcpRetryableError'
    this.code = 'FIRST_TOKEN_TIMEOUT'
  }
}

function limitPromptText(value, maxPromptBytes) {
  const text = String(value ?? '')
  const budget = Number(maxPromptBytes)
  if (!Number.isFinite(budget) || budget <= 0 || Buffer.byteLength(text, 'utf8') <= budget) {
    return { text, truncated: false }
  }
  const note = '\n…[ACP 增量提示词中段已截断]…\n'
  const noteBytes = Buffer.byteLength(note, 'utf8')
  const source = Buffer.from(text, 'utf8')
  if (budget <= noteBytes) {
    return {
      text: source.subarray(0, budget).toString('utf8').replace(/\uFFFD+$/, ''),
      truncated: true,
    }
  }
  const room = budget - noteBytes
  const headBytes = Math.floor(room * 0.3)
  const tailBytes = room - headBytes
  const head = source.subarray(0, headBytes).toString('utf8').replace(/\uFFFD+$/, '')
  const tailStart = Math.max(headBytes, source.length - tailBytes)
  const tail = source.subarray(tailStart).toString('utf8').replace(/^\uFFFD+/, '')
  return { text: head + note + tail, truncated: true }
}

function textOfContent(content) {
  if (!content) return ''
  if (typeof content === 'string') return content
  // ACP 的 chunk.content 是单个 ContentBlock（{type:'text',text}），而 OpenAI 的
  // message.content 是数组 —— 两种都要认，早先只处理了数组，正文因此全被丢掉。
  if (Array.isArray(content)) {
    return content
      .map((c) => (c && typeof c === 'object' && c.type === 'text' ? String(c.text || '') : ''))
      .join('')
  }
  if (typeof content === 'object' && content.type === 'text') return String(content.text || '')
  return ''
}

const messageText = (m) => textOfContent(m && m.content)

// 一条消息的指纹：只取「这条消息在协议上意味着什么」，避免因 content 数组重组而误判前缀
function digestOf(m) {
  if (!m) return 'null'
  const role = String(m.role || '')
  const text = messageText(m)
  if (role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
    const calls = m.tool_calls
      .map((c) => {
        const fn = (c && c.function) || {}
        return String(fn.name || '') + '(' + String(fn.arguments || '') + ')'
      })
      .join(',')
    return role + '|call:' + calls
  }
  if (role === 'tool') return role + '|' + String(m.name || m.tool_call_id || '') + '|' + text
  const images = imageBlocksFromContent(m.content).map(imageFingerprint).join(',')
  return role + '|' + text + (images ? '|img:' + images : '')
}

const isSystem = (m) => m && m.role === 'system'
const nonSystemDigests = (messages) => messages.filter((m) => !isSystem(m)).map(digestOf)

// 宿主每轮都会塞同样的 <system-reminder>（工作区规则、会话信息、技能目录），
// 它们在各会话之间几乎一模一样。只靠「消息前缀」认会话，会把这些公共前缀当成
// 「同一个会话」，从而把别的对话的 agy session 认回来——表现就是：
// 问什么都答上一句陈年旧话，还带着别的对话里出现过的工具调用。
// 所以额外用「本次对话第一条真人发言」当会话指纹，两个条件都满足才复用。
const HARNESS_LINE = /^(Time sampled|The user changed the approval policy|<)/
function looksLikeReminder(text) {
  const head = text.slice(0, 240)
  return head.includes('system-reminder') || HARNESS_LINE.test(text)
}

function conversationKey(messages) {
  for (const m of messages) {
    if (!m || m.role !== 'user') continue
    const t = messageText(m).trim()
    if (!t || looksLikeReminder(t)) continue
    return digestOf(m).slice(0, 240)
  }
  return null
}

// 暖路径只送这一轮的增量：工具结果 / 新用户消息。
// 带 tool_calls 的助手消息不渲染 —— agy 自己的会话里已经有了它那次调用。
// 暖路径只送这一轮的增量：工具结果 / 新用户消息。
// 带 tool_calls 的助手消息不渲染（agy 的会话里已经有它那次调用）；
// 纯文本的助手消息若正是上一轮我们返回的原文，就跳过（DSH 会把它原样回传），
// 否则作为「上一轮回复」带上——宁可多一句，也不丢上下文。
function renderTail(tail, lastAssistant) {
  const prev = String(lastAssistant || '').trim()
  const parts = []
  for (const m of tail) {
    if (!m) continue
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) continue
    const t = messageText(m).trim()
    if (!t) continue
    if (m.role === 'assistant') {
      if (t === prev) continue
      parts.push('（上一轮我的回复）\n' + t)
    } else if (m.role === 'tool') {
      parts.push('（调用 ' + String(m.name || '工具') + ' 的结果）\n' + t)
    } else {
      parts.push(t)
    }
  }
  return parts.join('\n\n')
}

const TAIL_ASSISTANT_MAX = 4000

function tailIsSafe(tail) {
  return tail.every((m) => {
    if (!m) return false
    if (m.role === 'user' || m.role === 'tool') return true
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) return true
    if (m.role === 'assistant') return messageText(m).trim().length <= TAIL_ASSISTANT_MAX
    return false
  })
}

// DSH 的模型名 → agy 的 (model, thought_level) 两段式配置
export function resolveAcpModel(model) {
  const id = String(model || '')
  const m = /^(gemini-[\d.]+-flash)-(high|medium|low)$/.exec(id)
  if (m) return { modelValue: m[1], thought: m[2] }
  return { modelValue: id, thought: null }
}

function choosePermissionOption(options, policy) {
  if (!Array.isArray(options) || options.length === 0) return null
  const kind = (o) => String((o && (o.kind || o.optionId)) || '').toLowerCase()
  if (policy === 'deny') {
    const reject = options.find((o) => kind(o).startsWith('reject'))
    return reject ? reject.optionId : null
  }
  const always = options.find((o) => kind(o).includes('allow') && kind(o).includes('always'))
  if (always) return always.optionId
  const once = options.find((o) => kind(o).includes('allow'))
  return once ? once.optionId : null
}

class AcpConnection {
  constructor(opts) {
    this.cfg = opts.cfg
    this.logger = opts.logger
    this.env = opts.env
    this.binary = opts.binary
    this.spawn = typeof opts.spawn === 'function' ? opts.spawn : spawn
    this.label = opts.label
    this.child = null
    this.ready = false
    this.imagePrompt = false
    this.dead = null
    this.buf = ''
    this.stderrTail = ''
    this.nextId = 1
    this.pending = new Map()
    this.sessions = new Map() // sessionId -> update 回调
    this.activeSessionIds = new Set()
    this.busy = false
    this.waiters = []
    this.debug = !!process.env.DSH_AGY_DEBUG_ACP
    this.permissionPolicy = opts.permissionPolicy || 'allow'
    this.starting = null
    this.initMs = null
  }

  async start(signal) {
    if (signal?.aborted) throw new AcpCancelledError('ACP 启动已取消')
    if (this.ready) return
    if (this.starting) return this.starting
    this.starting = this.#doStart(signal).finally(() => { this.starting = null })
    return this.starting
  }

  async #doStart(signal) {
    const startedAt = Date.now()
    this.dead = null
    this.stderrTail = ''
    this.buf = ''
    this.sessions.clear()
    this.activeSessionIds.clear()
    let child
    try {
      child = this.spawn(this.binary, ['acp'], { env: this.env, stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (e) {
      this.dead = 'spawn 失败：' + String((e && e.message) || e)
      throw new AcpUnavailableError(this.dead)
    }
    this.child = child
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (b) => this.#onData(b))
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (b) => { this.stderrTail = (this.stderrTail + b).slice(-3000) })
    child.stdin.on('error', () => {})
    child.on('error', (e) => this.#die('agy acp 进程错误：' + String((e && e.message) || e)))
    child.on('close', (code) => {
      if (!this.dead) this.#die('agy acp 进程退出（code=' + code + '）：' + this.stderrTail.trim().slice(-300))
    })

    let init
    try {
      init = await this.request('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      }, 30000, signal)
    } catch (e) {
      if (e instanceof AcpCancelledError) {
        this.#die('ACP initialize 已取消', AcpCancelledError)
        throw e
      }
      const reason = 'initialize 失败：' + String((e && e.message) || e)
      this.#die(reason, AcpUnavailableError)
      throw new AcpUnavailableError(reason)
    }
    if (!init || typeof init !== 'object') {
      const reason = 'initialize 返回为空'
      this.#die(reason, AcpUnavailableError)
      throw new AcpUnavailableError(reason)
    }
    this.imagePrompt = init.agentCapabilities?.promptCapabilities?.image === true
    this.ready = true
    this.initMs = Date.now() - startedAt
    this.logger.info('dsh-agy: ACP 通道就绪（%s, %dms）%s', this.label, this.initMs, init.authMethods ? ' auth=' + init.authMethods.map((a) => a.id).join('/') : '')
  }

  #die(reason, ErrorType = AcpTerminalError) {
    this.dead = reason
    this.ready = false
    const err = new ErrorType(reason)
    for (const [, p] of this.pending) {
      clearTimeout(p.timer)
      p.reject(err)
    }
    this.pending.clear()
    for (const waiter of this.waiters.splice(0)) waiter.reject(err)
    this.sessions.clear()
    this.activeSessionIds.clear()
    try { this.child && this.child.kill('SIGKILL') } catch {}
  }

  acquire(signal) {
    if (signal?.aborted) return Promise.reject(new AcpCancelledError('ACP 连接等待已取消'))
    if (!this.busy) {
      this.busy = true
      return Promise.resolve(() => this.release())
    }
    return new Promise((resolve, reject) => {
      let settled = false
      const finish = (callback, value) => {
        if (settled) return
        settled = true
        signal?.removeEventListener('abort', onAbort)
        const idx = this.waiters.indexOf(waiter)
        if (idx >= 0) this.waiters.splice(idx, 1)
        callback(value)
      }
      const grant = () => {
        if (settled) return
        settled = true
        signal?.removeEventListener('abort', onAbort)
        this.busy = true
        resolve(() => this.release())
      }
      const onAbort = () => finish(reject, new AcpCancelledError('ACP 连接等待已取消'))
      const waiter = { grant, reject: error => finish(reject, error) }
      this.waiters.push(waiter)
      signal?.addEventListener('abort', onAbort, { once: true })
      if (signal?.aborted) onAbort()
    })
  }

  release() {
    const next = this.waiters.shift()
    if (next) next.grant()
    else this.busy = false
  }

  cancel(reason = 'ACP 请求已取消') {
    this.#die(reason, AcpCancelledError)
  }

  #onData(chunk) {
    this.buf += chunk
    let i
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim()
      this.buf = this.buf.slice(i + 1)
      if (!line.startsWith('{')) continue
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      this.#handle(msg)
    }
  }

  #handle(msg) {
    if (msg.id !== undefined && msg.method === undefined) {
      const p = this.pending.get(msg.id)
      if (!p) return
      this.pending.delete(msg.id)
      clearTimeout(p.timer)
      if (msg.error) p.reject(new Error(String((msg.error && msg.error.message) || 'ACP 错误')))
      else p.resolve(msg.result)
      return
    }
    if (msg.id !== undefined && msg.method) {
      // agy 反向请求：权限 / fs / terminal
      this.#handleAgentRequest(msg)
      return
    }
    if (msg.method === 'session/update') {
      const params = msg.params || {}
      const update = params.update || {}
      const sid = params.sessionId || update.sessionId
      const cb = sid ? this.sessions.get(sid) : null
      if (this.debug) {
        const kind = String(update.sessionUpdate || '')
        const detail = /chunk/.test(kind) ? JSON.stringify(update).slice(0, 260)
          : (/tool/.test(kind) ? JSON.stringify(update).slice(0, 400) : '')
        this.logger.info('dsh-agy[acp]: update %s sid=%s hit=%s %s', kind, String(sid || ''), cb ? 'y' : 'n', detail)
      }
      // ACP 更新必须显式绑定会话；缺少 sessionId 时丢弃，避免串到其它并发请求。
      if (cb) cb(update)
    }
  }

  #handleAgentRequest(msg) {
    const reply = (result) => this.send({ jsonrpc: '2.0', id: msg.id, result })
    const replyError = (code, message) => this.send({ jsonrpc: '2.0', id: msg.id, error: { code, message } })
    if (msg.method === 'session/request_permission') {
      const params = msg.params || {}
      const optionId = choosePermissionOption(params.options, this.permissionPolicy)
      if (this.permissionPolicy === 'deny' && !optionId) {
        this.logger.warn('dsh-agy: ACP 权限请求无法拒绝（没有 reject 选项），改为放行')
      }
      this.logger.info('dsh-agy: ACP 权限请求 %s → %s', String((params.toolCall && params.toolCall.title) || params.sessionId || ''), optionId || '（无选项）')
      if (!optionId) {
        reply({ outcome: { outcome: 'cancelled' } })
        return
      }
      reply({ outcome: { outcome: 'selected', optionId } })
      return
    }
    // 我们没声明 fs / terminal 能力，agy 理论上不会问；真问了就明确拒绝，别假装支持
    replyError(-32601, 'method not supported by dsh-agy bridge: ' + String(msg.method))
  }

  send(obj) {
    if (!this.child || !this.child.stdin.writable) return false
    try {
      this.child.stdin.write(JSON.stringify(obj) + '\n')
      return true
    } catch {
      return false
    }
  }

  request(method, params, timeoutMs, signal) {
    if (signal?.aborted) return Promise.reject(new AcpCancelledError('ACP ' + method + ' 已取消'))
    if (this.dead) return Promise.reject(new AcpTerminalError(this.dead))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      let settled = false
      const finish = (callback, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.pending.delete(id)
        signal?.removeEventListener('abort', onAbort)
        callback(value)
      }
      const onAbort = () => finish(reject, new AcpCancelledError('ACP ' + method + ' 已取消'))
      const timer = setTimeout(() => {
        finish(reject, new AcpTerminalError('ACP ' + method + ' 超时（' + timeoutMs + 'ms）'))
      }, Math.max(1000, timeoutMs || 60000))
      this.pending.set(id, {
        resolve: value => finish(resolve, value),
        reject: error => finish(reject, error),
        timer,
      })
      signal?.addEventListener('abort', onAbort, { once: true })
      if (signal?.aborted) {
        onAbort()
        return
      }
      if (!this.send({ jsonrpc: '2.0', id, method, params })) {
        finish(reject, new AcpTerminalError('ACP ' + method + ' 发送失败：连接未就绪'))
      }
    })
  }

  notify(method, params) {
    return this.send({ jsonrpc: '2.0', method, params })
  }

  dispose() {
    this.#die('bridge disposed', AcpCancelledError)
  }
}

export function createAcpTransport(cfg, logger, opts = {}) {
  const cwd = opts.cwd || process.cwd()
  const getMcpServers = typeof opts.getMcpServers === 'function' ? opts.getMcpServers : () => []
  const spawnImpl = typeof opts.spawn === 'function' ? opts.spawn : spawn
  const connections = new Map()
  const sessions = [] // LRU：{ sessionId, conn, model, modelValue, thought, digests, ndigest, configOptions, updated }
  const stats = {
    acpPrompts: 0, acpWarm: 0, acpCold: 0, acpPrewarmed: 0, acpFailures: 0, firstTokenTimeouts: 0,
    lastError: null, lastSessionId: null,
    lastInitMs: null, lastInitWaitMs: null, lastSessionNewMs: null, lastConfigMs: null,
    lastPromptMs: null, lastFirstChunkMs: null, lastRunMs: null, lastPromptTruncated: false,
    lastPrewarmMs: null,
  }
  const MAX_SESSIONS = 6
  const MAX_PREWARM_SESSIONS = 8
  const PREWARM_TTL_MS = 5 * 60 * 1000
  const blankSessions = new Map()
  const prewarmInflight = new Set()

  const isGemini = (model) => /^gemini/i.test(String(model || ''))

  function envFor(model) {
    const env = { ...process.env }
    // 只有显式配了 proxyUrl 才注入代理；空值直连，并把宿主残留的 PROXY 变量清掉。
    if (isGemini(model) && cfg.proxyUrl) {
      env.HTTPS_PROXY = cfg.proxyUrl; env.HTTP_PROXY = cfg.proxyUrl
      env.https_proxy = cfg.proxyUrl; env.http_proxy = cfg.proxyUrl
    } else {
      for (const k of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy', 'ALL_PROXY', 'all_proxy']) delete env[k]
    }
    return env
  }

  // agy 的 MCP 工具清单是按「进程」缓存的：进程起来时列到什么，整个生命周期就用什么。
  // 所以带工具的请求必须用「专门为这套工具起」的进程，否则它只会看见进程启动那一刻的清单。
  const MAX_CONNS = 4
  function connKeyFor(model, toolsSignature) {
    return ((isGemini(model) && cfg.proxyUrl) ? 'proxy' : 'direct') + '|' + (toolsSignature || '-')
  }

  function connFor(model, toolsSignature) {
    const key = connKeyFor(model, toolsSignature)
    let conn = connections.get(key)
    if (conn) {
      conn.lastUsedAt = Date.now()
      if (conn.dead) forgetConnection(conn)
      return conn
    }
    if (connections.size >= MAX_CONNS) {
      let oldestKey = null
      let oldest = Infinity
      for (const [k, c] of connections) {
        if (c.busy) continue
        if (c.lastUsedAt < oldest) { oldest = c.lastUsedAt; oldestKey = k }
      }
      if (oldestKey) {
        try { connections.get(oldestKey).dispose() } catch {}
        connections.delete(oldestKey)
      }
    }
    conn = new AcpConnection({
      cfg, logger, binary: cfg.binary, env: envFor(model), label: key,
      permissionPolicy: cfg.acpPermission || 'allow', spawn: spawnImpl,
    })
    conn.lastUsedAt = Date.now()
    connections.set(key, conn)
    return conn
  }

  function findSession(model, digests, toolsSignature, convKey) {
    if (!convKey) return null
    const now = Date.now()
    for (const rec of sessions) {
      if (now - rec.updated > 30 * 60 * 1000) continue
      if (!rec.connection || connections.get(rec.connection.label) !== rec.connection || rec.connection.dead) continue
      if (rec.connection.activeSessionIds.has(rec.sessionId)) continue
      if (rec.model !== model) continue
      if (String(rec.convKey || '') !== convKey) continue
      // 会话建立时就绑定了当时的工具列表；工具集变了必须新开会话，否则 agy 看不到新工具
      if (String(rec.toolsSignature || '') !== String(toolsSignature || '')) continue
      if (digests.length < rec.ndigest) continue
      let ok = true
      for (let i = 0; i < rec.ndigest; i += 1) {
        if (digests[i] !== rec.digests[i]) { ok = false; break }
      }
      if (ok) return rec
    }
    return null
  }

  function remember(rec) {
    const idx = sessions.indexOf(rec)
    if (idx >= 0) sessions.splice(idx, 1)
    rec.updated = Date.now()
    sessions.unshift(rec)
    while (sessions.length > MAX_SESSIONS) sessions.pop()
  }

  function forget(sessionId) {
    const idx = sessions.findIndex((r) => r.sessionId === sessionId)
    if (idx >= 0) sessions.splice(idx, 1)
  }

  function forgetConnection(conn) {
    for (let i = sessions.length - 1; i >= 0; i -= 1) {
      if (sessions[i].connection === conn) sessions.splice(i, 1)
    }
    for (const [key, records] of blankSessions) {
      const kept = records.filter(record => record.connection !== conn)
      if (kept.length) blankSessions.set(key, kept)
      else blankSessions.delete(key)
    }
  }

  function prewarmKey(model, toolsSignature) {
    return String(model) + '|' + String(toolsSignature || '-')
  }

  function takePrewarmed(model, toolsSignature) {
    const key = prewarmKey(model, toolsSignature)
    const records = blankSessions.get(key) || []
    const now = Date.now()
    while (records.length) {
      const record = records.shift()
      if (!record.connection || record.connection.dead || record.connection.activeSessionIds.has(record.sessionId)) continue
      if (now - record.createdAt > PREWARM_TTL_MS) continue
      if (!records.length) blankSessions.delete(key)
      return record
    }
    blankSessions.delete(key)
    return null
  }

  function storePrewarmed(record) {
    const key = prewarmKey(record.model, record.toolsSignature)
    const records = blankSessions.get(key) || []
    records.push(record)
    blankSessions.set(key, records)
    let total = 0
    for (const items of blankSessions.values()) total += items.length
    while (total > MAX_PREWARM_SESSIONS) {
      let oldestKey = null
      let oldest = Infinity
      for (const [candidateKey, items] of blankSessions) {
        for (const item of items) {
          if (item.createdAt < oldest) { oldest = item.createdAt; oldestKey = candidateKey }
        }
      }
      if (!oldestKey) break
      const items = blankSessions.get(oldestKey)
      items.sort((left, right) => left.createdAt - right.createdAt)
      items.shift()
      total -= 1
      if (!items.length) blankSessions.delete(oldestKey)
    }
  }

  async function prewarm({ model, toolsSignature, mcpServers, generation }) {
    const key = prewarmKey(model, toolsSignature)
    if (prewarmInflight.has(key) || blankSessions.has(key)) return false
    if (!/^[a-f0-9]{8}$/.test(String(generation || ''))) return false
    prewarmInflight.add(key)
    const startedAt = Date.now()
    const lifetime = new AbortController()
    let conn = null
    let releaseConn = null
    let sessionId = null
    try {
      conn = connFor(model, toolsSignature)
      releaseConn = await conn.acquire(lifetime.signal)
      await conn.start(lifetime.signal)
      const { modelValue, thought } = resolveAcpModel(model)
      const created = await conn.request('session/new', {
        cwd,
        mcpServers: Array.isArray(mcpServers) ? mcpServers : getMcpServers(),
      }, 60000, lifetime.signal)
      if (!created?.sessionId) return false
      sessionId = created.sessionId
      const configOptions = await applyConfig(conn, sessionId, created.configOptions, modelValue, thought, lifetime.signal)
      storePrewarmed({
        sessionId, connection: conn, model, modelValue, thought, toolsSignature,
        generation, configOptions, createdAt: Date.now(),
      })
      stats.lastPrewarmMs = Date.now() - startedAt
      return true
    } catch (error) {
      if (sessionId) {
        try { conn.notify('session/cancel', { sessionId }) } catch {}
      }
      logger.warn('dsh-agy: ACP 会话预热失败：%s', String(error?.message || error))
      return false
    } finally {
      prewarmInflight.delete(key)
      if (conn && sessionId) {
        conn.sessions.delete(sessionId)
        conn.activeSessionIds.delete(sessionId)
      }
      releaseConn?.()
    }
  }

  async function applyConfig(conn, sessionId, configOptions, modelValue, thought, signal) {
    let opts = Array.isArray(configOptions) ? configOptions : []
    const modelOpt = opts.find((o) => o && (o.id === 'model' || o.category === 'model'))
    if (modelOpt && modelValue && modelOpt.currentValue !== modelValue) {
      const values = (modelOpt.options || []).map((o) => o && o.value)
      if (values.includes(modelValue)) {
        const r = await conn.request('session/set_config_option', { sessionId, configId: modelOpt.id || 'model', value: modelValue }, 20000, signal)
        if (r && Array.isArray(r.configOptions)) opts = r.configOptions
      } else {
        logger.warn('dsh-agy: agy 会话不支持模型 %s（可选 %s），沿用 %s', modelValue, values.join('/'), modelOpt.currentValue)
      }
    }
    if (thought) {
      const tl = opts.find((o) => o && (o.id === 'thought_level' || o.category === 'thought_level'))
      if (tl) {
        const values = (tl.options || []).map((o) => o && o.value)
        if (values.includes(thought)) {
          if (tl.currentValue !== thought) {
            const r = await conn.request('session/set_config_option', { sessionId, configId: tl.id || 'thought_level', value: thought }, 20000, signal)
            if (r && Array.isArray(r.configOptions)) opts = r.configOptions
          }
        } else {
          logger.warn('dsh-agy: 模型 %s 没有 thought_level=%s 这一档（可选 %s）', modelValue, thought, values.join('/'))
        }
      }
    }
    if (cfg.acpMode) {
      const modeOpt = opts.find((o) => o && (o.id === 'mode' || o.category === 'mode'))
      if (modeOpt && modeOpt.currentValue !== cfg.acpMode) {
        try {
          const r = await conn.request('session/set_config_option', { sessionId, configId: modeOpt.id || 'mode', value: cfg.acpMode }, 20000, signal)
          if (r && Array.isArray(r.configOptions)) opts = r.configOptions
        } catch (e) {
          if (e instanceof AcpCancelledError || e instanceof AcpTerminalError) throw e
          logger.warn('dsh-agy: 设置 ACP mode=%s 失败：%s', cfg.acpMode, String((e && e.message) || e))
        }
      }
    }
    return opts
  }

  async function run({ model, messages, prompt, onEvent, hooks, timeoutMs, toolsSignature, mcpServers, maxPromptBytes, firstTokenTimeoutMs, onSession }) {
    const runStartedAt = Date.now()
    const lifetime = new AbortController()
    let conn = null
    let releaseConn = null
    let sessionId = null
    let aborted = false
    let abortError = null
    let promptStartedAt = null
    let firstChunkMs = null
    let firstTokenTimer = null
    let firstTokenTimedOut = false
    let promptTruncated = false
    let projectedCancel = false
    let projectedController = null
    let projectedHook = null
    let resolvePrompt = null
    let rejectPrompt = null
    let text = ''
    let warm = false
    let prewarmed = false
    let configOptions = null

    const cleanupSession = () => {
      if (!conn || !sessionId) return
      conn.sessions.delete(sessionId)
      conn.activeSessionIds.delete(sessionId)
    }
    const abort = (why) => {
      if (aborted) return
      aborted = true
      const error = new AcpCancelledError(why || '客户端已断开，已取消 ACP 会话请求')
      abortError = error
      lifetime.abort(error)
      if (sessionId) {
        conn?.notify('session/cancel', { sessionId })
        forget(sessionId)
      } else if (conn) {
        conn.cancel(error.message)
      }
      cleanupSession()
      rejectPrompt?.(error)
    }

    try {
      if (hooks && typeof hooks.onSpawn === 'function') hooks.onSpawn(abort)
      conn = connFor(model, toolsSignature)
      if (conn.dead) forgetConnection(conn)
      releaseConn = await conn.acquire(lifetime.signal)
      try {
        await conn.start(lifetime.signal)
      } catch (e) {
        if (e instanceof AcpCancelledError || e instanceof AcpUnavailableError) throw e
        throw new AcpUnavailableError(String((e && e.message) || e))
      } finally {
        stats.lastInitMs = conn.initMs
        stats.lastInitWaitMs = Date.now() - runStartedAt
      }

      const { modelValue, thought } = resolveAcpModel(model)
      const digests = nonSystemDigests(messages)
      const convKey = conversationKey(messages)
      const rec = findSession(model, digests, toolsSignature, convKey)
      let promptText = prompt
      let promptImages = imageBlocksFromMessages(messages.filter((m) => !isSystem(m)), cfg)

      if (rec) {
        const tail = messages.filter((m) => !isSystem(m)).slice(rec.ndigest)
        const rendered = renderTail(tail, rec.lastAssistant)
        const tailImages = imageBlocksFromMessages(tail, cfg)
        if ((rendered || tailImages.length > 0) && tailIsSafe(tail)) {
          sessionId = rec.sessionId
          promptText = rendered
          promptImages = tailImages
          warm = true
          configOptions = rec.configOptions
        }
      }

      if (!sessionId) {
        const prewarmedSession = takePrewarmed(model, toolsSignature)
        if (prewarmedSession) {
          sessionId = prewarmedSession.sessionId
          configOptions = prewarmedSession.configOptions
          prewarmed = true
          stats.lastSessionNewMs = 0
          if (onSession) onSession({ sessionId, generation: prewarmedSession.generation, prewarmed: true })
        }
      }

      if (!sessionId) {
        let created
        const sessionNewStartedAt = Date.now()
        try {
          created = await conn.request('session/new', {
            cwd,
            mcpServers: Array.isArray(mcpServers) ? mcpServers : getMcpServers(),
          }, 60000, lifetime.signal)
        } catch (e) {
          if (e instanceof AcpCancelledError || e instanceof AcpTerminalError) throw e
          throw new AcpUnavailableError('session/new 失败：' + String((e && e.message) || e))
        } finally {
          stats.lastSessionNewMs = Date.now() - sessionNewStartedAt
        }
        if (!created || !created.sessionId) throw new AcpUnavailableError('session/new 没有返回 sessionId')
        sessionId = created.sessionId
        configOptions = created.configOptions
      }
      conn.activeSessionIds.add(sessionId)

      if (!warm || rec.modelValue !== modelValue || rec.thought !== thought) {
        const configStartedAt = Date.now()
        try {
          configOptions = await applyConfig(conn, sessionId, configOptions, modelValue, thought, lifetime.signal)
        } catch (e) {
          if (e instanceof AcpCancelledError || e instanceof AcpTerminalError) throw e
          logger.warn('dsh-agy: ACP 会话配置失败（继续用默认模型）：%s', String((e && e.message) || e))
        } finally {
          stats.lastConfigMs = Date.now() - configStartedAt
        }
      }

      const limited = limitPromptText(promptText, maxPromptBytes ?? cfg.maxPromptBytes)
      promptText = limited.text
      promptTruncated = limited.truncated
      stats.lastPromptTruncated = promptTruncated
      if (promptTruncated) {
        logger.warn('dsh-agy: ACP 最终提示词超过 %d 字节，已保留头尾并截断', Number(maxPromptBytes ?? cfg.maxPromptBytes))
      }
      if (cfg.acpLogPrompts) {
        logger.info('dsh-agy[acp]: prompt warm=%s sid=%s bytes=%d msgs=%d | %s',
          warm ? 'y' : 'n', String(sessionId).slice(0, 8), Buffer.byteLength(promptText, 'utf8'),
          Array.isArray(messages) ? messages.length : 0, promptText.replace(/\s+/g, ' ').slice(0, 120))
      }
      if (onEvent) onEvent('start')
      stats.acpPrompts += 1
      if (warm) stats.acpWarm += 1
      else if (prewarmed) stats.acpPrewarmed += 1
      else stats.acpCold += 1
      stats.lastSessionId = sessionId

      const onUpdate = (update) => {
        if (!update || aborted || projectedCancel || firstTokenTimedOut) return
        const kind = update.sessionUpdate
        if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
          const t = textOfContent(update.content)
          if (!t) return
          if (kind === 'agent_thought_chunk') {
            if (cfg.thinking) {
              if (firstChunkMs === null) {
                firstChunkMs = Date.now() - promptStartedAt
                if (firstTokenTimer) clearTimeout(firstTokenTimer)
                firstTokenTimer = null
              }
              if (onEvent) onEvent('reasoning', t)
            }
            return
          }
          if (firstChunkMs === null) {
            firstChunkMs = Date.now() - promptStartedAt
            if (firstTokenTimer) clearTimeout(firstTokenTimer)
            firstTokenTimer = null
          }
          text += t
          if (onEvent) onEvent('text', t)
        }
      }
      conn.sessions.set(sessionId, onUpdate)

      projectedController = new AbortController()
      if (hooks) {
        projectedHook = () => {
          if (projectedCancel || aborted) return
          projectedCancel = true
          conn.notify('session/cancel', { sessionId })
          resolvePrompt?.({ stopReason: 'cancelled', projected: true })
          projectedController.abort(new AcpCancelledError('投影工具调用已转交 DSH'))
        }
        hooks.onProjectedCall = projectedHook
      }

      if (promptImages.length > 0 && !conn.imagePrompt) {
        throw new AcpUnavailableError('agy ACP 未声明图片输入能力')
      }
      const promptBlocks = promptText ? [{ type: 'text', text: promptText }, ...promptImages] : promptImages
      promptStartedAt = Date.now()
      const promptSignal = AbortSignal.any([lifetime.signal, projectedController.signal])
      const promptPromise = new Promise((resolve, reject) => {
        resolvePrompt = resolve
        rejectPrompt = reject
        conn.request('session/prompt', { sessionId, prompt: promptBlocks }, timeoutMs || cfg.timeoutMs, promptSignal)
          .then(resolve, reject)
      })
      const firstTokenLimit = Number(firstTokenTimeoutMs ?? cfg.firstTokenTimeoutMs)
      if (Number.isFinite(firstTokenLimit) && firstTokenLimit > 0) {
        firstTokenTimer = setTimeout(() => {
          if (firstChunkMs !== null || aborted || projectedCancel || firstTokenTimedOut) return
          firstTokenTimedOut = true
          firstTokenTimer = null
          stats.firstTokenTimeouts += 1
          const error = new AcpRetryableError('ACP 首 token 超时（' + firstTokenLimit + 'ms）')
          rejectPrompt(error)
          lifetime.abort(error)
          conn.notify('session/cancel', { sessionId })
          forget(sessionId)
          cleanupSession()
        }, firstTokenLimit)
      }
      const result = await promptPromise
      if (aborted) throw abortError || new AcpCancelledError('ACP 请求已取消')

      const stop = String((result && result.stopReason) || '')
      if (stop && !/end_turn|max_tokens|max_turn_requests|cancelled/.test(stop)) {
        logger.warn('dsh-agy: ACP 结束原因 %s', stop)
      }
      const u = result && result.usage
      const usage = u ? {
        input_tokens: u.inputTokens ?? 0,
        output_tokens: u.outputTokens ?? 0,
        total_tokens: u.totalTokens ?? ((u.inputTokens || 0) + (u.outputTokens || 0)),
        cached_tokens: u.cachedReadTokens ?? 0,
      } : null

      if (projectedCancel) {
        forget(sessionId)
      } else {
        remember({
          sessionId, conn: conn.label, connection: conn, model, modelValue, thought, lastAssistant: text,
          toolsSignature, convKey, digests, ndigest: digests.length, configOptions,
        })
      }
      return { usage, sessionId, warm, prewarmed, text, promptTruncated }
    } catch (e) {
      stats.acpFailures += 1
      stats.lastError = String((e && e.message) || e).slice(0, 300)
      if (sessionId) forget(sessionId)
      if (conn?.dead) forgetConnection(conn)
      if (aborted || e instanceof AcpCancelledError) {
        throw e instanceof AcpCancelledError ? e : (abortError || new AcpCancelledError('ACP 请求已取消'))
      }
      throw e
    } finally {
      if (firstTokenTimer) clearTimeout(firstTokenTimer)
      firstTokenTimer = null
      cleanupSession()
      if (hooks && hooks.onProjectedCall === projectedHook) hooks.onProjectedCall = null
      if (promptStartedAt !== null) {
        stats.lastPromptMs = Date.now() - promptStartedAt
        stats.lastFirstChunkMs = firstChunkMs
      }
      stats.lastRunMs = Date.now() - runStartedAt
      releaseConn?.()
    }
  }

  function listSessions() {
    return sessions.map(rec => ({
      sessionId: rec.sessionId,
      model: rec.model,
      modelValue: rec.modelValue,
      thought: rec.thought,
      connection: rec.conn,
      updatedAt: new Date(rec.updated).toISOString(),
    }))
  }

  function health() {
    const conns = []
    for (const [key, conn] of connections) {
      conns.push({ key, ready: !!conn.ready, dead: conn.dead || null, initMs: conn.initMs })
    }
    let prewarmedSessions = 0
    for (const records of blankSessions.values()) prewarmedSessions += records.length
    return {
      transport: 'acp',
      sessions: sessions.length,
      prewarmedSessions,
      connections: conns,
      acp: { ...stats },
    }
  }

  function dispose() {
    for (const [, conn] of connections) conn.dispose()
    connections.clear()
    sessions.length = 0
    blankSessions.clear()
    prewarmInflight.clear()
  }

  return { run, prewarm, health, listSessions, dispose }
}
