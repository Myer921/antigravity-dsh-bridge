import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'
import { createPromptFilter } from './prompt-filter.js'

export class AgyError extends Error {
  constructor(code, message, status = 400) {
    super(message)
    this.name = 'AgyError'
    this.code = code
    this.status = status
  }
}

function validateRoots(input) {
  if (!Array.isArray(input) || input.length === 0) {
    throw new AgyError('ROOTS_INVALID', 'roots 必须是非空的绝对路径数组')
  }
  if (input.length > 32) throw new AgyError('ROOTS_INVALID', 'roots 最多 32 个')
  const seen = new Set()
  const roots = []
  for (const value of input) {
    if (typeof value !== 'string' || !value.trim() || value.includes('\0') || value.length > 4096) {
      throw new AgyError('ROOTS_INVALID', 'roots 包含非法路径')
    }
    const trimmed = value.trim()
    if (!isAbsolute(trimmed)) throw new AgyError('ROOTS_INVALID', 'roots 必须使用绝对路径：' + trimmed)
    const normalized = resolve(trimmed)
    if (seen.has(normalized)) continue
    seen.add(normalized)
    roots.push(normalized)
  }
  return roots
}

function writeRootsFile(file, roots) {
  mkdirSync(dirname(file), { recursive: true })
  const temp = file + '.' + randomBytes(6).toString('hex') + '.tmp'
  writeFileSync(temp, JSON.stringify({ roots }, null, 2) + '\n', { mode: 0o600 })
  renameSync(temp, file)
}

export function createRootStore(file, defaults) {
  const safeDefaults = validateRoots(defaults)
  let storageError = null
  const read = () => {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      const roots = validateRoots(parsed.roots)
      storageError = null
      return roots
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        storageError = null
        return [...safeDefaults]
      }
      storageError = error instanceof AgyError ? error.message : String(error?.message || error)
      return []
    }
  }
  const initial = read()
  if (!existsSync(file)) writeRootsFile(file, initial)
  return {
    file,
    get: read,
    error: () => storageError,
    set(input) {
      const roots = validateRoots(input)
      writeRootsFile(file, roots)
      storageError = null
      return roots
    },
  }
}

function safeProxyUrl(value) {
  if (typeof value !== 'string' || value.length === 0) return ''
  try {
    const parsed = new URL(value)
    parsed.username = ''
    parsed.password = ''
    parsed.search = ''
    parsed.hash = ''
    return parsed.toString()
  } catch {
    return '<invalid>'
  }
}

function redactText(value) {
  let text = String(value || '')
  text = text.replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+/gi, '$1<REDACTED>')
  text = text.replace(/(api[_-]?key|token|secret|password)(\s*[=:]\s*)[^&\s]+/gi, '$1$2<REDACTED>')
  return text.slice(0, 300)
}

function publicConfig(cfg) {
  return {
    host: cfg.host,
    port: cfg.port,
    binary: cfg.binary,
    proxyUrl: safeProxyUrl(cfg.proxyUrl),
    geminiModels: [...cfg.geminiModels],
    maxPromptBytes: cfg.maxPromptBytes,
    maxBodyBytes: cfg.maxBodyBytes,
    imageMaxCount: cfg.imageMaxCount,
    imageMaxBytesEach: cfg.imageMaxBytesEach,
    imageMaxTotalBytes: cfg.imageMaxTotalBytes,
    minIntervalMs: cfg.minIntervalMs,
    prewarmSessions: cfg.prewarmSessions,
    prewarmDelayMs: cfg.prewarmDelayMs,
    maxConcurrent: cfg.maxConcurrent,
    timeoutMs: cfg.timeoutMs,
    firstTokenTimeoutMs: cfg.firstTokenTimeoutMs,
    firstTokenRetries: cfg.firstTokenRetries,
    quotaCacheMs: cfg.quotaCacheMs,
    quotaTimeoutMs: cfg.quotaTimeoutMs,
    promptFilter: {
      enabled: cfg.promptFilter?.enabled !== false,
      provider: cfg.promptFilter?.provider || 'agy',
      sectionPrefixes: [...(cfg.promptFilter?.sectionPrefixes || ['uncensored:'])],
      sectionNames: [...(cfg.promptFilter?.sectionNames || [])],
      messageSourceKinds: [...(cfg.promptFilter?.messageSourceKinds || ['refusal-retry'])],
    },
    modelTools: cfg.modelTools,
    thinking: cfg.thinking,
    transport: cfg.transport,
    acpPermission: cfg.acpPermission,
    acpMode: cfg.acpMode,
    mcp: {
      enabled: cfg.mcp.enabled,
      host: cfg.mcp.host,
      port: cfg.mcp.port,
      allowWrite: cfg.mcp.allowWrite,
      allowBash: cfg.mcp.allowBash,
    },
  }
}

