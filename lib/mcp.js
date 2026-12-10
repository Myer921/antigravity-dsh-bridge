/**
 * dsh-agy 的 MCP 服务端：把 DSH 侧的安全能力暴露给 agy。
 *
 * 安全模型：
 *   · 只绑回环 + 非空 Bearer token
 *   · 词法路径与 realpath 双重 roots 校验，拒绝符号链接越界
 *   · 投影工具绑定当前请求 generation，迟到调用不能串入下一轮
 *   · 每次调用写脱敏审计，审计文件固定 0600
 */
import http from 'node:http'
import { closeSync, fchmodSync, mkdirSync, openSync, writeSync } from 'node:fs'
import { readFile, readdir, realpath, stat, mkdir, open } from 'node:fs/promises'
import { constants } from 'node:fs'
import { basename, dirname, relative, resolve, sep } from 'node:path'
import { spawn } from 'node:child_process'

const PROTOCOL = '2025-06-18'
const DENY_SEGMENTS = ['.ssh', '.gnupg', '.aws', '.config', '.dsh', '.dsh-next', '.credentials.yaml', 'secrets', '.env', 'id_rsa', 'id_ed25519']
const DENY_NAMES = ['.credentials.yaml', '.env', 'authorized_keys']
const PROJECTED_TOOL = new RegExp('^dsh__([a-f0-9]{8})__(.+)$')

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function denied(path) {
  const rel = path.split(sep)
  return rel.some(segment => DENY_SEGMENTS.includes(segment)) || DENY_NAMES.includes(rel[rel.length - 1])
}

function lexicallyInside(path, roots) {
  return roots.some(root => path === root || path.startsWith(root + sep))
}

function redactString(value) {
  let text = String(value)
  text = text.replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+/gi, '$1<REDACTED>')
  text = text.replace(/(api[_-]?key|token|secret|password|cookie|authorization)(\s*[=:]\s*)[^&\s]+/gi, '$1$2<REDACTED>')
  text = text.replace(/(https?:\/\/)[^/@\s]+:[^/@\s]+@/gi, '$1<REDACTED>@')
  return text.replace(/[\r\n]+/g, '\\n').slice(0, 2000)
}

function redact(value, key = '', depth = 0) {
  if (depth > 6) return '<TRUNCATED>'
  if (/^(content|prompt|text|authorization|cookie|password|secret|token|api[_-]?key)$/i.test(key)) return '<REDACTED>'
  if (typeof value === 'string') return redactString(value)
  if (Array.isArray(value)) return value.slice(0, 50).map(item => redact(item, '', depth + 1))
  if (isPlainObject(value)) {
    const out = {}
    for (const [name, item] of Object.entries(value).slice(0, 50)) out[name] = redact(item, name, depth + 1)
    return out
  }
  return value
}

