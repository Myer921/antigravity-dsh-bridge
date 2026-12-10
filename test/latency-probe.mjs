import http from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'

const PORT = Number(process.env.LATENCY_PORT || 8799)
const MCP_PORT = Number(process.env.LATENCY_MCP_PORT || 8798)
const MODEL = process.env.LATENCY_MODEL || 'gemini-3.8-flash-low'
const TIMEOUT = Number(process.env.LATENCY_TIMEOUT_MS || 180000)
const home = mkdtempSync(join(tmpdir(), 'agy-latency-'))
const cleanups = []
const ctx = {
  logger: {
    info: (...args) => console.log('[bridge]', ...args),
    warn: (...args) => console.warn('[bridge:warn]', ...args),
  },
  effect(fn) {
    const cleanup = fn()
    if (typeof cleanup === 'function') cleanups.push(cleanup)
  },
}

function request(body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body)
    const startedAt = Date.now()
    const req = http.request({
      host: '127.0.0.1', port: PORT, path: '/v1/chat/completions', method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) },
    }, res => {
      let raw = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { raw += chunk })
      res.on('end', () => resolve({ status: res.statusCode, raw, elapsedMs: Date.now() - startedAt }))
    })
    req.on('error', reject)
    req.end(data)
  })
}

function getHealth() {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: PORT, path: '/health' }, res => {
      let raw = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { raw += chunk })
      res.on('end', () => resolve(JSON.parse(raw)))
    }).on('error', reject)
  })
}

async function waitHealth() {
  for (let i = 0; i < 40; i += 1) {
    try { return await getHealth() } catch {}
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  throw new Error('bridge did not start')
}

function summary(label, response, health) {
  let text = ''
  try {
    const parsed = JSON.parse(response.raw)
    text = parsed.choices?.[0]?.message?.content || ''
  } catch {}
  console.log('\n=== ' + label + ' ===')
  console.log(JSON.stringify({
    status: response.status,
    elapsedMs: response.elapsedMs,
    text: text.slice(0, 80),
    acp: health.acp,
    sessions: health.sessions,
    connections: health.connections,
  }, null, 2))
}

async function main() {
  apply(ctx, {
    transport: 'acp', port: PORT, timeoutMs: TIMEOUT,
    minIntervalMs: 0, maxConcurrent: 1,
    mcp: { enabled: true, port: MCP_PORT, roots: [home] },
  })
  await waitHealth()

  const counts = (process.env.LATENCY_TOOL_COUNTS || '0,1')
    .split(',').map(value => Number(value.trim())).filter(value => Number.isInteger(value) && value >= 0)
  for (const count of counts) {
    const tools = Array.from({ length: count }, (_, index) => ({
      type: 'function',
      function: {
        name: 'probe_' + count + '_' + index,
        description: '诊断用工具 ' + index + '：读取或修改工作区中的文件，并返回结构化结果。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '工作区相对路径' },
            content: { type: 'string', description: '需要写入的完整文本内容' },
            options: { type: 'object', description: '附加选项', additionalProperties: true },
          },
          required: ['path'],
          additionalProperties: false,
        },
      },
    }))
    const response = await request({
      model: MODEL, stream: false, tools,
      messages: [{ role: 'user', content: process.env.LATENCY_PROMPT || '只回答 OK，不要调用工具' }],
    })
    summary('cold with ' + count + ' tools', response, await getHealth())
    if (process.env.LATENCY_WAIT_PREWARM === '1' && count > 0) {
      let health = await getHealth()
      for (let i = 0; i < 80 && health.prewarmedSessions < 1; i += 1) {
        await new Promise(resolve => setTimeout(resolve, 250))
        health = await getHealth()
      }
      const repeated = await request({
        model: MODEL, stream: false, tools,
        messages: [{ role: 'user', content: process.env.LATENCY_PROMPT || '只回答 OK，不要调用工具' }],
      })
      summary('prewarmed with ' + count + ' tools', repeated, await getHealth())
    }
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
}).finally(() => {
  for (const cleanup of cleanups.reverse()) {
    try { cleanup() } catch {}
  }
  rmSync(home, { recursive: true, force: true })
})