export function createAgyRuntime({ cfg, logger, roots, acp, quotaReader, promptFilter, version }) {
  const filter = promptFilter || createPromptFilter()
  const stats = {
    requests: 0, succeeded: 0, failed: 0, aborted: 0, running: 0,
    lastError: null, lastModel: null, lastMs: null, lastPromptBytes: null,
    nativeCalls: 0, acpFallbacks: 0, firstTokenRetries: 0,
    imageRequests: 0, imageBlocks: 0, lastImageBytes: 0, lastImageError: null,
  }
  const requests = new Map()
  const waiting = []
  const toolLockWaiters = []
  const maxConcurrent = Math.max(1, Number(cfg.maxConcurrent) || 3)
  const maxQueue = Math.max(1, Number(cfg.maxQueue) || 32)
  let runningTasks = 0
  let lastStart = 0
  let toolLockBusy = false
  let inFlightCount = 0
  let active = null
  let projectedCallHook = null
  let bridge = { ready: false, error: null }

  function enqueue(task) {
    if (waiting.length >= maxQueue) {
      return Promise.reject(new AgyError('QUEUE_FULL', 'agy 请求队列已满', 429))
    }
    return new Promise((resolvePromise, rejectPromise) => {
      const start = () => {
        runningTasks += 1
        let result
        try {
          result = task()
        } catch (error) {
          runningTasks -= 1
          const next = waiting.shift()
          if (next) next()
          rejectPromise(error)
          return
        }
        Promise.resolve(result).then(
          value => {
            runningTasks -= 1
            const next = waiting.shift()
            if (next) next()
            resolvePromise(value)
          },
          error => {
            runningTasks -= 1
            const next = waiting.shift()
            if (next) next()
            rejectPromise(error)
          },
        )
      }
      if (runningTasks < maxConcurrent) start()
      else waiting.push(start)
    })
  }

  async function reserveStart() {
    const reservedAt = Math.max(Date.now(), lastStart + cfg.minIntervalMs)
    lastStart = reservedAt
    if (reservedAt > Date.now()) await new Promise(resolvePromise => setTimeout(resolvePromise, reservedAt - Date.now()))
  }

  function acquireToolLock() {
    if (!toolLockBusy) {
      toolLockBusy = true
      return Promise.resolve(releaseToolLock)
    }
    return new Promise(resolvePromise => {
      toolLockWaiters.push(() => {
        toolLockBusy = true
        resolvePromise(releaseToolLock)
      })
    })
  }

  function releaseToolLock() {
    toolLockBusy = false
    const next = toolLockWaiters.shift()
    if (next) next()
  }

  function registerRequest(model) {
    const id = 'chatcmpl-agy-' + Date.now().toString(36) + '-' + randomBytes(4).toString('hex')
    const request = {
      id, generation: randomBytes(4).toString('hex'), model, phase: 'queued', queuedAt: Date.now(), startedAt: null,
      cancelled: false, began: false, abort: null, response: null,
    }
    requests.set(id, request)
    stats.requests += 1
    stats.lastModel = model
    return request
  }

  function bindResponse(request, response) {
    request.response = response
  }

  function beginRequest(request) {
    if (request.cancelled || !requests.has(request.id)) return false
    request.phase = 'running'
    request.startedAt = Date.now()
    request.began = true
    stats.running += 1
    inFlightCount += 1
    return true
  }

  function finishRequest(request) {
    if (!requests.has(request.id) && !request.began) return
    if (request.began) {
      request.began = false
      stats.running = Math.max(0, stats.running - 1)
      inFlightCount = Math.max(0, inFlightCount - 1)
    }
    requests.delete(request.id)
  }

  function cancelRequest(request, reason = 'agy 请求已取消') {
    if (!requests.has(request.id) || request.cancelled) return false
    request.cancelled = true
    if (request.phase === 'queued') {
      requests.delete(request.id)
      stats.aborted += 1
      const response = request.response
      if (response && !response.writableEnded) {
        try {
          response.statusCode = 499
          response.setHeader('content-type', 'application/json; charset=utf-8')
          response.end(JSON.stringify({ error: { message: reason, type: 'agy_cancelled' } }))
        } catch {}
      }
      return true
    }
    if (typeof request.abort === 'function') {
      try { request.abort(reason) } catch {}
    }
    return true
  }

  function cancel(requestId, reason) {
    if (requestId !== undefined) {
      const request = requests.get(String(requestId))
      return request ? cancelRequest(request, reason) : false
    }
    let cancelled = 0
    for (const request of [...requests.values()]) {
      if (cancelRequest(request, reason)) cancelled += 1
    }
    return cancelled
  }

  function setActiveTools(tools, request) {
    active = { tools, calls: [], generation: request.generation, requestId: request.id }
  }

  function bindGeneration(request, generation) {
    if (!/^[a-f0-9]{8}$/.test(String(generation || ''))) return
    request.generation = generation
    if (active && active.requestId === request.id) active.generation = generation
  }

  function clearActiveTools() {
    active = null
  }

  function activeCalls() {
    return active ? active.calls : []
  }

  function nativeTools() {
    return active ? active.tools : []
  }

  function projectedGeneration() {
    return active ? active.generation : null
  }

  function inFlight() {
    return inFlightCount > 0
  }

  function recordNativeCall(generation, name, args) {
    if (!active || active.generation !== generation) {
      throw new AgyError('REQUEST_MISMATCH', '工具调用不属于当前活动请求', 409)
    }
    active.calls.push({ id: 'call_agy_' + randomBytes(6).toString('hex'), name, arguments: args })
    if (projectedCallHook) {
      try { projectedCallHook(name, args) } catch {}
    }
    return '本轮到此结束：该工具由 DSH 真正执行，结果会在下一轮以工具结果的形式给你。不要自行编造结果。'
  }

  function setProjectedCallHook(hook) {
    projectedCallHook = typeof hook === 'function' ? hook : null
  }

  function notePromptBytes(bytes) {
    stats.lastPromptBytes = bytes
  }

  function noteImages(count, bytes) {
    if (count > 0) {
      stats.imageRequests += 1
      stats.lastImageBytes = bytes
      stats.lastImageError = null
    }
    stats.imageBlocks += count
  }

  function noteImageError(error) {
    stats.lastImageError = String(error?.message || error || '图片处理失败').slice(0, 200)
  }

  function noteNativeCalls(count) {
    stats.nativeCalls += count
  }

  function noteSucceeded(elapsed) {
    stats.succeeded += 1
    stats.lastMs = elapsed
  }

  function noteFailed(reason) {
    stats.failed += 1
    stats.lastError = redactText(reason)
  }

  function noteAborted() {
    stats.aborted += 1
  }

  function noteFallback(reason) {
    stats.acpFallbacks += 1
    stats.lastError = redactText(reason)
    try { logger.warn('dsh-agy: %s', stats.lastError) } catch {}
  }

  function noteFirstTokenRetry() {
    stats.firstTokenRetries += 1
  }

  function setBridgeStatus(value) {
    bridge = { ready: !!value?.ready, error: value?.error ? String(value.error).slice(0, 300) : null }
  }

  function health() {
    const rawAcpHealth = acp ? acp.health() : { transport: 'print', sessions: 0, connections: [], acp: null }
    const acpHealth = {
      ...rawAcpHealth,
      connections: (rawAcpHealth.connections || []).map(connection => ({
        ...connection,
        dead: connection.dead ? redactText(connection.dead) : null,
      })),
      acp: rawAcpHealth.acp ? { ...rawAcpHealth.acp, lastError: rawAcpHealth.acp.lastError ? redactText(rawAcpHealth.acp.lastError) : null } : null,
    }
    const sessionList = acp && typeof acp.listSessions === 'function' ? acp.listSessions() : []
    const activeRequests = [...requests.values()].map(request => ({
      id: request.id,
      model: request.model,
      phase: request.phase,
      queuedAt: new Date(request.queuedAt).toISOString(),
      startedAt: request.startedAt === null ? null : new Date(request.startedAt).toISOString(),
      queueWaitMs: request.startedAt === null ? null : Math.max(0, request.startedAt - request.queuedAt),
      elapsedMs: Math.max(0, Date.now() - (request.startedAt ?? request.queuedAt)),
    }))
    return {
      ok: true,
      service: 'dsh-agy',
      version,
      promptChannel: 'stdin-ndjson',
      ...stats,
      ...acpHealth,
      sessionList,
      bridge,
      roots: { file: roots.file, roots: roots.get(), error: roots.error() },
      config: publicConfig(cfg),
      promptFilter: filter.health(),
      images: {
        requests: stats.imageRequests,
        blocks: stats.imageBlocks,
        lastBytes: stats.lastImageBytes,
        lastError: stats.lastImageError,
      },
      activeRequests,
    }
  }

  function dispose() {
    cancel()
    setBridgeStatus({ ready: false, error: 'bridge disposed' })
  }

  return {
    stats,
    enqueue,
    reserveStart,
    acquireToolLock,
    registerRequest,
    bindResponse,
    beginRequest,
    finishRequest,
    cancel,
    setActiveTools,
    bindGeneration,
    clearActiveTools,
    activeCalls,
    nativeTools,
    projectedGeneration,
    inFlight,
    recordNativeCall,
    setProjectedCallHook,
    notePromptBytes,
    noteImages,
    noteImageError,
    noteNativeCalls,
    noteSucceeded,
    noteFailed,
    noteAborted,
    noteFallback,
    noteFirstTokenRetry,
    setBridgeStatus,
    setRoots: roots.set,
    quota: () => quotaReader.read(),
    filterLegacyMessages: filter.filterLegacyMessages,
    health,
    dispose,
  }
}
