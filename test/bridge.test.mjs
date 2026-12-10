import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'

const IMAGE_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nWQAAAAASUVORK5CYII='

const FAKE_AGY = `#!/usr/bin/env node
const mode = process.env.FAKE_AGY_MODE || 'ok'
const send = value => process.stdout.write(JSON.stringify(value) + '\\n')
if (process.argv.includes('acp')) {
  let buffer = ''
  let sessionCount = 0
  let promptCount = 0
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', chunk => {
    buffer += chunk
    let index
    while ((index = buffer.indexOf('\\n')) >= 0) {
      const line = buffer.slice(0, index); buffer = buffer.slice(index + 1)
      if (!line) continue
      const message = JSON.parse(line)
      if (message.method === 'initialize') send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1 } })
      if (message.method === 'session/new') {
        if (mode === 'session-new-fail') send({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'session/new failed' } })
        else { sessionCount += 1; send({ jsonrpc: '2.0', id: message.id, result: { sessionId: 's' + sessionCount, configOptions: [] } }) }
      }
      if (message.method === 'session/prompt') {
        promptCount += 1
        if (mode === 'silent-always') continue
        if (mode === 'silent-once' && promptCount === 1) continue
        if (mode === 'thought-text') {
          for (const text of ['### ', '思考过程\\n\\n先算 20-3 和 20+3。', '**最终答案：**\\n\\n391']) {
            send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: message.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } })
          }
          send({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } })
        } else if (mode === 'thought-ok') {
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: message.params.sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'THOUGHT_ACP' } } } })
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: message.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ANSWER_ACP' } } } })
          send({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } })
        } else if (mode === 'partial-exit') {
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: message.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PARTIAL_ACP' } } } })
          setImmediate(() => process.exit(1))
        } else send({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } })
      }
    }
  })
} else {
  send({ event: 'init' })
  if (mode === 'image-ok') {
    let input = ''
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', chunk => { input += chunk })
    process.stdin.on('end', () => {
      const message = JSON.parse(input.trim())
      const hasImage = message.message.content.some(block => block.type === 'image')
      send({ event: 'step_update', step_update: { text_delta: hasImage ? 'IMAGE_PRINT' : 'NO_IMAGE_PRINT' } })
      send({ event: 'result', result: { status: 'SUCCESS' } })
    })
  } else if (mode === 'print-thought') {
    send({ event: 'step_update', step_update: { thinking_delta: 'THOUGHT_PRINT' } })
    send({ event: 'step_update', step_update: { text_delta: 'ANSWER_PRINT' } })
    send({ event: 'result', result: { status: 'SUCCESS' } })
  } else {
    send({ event: 'step_update', step_update: { text_delta: 'PRINT_FALLBACK' } })
    send({ event: 'result', result: { status: 'SUCCESS' } })
  }
}
`

async function freePort() {
  const server = http.createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}