export function createMcpServer(cfg, log) {
  const children = new Set()
  const sockets = new Set()
  const timers = new Set()
  let disposed = false
  let closePromise = null

  const audit = line => {
    try {
      mkdirSync(dirname(cfg.auditFile), { recursive: true })
      const fd = openSync(cfg.auditFile, 'a', 0o600)
      try {
        fchmodSync(fd, 0o600)
        writeSync(fd, redactString(line) + '\n')
      } finally {
        closeSync(fd)
      }
    } catch {}
  }

  const rootsOf = () => (typeof cfg.getRoots === 'function' ? cfg.getRoots() : cfg.roots)

  async function canonicalRoots() {
    const roots = []
    for (const root of rootsOf()) {
      try {
        const canonical = await realpath(root)
        if (!denied(canonical)) roots.push(canonical)
      } catch {}
    }
    return roots
  }

  async function guardPath(input, { forWrite = false } = {}) {
    if (typeof input !== 'string' || !input.trim()) throw new Error('path 不能为空')
    const rawRoots = rootsOf()
    if (!rawRoots.length) throw new Error('没有允许的根目录')
    const abs = resolve(rawRoots[0], input)
    if (!lexicallyInside(abs, rawRoots.map(root => resolve(root))) || denied(abs)) {
      throw new Error(`路径被策略拒绝：${abs}`)
    }
    const roots = await canonicalRoots()
    if (!roots.length) throw new Error('roots 不可用或已损坏')
    try {
      const canonical = await realpath(abs)
      if (!lexicallyInside(canonical, roots) || denied(canonical)) throw new Error(`路径越界：${abs}`)
      return { abs, canonical }
    } catch (error) {
      if (!forWrite || error.code !== 'ENOENT') throw error
      let parent = dirname(abs)
      for (;;) {
        try {
          const canonicalParent = await realpath(parent)
          if (!lexicallyInside(canonicalParent, roots) || denied(canonicalParent)) throw new Error(`路径越界：${abs}`)
          return { abs, canonicalParent, parentAbs: parent, missing: true }
        } catch (parentError) {
          if (parentError.code !== 'ENOENT') throw parentError
          const next = dirname(parent)
          if (next === parent) throw parentError
          parent = next
        }
      }
    }
  }

  async function canonicalWritePath(abs) {
    const roots = await canonicalRoots()
    const parent = await realpath(dirname(abs))
    if (!lexicallyInside(parent, roots) || denied(parent)) throw new Error(`路径越界：${abs}`)
    const target = resolve(parent, basename(abs))
    if (!lexicallyInside(target, roots) || denied(target)) throw new Error(`路径越界：${abs}`)
    return target
  }

  const tools = [
    {
      name: 'dsh_workspace_info',
      description: '查看本机 DSH 暴露给 agy 的工作区范围与策略（只读）。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      async run() {
        const caps = ['列目录', '读文件', '内容检索']
        if (cfg.allowWrite) caps.push('写文件')
        if (cfg.allowBash) caps.push('执行命令（工作区根目录、有超时）')
        return `允许的根目录：\n${rootsOf().map(root => '- ' + root).join('\n')}\n能力：${caps.join(' / ')}\n拒绝：点目录、凭据文件、越界路径与符号链接逃逸`
      },
    },
    {
      name: 'dsh_fs_list',
      description: '列出 DSH 工作区内某个目录的条目（只读）。',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string', description: '相对根目录的路径，默认 .' } },
        additionalProperties: false,
      },
      async run(args) {
        const { canonical } = await guardPath(args.path ?? '.')
        const entries = await readdir(canonical, { withFileTypes: true })
        const rows = []
        for (const entry of entries.slice(0, 200)) {
          if (DENY_SEGMENTS.includes(entry.name) || DENY_NAMES.includes(entry.name) || entry.isSymbolicLink()) continue
          let size = ''
          if (entry.isFile()) {
            try { size = ` ${(await stat(resolve(canonical, entry.name))).size}B` } catch {}
          }
          rows.push(`${entry.isDirectory() ? '[d]' : '[f]'} ${entry.name}${size}`)
        }
        return `${canonical}\n${rows.join('\n') || '(空)'}`
      },
    },
    {
      name: 'dsh_fs_read',
      description: '读取 DSH 工作区内的文本文件（只读，超长会截断）。',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '相对根目录的路径' },
          maxBytes: { type: 'number', description: '最多读取字节数，默认 65536' },
        },
        required: ['path'],
        additionalProperties: false,
      },
      async run(args) {
        const { canonical } = await guardPath(args.path)
        const limit = Math.min(Number(args.maxBytes) || 65536, 262144)
        const buffer = await readFile(canonical)
        const slice = buffer.subarray(0, limit)
        const text = slice.toString('utf8')
        const truncated = buffer.length > limit ? `\n…（已截断，原文件 ${buffer.length} 字节）` : ''
        return text + truncated
      },
    },
    {
      name: 'dsh_fs_grep',
      description: '在 DSH 工作区的文件内容里检索（只读，返回匹配行）。',
      inputSchema: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: '正则或字面量' },
          path: { type: 'string', description: '相对根目录的起点，默认 .' },
          maxHits: { type: 'number', description: '最多返回行数，默认 40' },
        },
        required: ['pattern'],
        additionalProperties: false,
      },
      async run(args) {
        const { canonical } = await guardPath(args.path ?? '.')
        const regex = new RegExp(String(args.pattern), 'i')
        const maxHits = Math.min(Number(args.maxHits) || 40, 200)
        const hits = []
        const walk = async (directory, depth) => {
          if (depth > 4 || hits.length >= maxHits) return
          let entries
          try { entries = await readdir(directory, { withFileTypes: true }) } catch { return }
          for (const entry of entries) {
            if (hits.length >= maxHits) return
            if (DENY_SEGMENTS.includes(entry.name) || DENY_NAMES.includes(entry.name) || entry.isSymbolicLink()) continue
            const path = resolve(directory, entry.name)
            if (entry.isDirectory()) { await walk(path, depth + 1); continue }
            if (!entry.isFile()) continue
            try {
              const info = await stat(path)
              if (info.size > 1024 * 1024) continue
              const text = await readFile(path, 'utf8')
              const lines = text.split('\n')
              for (let index = 0; index < lines.length && hits.length < maxHits; index += 1) {
                if (regex.test(lines[index])) hits.push(`${path}:${index + 1}: ${lines[index].slice(0, 200)}`)
              }
            } catch {}
          }
        }
        await walk(canonical, 0)
        return hits.join('\n') || '(无匹配)'
      },
    },
  ]

  tools.push({
    name: 'dsh_fs_write',
    description: '在 DSH 工作区内写入/覆盖文本文件（受策略限制，需配置允许）。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '相对根目录的路径' },
        content: { type: 'string', description: '完整文件内容' },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    },
    async run(args) {
      if (!cfg.allowWrite) throw new Error('写操作被策略禁用（allowWrite=false）')
      const { abs, canonical, canonicalParent, parentAbs, missing } = await guardPath(args.path, { forWrite: true })
      let target = canonical
      if (missing) target = resolve(canonicalParent, relative(parentAbs, abs))
      await mkdir(dirname(target), { recursive: true })
      target = await canonicalWritePath(target)
      const handle = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600)
      try { await handle.writeFile(String(args.content ?? ''), 'utf8') } finally { await handle.close() }
      return `已写入 ${target}（${Buffer.byteLength(String(args.content ?? ''))} 字节）`
    },
  })

  tools.push({
    name: 'dsh_bash',
    description: '在 DSH 工作区根目录执行一条 shell 命令（受策略限制，需配置允许）。',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的命令' },
        timeoutMs: { type: 'number', description: '超时毫秒，默认 60000' },
      },
      required: ['command'],
      additionalProperties: false,
    },
    async run(args) {
      if (!cfg.allowBash) throw new Error('命令执行被策略禁用（allowBash=false）')
      const roots = rootsOf()
      if (!roots.length) throw new Error('没有允许的根目录')
      const cwd = roots[0]
      const timeout = Math.min(Number(args.timeoutMs) || 60000, 180000)
      return await new Promise((resolvePromise, rejectPromise) => {
        const child = spawn('bash', ['-lc', String(args.command)], { cwd, env: process.env })
        children.add(child)
        let stdout = '', stderr = ''
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL') } catch {}
          rejectPromise(new Error(`命令超时（${timeout}ms）`))
        }, timeout)
        child.stdout.on('data', chunk => { stdout = (stdout + chunk.toString('utf8')).slice(-20000) })
        child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString('utf8')).slice(-8000) })
        child.on('error', error => { clearTimeout(timer); children.delete(child); rejectPromise(error) })
        child.on('close', code => {
          clearTimeout(timer)
          children.delete(child)
          resolvePromise(`exit=${code}\ncwd=${cwd}\n--- stdout ---\n${stdout || '(空)'}\n--- stderr ---\n${stderr || '(空)'}`)
        })
      })
    },
  })

  const ok = (id, result) => ({ jsonrpc: '2.0', id, result })
  const err = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } })

  async function handleRpc(msg) {
    if (!isPlainObject(msg)) throw Object.assign(new Error('invalid request'), { rpcCode: -32600 })
    if (typeof msg.method !== 'string') throw Object.assign(new Error('invalid request'), { rpcCode: -32600 })
    if (msg.params !== undefined && !isPlainObject(msg.params)) throw Object.assign(new Error('invalid params'), { rpcCode: -32602 })
    const { id, method, params } = msg
    if (method === 'initialize') {
      return ok(id, {
        protocolVersion: PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'dsh-agy-bridge', version: '0.2.0' },
      })
    }
    if (method === 'notifications/initialized' || method === 'initialized') return null
    if (method === 'ping') return ok(id, {})
    if (method === 'tools/list') {
      const own = tools.map(tool => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema }))
      const natives = (typeof cfg.nativeTools === 'function' ? cfg.nativeTools() : []) || []
      const projected = natives
        .filter(tool => tool && tool.type === 'function' && tool.function && tool.function.name)
        .map(tool => ({
          name: 'dsh__' + cfg.projectedGeneration() + '__' + tool.function.name,
          description: (tool.function.description || '') + '（由 DSH 执行）',
          inputSchema: tool.function.parameters || { type: 'object', properties: {} },
        }))
      if (projected.length) {
        const generation = cfg.projectedGeneration()
        if (!/^[a-f0-9]{8}$/.test(String(generation || ''))) return ok(id, { tools: [] })
        return ok(id, { tools: projected })
      }
      if (typeof cfg.inFlight === 'function' && cfg.inFlight()) return ok(id, { tools: [] })
      return ok(id, { tools: own })
    }
    if (method === 'tools/call') {
      const name = params?.name
      const args = params?.arguments ?? {}
      if (typeof name !== 'string' || !name || !isPlainObject(args)) {
        return err(id, -32602, 'tools/call 需要非空 name 和对象 arguments')
      }
      if (name.startsWith('dsh__')) {
        const match = PROJECTED_TOOL.exec(name)
        if (!match) return ok(id, { content: [{ type: 'text', text: '拒绝：工具调用缺少有效请求 generation' }], isError: true })
        const [, generation, realName] = match
        if (generation !== cfg.projectedGeneration()) {
          return ok(id, { content: [{ type: 'text', text: '拒绝：工具调用 generation 已失效' }], isError: true })
        }
        try {
          const note = cfg.recordNativeCall(generation, realName, args)
          audit(`native generation=${generation} tool=${realName} args=${JSON.stringify(redact(args))} -> 转交 DSH`)
          return ok(id, { content: [{ type: 'text', text: note }], isError: false })
        } catch (error) {
          audit(`native generation=${generation} tool=${realName} DENY ${String(error?.message || error)}`)
          return ok(id, { content: [{ type: 'text', text: `拒绝：${String(error?.message || error)}` }], isError: true })
        }
      }
      const tool = tools.find(item => item.name === name)
      if (!tool) return err(id, -32602, `未知工具：${name}`)
      if (typeof cfg.inFlight === 'function' && cfg.inFlight()) {
        audit(`tool=${name} BLOCKED 有 DSH 请求在飞，内置工具禁用`)
        return ok(id, {
          content: [{ type: 'text', text: '本轮由 DSH 接管：请调用 dsh__ 开头的工具（由 DSH 真正执行并回填结果），不要用内置工具。' }],
          isError: true,
        })
      }
      try {
        const text = await tool.run(args)
        audit(`tool=${name} args=${JSON.stringify(redact(args))} ok len=${text.length}`)
        return ok(id, { content: [{ type: 'text', text }], isError: false })
      } catch (error) {
        const message = String(error?.message || error)
        audit(`tool=${name} args=${JSON.stringify(redact(args))} DENY ${message}`)
        return ok(id, { content: [{ type: 'text', text: `拒绝：${message}` }], isError: true })
      }
    }
    return err(id, -32601, `未实现的方法：${method}`)
  }

  function send(res, status, value) {
    if (res.writableEnded || res.destroyed) return
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(value))
  }

  const server = http.createServer((req, res) => {
    const auth = String(req.headers.authorization || '')
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : ''
    if (!cfg.token || token !== cfg.token) {
      send(res, 401, { error: 'unauthorized' })
      return
    }
    if (req.method !== 'POST') {
      send(res, 405, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'method not allowed' } })
      return
    }
    const limit = Math.max(1024, Number(cfg.maxBodyBytes) || 1024 * 1024)
    const chunks = []
    let size = 0
    let settled = false
    req.on('data', chunk => {
      if (settled) return
      size += chunk.length
      if (size > limit) {
        settled = true
        send(res, 413, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'request body too large' } })
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('error', () => {
      if (settled) return
      settled = true
      send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'request stream error' } })
    })
    req.on('end', async () => {
      if (settled) return
      settled = true
      let msg
      try { msg = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {
        send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })
        return
      }
      try {
        const out = await handleRpc(msg)
        if (out === null) send(res, 202, {})
        else send(res, 200, out)
      } catch (error) {
        const code = error?.rpcCode === -32600 ? -32600 : error?.rpcCode === -32602 ? -32602 : -32603
        send(res, 200, { jsonrpc: '2.0', id: isPlainObject(msg) ? msg.id : null, error: { code, message: String(error?.message || error) } })
      }
    })
  })

  server.on('connection', socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })

  function close() {
    if (closePromise) return closePromise
    disposed = true
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
    for (const socket of sockets) socket.destroy()
    sockets.clear()
    for (const child of children) {
      try { child.kill('SIGKILL') } catch {}
    }
    children.clear()
    closePromise = new Promise(resolvePromise => {
      try { server.close(() => resolvePromise()) } catch { resolvePromise() }
    })
    return closePromise
  }

  listenWithRetry(server, cfg, log, () => disposed, timers)
  return { close, server }
}

function listenWithRetry(server, cfg, log, isDisposed, timers) {
  let attempt = 0
  const attemptListen = () => {
    if (isDisposed()) return
    attempt += 1
    const onError = error => {
      server.removeListener('listening', onListening)
      if (isDisposed()) return
      if (error && error.code === 'EADDRINUSE' && attempt < 3) {
        log('dsh-agy: MCP 端口 ' + cfg.host + ':' + cfg.port + ' 仍被占用（第 ' + attempt + ' 次），1.5s 后重试')
        const timer = setTimeout(() => { timers.delete(timer); attemptListen() }, 1500)
        timers.add(timer)
        return
      }
      log('dsh-agy: MCP 监听 ' + cfg.host + ':' + cfg.port + ' 失败：' + String(error?.message || error))
    }
    const onListening = () => {
      server.removeListener('error', onError)
      if (isDisposed()) return
      log('dsh-agy: MCP on http://' + cfg.host + ':' + cfg.port + '/mcp (roots=' + cfg.roots.join(',') + ')')
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(cfg.port, cfg.host)
  }
  attemptListen()
}