async function fixture(mode, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-bridge-'))
  const binary = join(dir, 'fake-agy.mjs')
  writeFileSync(binary, FAKE_AGY)
  chmodSync(binary, 0o755)
  const port = await freePort()
  const cleanups = []
  const ctx = {
    logger: { info() {}, warn() {} },
    effect(fn) { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup) },
  }
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  process.env.FAKE_AGY_MODE = mode
  apply(ctx, {
    host: '127.0.0.1', port, binary, transport: 'acp', timeoutMs: 5000,
    minIntervalMs: 0, maxConcurrent: 1, bridgeToken: 'bridge-secret',
    mcp: { enabled: false, roots: [dir] },
    ...overrides,
  })
  const request = async (body, auth = true) => {
    const data = JSON.stringify(body)
    return await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port, path: '/v1/chat/completions', method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), ...(auth ? { authorization: 'Bearer bridge-secret' } : {}) },
      }, res => {
        let raw = ''
        res.setEncoding('utf8')
        res.on('data', chunk => { raw += chunk })
        res.on('end', () => resolve({ status: res.statusCode, raw }))
      })
      req.on('error', reject)
      req.end(data)
    })
  }
  const health = async () => {
    for (let i = 0; i < 40; i += 1) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/health`, { headers: { authorization: 'Bearer bridge-secret' } })
        if (response.ok) return await response.json()
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    throw new Error('bridge did not start')
  }
  await health()
  return {
    dir, port, request, health,
    async close() {
      for (const cleanup of cleanups.reverse()) { try { cleanup() } catch {} }
      if (previousHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousHome
      delete process.env.FAKE_AGY_MODE
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test('模型桥 Bearer 鉴权生效', async t => {
  const f = await fixture('ok')
  t.after(() => f.close())
  const response = await f.request({ model: 'gemini-test', stream: false, messages: [{ role: 'user', content: 'x' }] }, false)
  assert.equal(response.status, 401)
})

test('ACP 已输出后进程死亡不会回落到 print 拼接正文', async t => {
  const f = await fixture('partial-exit')
  t.after(() => f.close())
  const response = await f.request({ model: 'gemini-test', stream: false, messages: [{ role: 'user', content: 'x' }] })
  assert.equal(response.status, 502)
  assert.equal(response.raw.includes('PRINT_FALLBACK'), false)
})

test('带工具请求禁止回落到无工具 print 通道', async t => {
  const f = await fixture('session-new-fail')
  t.after(() => f.close())
  const response = await f.request({
    model: 'gemini-test', stream: false,
    tools: [{ type: 'function', function: { name: 'ping', parameters: { type: 'object' } } }],
    messages: [{ role: 'user', content: 'x' }],
  })
  assert.equal(response.status, 502)
  assert.equal(response.raw.includes('PRINT_FALLBACK'), false)
})

test('首 token 超时会安全重试一次并成功', async t => {
  const f = await fixture('silent-once', { firstTokenTimeoutMs: 50, firstTokenRetries: 1 })
  t.after(() => f.close())
  const response = await f.request({ model: 'gemini-test', stream: false, messages: [{ role: 'user', content: 'x' }] })
  assert.equal(response.status, 200)
  const health = await f.health()
  assert.equal(health.firstTokenRetries, 1)
  assert.equal(health.acp.firstTokenTimeouts, 1)
})

test('首 token 两次超时会快速失败而不是等满总超时', async t => {
  const f = await fixture('silent-always', { firstTokenTimeoutMs: 50, firstTokenRetries: 1 })
  t.after(() => f.close())
  const startedAt = Date.now()
  const response = await f.request({ model: 'gemini-test', stream: false, messages: [{ role: 'user', content: 'x' }] })
  assert.equal(response.status, 502)
  assert.ok(Date.now() - startedAt < 2000)
  const health = await f.health()
  assert.equal(health.firstTokenRetries, 1)
  assert.equal(health.acp.firstTokenTimeouts, 2)
})

test('ACP 思考流进入非流式 reasoning_content', async t => {
  const f = await fixture('thought-ok')
  t.after(() => f.close())
  const response = await f.request({ model: 'gemini-test', stream: false, messages: [{ role: 'user', content: 'x' }] })
  assert.equal(response.status, 200)
  const message = JSON.parse(response.raw).choices[0].message
  assert.equal(message.reasoning_content, 'THOUGHT_ACP')
  assert.equal(message.content, 'ANSWER_ACP')
})

test('ACP 思考流以 SSE reasoning_content 发送', async t => {
  const f = await fixture('thought-ok')
  t.after(() => f.close())
  const response = await f.request({ model: 'gemini-test', stream: true, messages: [{ role: 'user', content: 'x' }] })
  assert.equal(response.status, 200)
  assert.match(response.raw, /"reasoning_content":"THOUGHT_ACP"/)
  const content = [...response.raw.matchAll(/"content":"([^"]*)"/g)].map(match => match[1]).join('')
  assert.equal(content, 'ANSWER_ACP')
})

test('正文中的明确思考标题会被拆成 reasoning_content', async t => {
  const f = await fixture('thought-text')
  t.after(() => f.close())
  const response = await f.request({ model: 'gemini-test', stream: false, messages: [{ role: 'user', content: 'x' }] })
  assert.equal(response.status, 200)
  const message = JSON.parse(response.raw).choices[0].message
  assert.match(message.reasoning_content, /先算 20-3/)
  assert.match(message.content, /391/)
  assert.equal(message.content.includes('思考过程'), false)
})

test('正文思考标题的流式拆分跨 chunk 仍正确', async t => {
  const f = await fixture('thought-text')
  t.after(() => f.close())
  const response = await f.request({ model: 'gemini-test', stream: true, messages: [{ role: 'user', content: 'x' }] })
  assert.equal(response.status, 200)
  const reasoning = [...response.raw.matchAll(/"reasoning_content":"([^"]*)"/g)].map(match => match[1]).join('')
  const content = [...response.raw.matchAll(/"content":"([^"]*)"/g)].map(match => match[1]).join('')
  assert.match(reasoning, /先算 20-3/)
  assert.match(content, /391/)
  assert.equal(content.includes('思考过程'), false)
})

test('print 通道的 thinking_delta 也能透传', async t => {
  const f = await fixture('print-thought', { transport: 'print' })
  t.after(() => f.close())
  const response = await f.request({ model: 'gemini-test', stream: false, messages: [{ role: 'user', content: 'x' }] })
  assert.equal(response.status, 200)
  const message = JSON.parse(response.raw).choices[0].message
  assert.equal(message.reasoning_content, 'THOUGHT_PRINT')
  assert.equal(message.content, 'ANSWER_PRINT')
})

test('print fallback 的 stream-json 携带图片块', async t => {
  const f = await fixture('image-ok', { transport: 'print' })
  t.after(() => f.close())
  const response = await f.request({
    model: 'gemini-test', stream: false,
    messages: [{ role: 'user', content: [
      { type: 'text', text: 'look' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,' + IMAGE_PNG } },
    ] }],
  })
  assert.equal(response.status, 200)
  assert.equal(JSON.parse(response.raw).choices[0].message.content, 'IMAGE_PRINT')
  const health = await f.health()
  assert.equal(health.images.blocks, 1)
})

test('非法图片 URL 返回 400 且服务保持可用', async t => {
  const f = await fixture('ok')
  t.after(() => f.close())
  const response = await f.request({
    model: 'gemini-test', stream: false,
    messages: [{ role: 'user', content: [
      { type: 'image_url', image_url: { url: 'https://example.com/image.png' } },
    ] }],
  })
  assert.equal(response.status, 400)
  assert.equal(JSON.parse(response.raw).error.code, 'IMAGE_URL_UNSUPPORTED')
  const health = await f.health()
  assert.equal(health.images.lastError, '仅支持图片 data URI，不在 Host 侧拉取远程 URL')
})

test('大于旧 4 MiB 限制的图片请求可读取', async t => {
  const f = await fixture('image-ok', { transport: 'print' })
  t.after(() => f.close())
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(4 * 1024 * 1024),
  ]).toString('base64')
  const response = await f.request({
    model: 'gemini-test', stream: false,
    messages: [{ role: 'user', content: [
      { type: 'image_url', image_url: { url: 'data:image/png;base64,' + png } },
    ] }],
  })
  assert.equal(response.status, 200)
  assert.equal(JSON.parse(response.raw).choices[0].message.content, 'IMAGE_PRINT')
})

test('工具请求完成后预热会话可被下一轮复用', async t => {
  const f = await fixture('ok', { prewarmDelayMs: 50, mcp: { enabled: true, port: 0, roots: ['/tmp'] } })
  t.after(() => f.close())
  const tools = [{ type: 'function', function: { name: 'ping', parameters: { type: 'object' } } }]
  const first = await f.request({ model: 'gemini-test', stream: false, tools, messages: [{ role: 'user', content: 'first' }] })
  assert.equal(first.status, 200)
  let health = await f.health()
  for (let i = 0; i < 40 && health.prewarmedSessions < 1; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 50))
    health = await f.health()
  }
  assert.equal(health.prewarmedSessions, 1)
  const second = await f.request({ model: 'gemini-test', stream: false, tools, messages: [{ role: 'user', content: 'second' }] })
  assert.equal(second.status, 200)
  health = await f.health()
  assert.equal(health.acp.acpPrewarmed, 1)
  assert.equal(health.acp.lastSessionNewMs, 0)
})

test('无工具请求在 session/new 前失败仍可安全回落 print', async t => {
  const f = await fixture('session-new-fail')
  t.after(() => f.close())
  const response = await f.request({ model: 'gemini-test', stream: false, messages: [{ role: 'user', content: 'x' }] })
  assert.equal(response.status, 200)
  assert.equal(JSON.parse(response.raw).choices[0].message.content, 'PRINT_FALLBACK')
})
