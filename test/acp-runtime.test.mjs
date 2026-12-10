import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import {
  AcpCancelledError,
  AcpRetryableError,
  AcpTerminalError,
  AcpUnavailableError,
  createAcpTransport,
} from '../lib/acp.js'

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(predicate, label = 'condition') {
  const deadline = Date.now() + 1000
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for ' + label)
    await delay(5)
  }
}

async function settleWithin(promise, label = 'operation') {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timed out waiting for ' + label)), 500)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

class FakeChild extends EventEmitter {
  constructor(handler) {
    super()
    this.handler = handler
    this.buf = ''
    this.killed = false
    this.stdout = new EventEmitter()
    this.stdout.setEncoding = () => {}
    this.stderr = new EventEmitter()
    this.stderr.setEncoding = () => {}
    this.stdin = new EventEmitter()
    this.stdin.writable = true
    this.stdin.write = chunk => {
      this.buf += chunk
      let index
      while ((index = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, index)
        this.buf = this.buf.slice(index + 1)
        if (line) this.handler?.(this, JSON.parse(line))
      }
      return true
    }
  }

  send(message) {
    this.stdout.emit('data', Buffer.from(JSON.stringify(message) + '\n'))
  }

  reply(message, result) {
    this.send({ jsonrpc: '2.0', id: message.id, result })
  }

  replyError(message, messageText = 'failed') {
    this.send({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: messageText } })
  }

  update(sessionId, text) {
    const params = { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } }
    if (sessionId !== undefined) params.sessionId = sessionId
    this.send({ jsonrpc: '2.0', method: 'session/update', params })
  }

  close(code = 0) {
    this.emit('close', code)
  }

  kill() {
    this.killed = true
    queueMicrotask(() => this.close(-9))
    return true
  }
}

function fakeSpawn(handler) {
  const children = []
  return {
    children,
    spawn() {
      const child = new FakeChild(handler)
      child.index = children.length
      children.push(child)
      return child
    },
  }
}

function fixture(spawn, overrides = {}) {
  const logger = { info() {}, warn() {} }
  const transport = createAcpTransport({
    binary: 'fake-agy',
    proxyUrl: '',
    timeoutMs: 1000,
    acpPermission: 'allow',
    acpMode: 'auto',
    thinking: false,
    maxPromptBytes: 100000,
    ...overrides,
  }, logger, { cwd: '/tmp', spawn })
  return { transport, logger }
}

const userMessages = text => [{ role: 'user', content: text }]

test('ACP 同连接串行运行，无 sessionId 的更新被丢弃', async t => {
  let sessionCount = 0
  let promptCount = 0
  let activePrompts = 0
  let maxActivePrompts = 0
  let held
  const fake = fakeSpawn((child, message) => {
    if (message.method === 'initialize') child.reply(message, { protocolVersion: 1, authMethods: [] })
    if (message.method === 'session/new') {
      sessionCount += 1
      child.reply(message, { sessionId: 's' + sessionCount, configOptions: [] })
    }
    if (message.method === 'session/prompt') {
      promptCount += 1
      activePrompts += 1
      maxActivePrompts = Math.max(maxActivePrompts, activePrompts)
      const sessionId = message.params.sessionId
      child.update(undefined, 'UNSCOPED')
      child.update(sessionId, sessionId === 's1' ? 'FIRST' : 'SECOND')
      if (sessionId === 's1') held = { child, message }
      else {
        activePrompts -= 1
        child.reply(message, { stopReason: 'end_turn' })
      }
    }
  })
  const { transport } = fixture(fake.spawn)
  t.after(() => transport.dispose())

  const firstEvents = []
  const secondEvents = []
  const first = transport.run({
    model: 'gemini-test', messages: userMessages('one'), prompt: 'one', toolsSignature: '-',
    onEvent: (kind, text) => { if (kind === 'text') firstEvents.push(text) },
  })
  await waitFor(() => held, 'first prompt')
  const second = transport.run({
    model: 'gemini-test', messages: userMessages('two'), prompt: 'two', toolsSignature: '-',
    onEvent: (kind, text) => { if (kind === 'text') secondEvents.push(text) },
  })
  await delay(30)
  assert.equal(sessionCount, 1)
  assert.equal(promptCount, 1)

  held.child.reply(held.message, { stopReason: 'end_turn' })
  activePrompts -= 1
  await Promise.all([first, second])
  assert.equal(maxActivePrompts, 1)
  assert.equal(sessionCount, 2)
  assert.deepEqual(firstEvents, ['FIRST'])
  assert.deepEqual(secondEvents, ['SECOND'])
})

test('ACP initialize、session/new、prompt 阶段均可快速取消', async t => {
  await t.test('initialize 取消会终止子进程', async () => {
    let initializeSeen = false
    const fake = fakeSpawn((child, message) => {
      if (message.method === 'initialize') initializeSeen = true
    })
    const { transport } = fixture(fake.spawn)
    t.after(() => transport.dispose())
    let abort
    const hooks = { onSpawn(fn) { abort = fn } }
    const pending = transport.run({ model: 'gemini-test', messages: userMessages('x'), prompt: 'x', hooks })
    await waitFor(() => initializeSeen, 'initialize')
    await waitFor(() => typeof abort === 'function', 'abort hook')
    const rejected = assert.rejects(pending, AcpCancelledError)
    abort('stop initialize')
    await settleWithin(rejected, 'initialize cancellation')
    assert.equal(fake.children[0].killed, true)
  })

  await t.test('session/new 取消会终止子进程', async () => {
    let sessionNewSeen = false
    const fake = fakeSpawn((child, message) => {
      if (message.method === 'initialize') child.reply(message, { protocolVersion: 1 })
      if (message.method === 'session/new') sessionNewSeen = true
    })
    const { transport } = fixture(fake.spawn)
    t.after(() => transport.dispose())
    let abort
    const hooks = { onSpawn(fn) { abort = fn } }
    const pending = transport.run({ model: 'gemini-test', messages: userMessages('x'), prompt: 'x', hooks })
    await waitFor(() => sessionNewSeen, 'session/new')
    const rejected = assert.rejects(pending, AcpCancelledError)
    abort('stop session/new')
    await settleWithin(rejected, 'session/new cancellation')
    assert.equal(fake.children[0].killed, true)
  })

  await t.test('prompt 取消会发送 session/cancel 并清空会话缓存', async () => {
    let promptMessage
    const cancels = []
    const fake = fakeSpawn((child, message) => {
      if (message.method === 'initialize') child.reply(message, { protocolVersion: 1 })
      if (message.method === 'session/new') child.reply(message, { sessionId: 's1', configOptions: [] })
      if (message.method === 'session/prompt') promptMessage = message
      if (message.method === 'session/cancel') cancels.push(message.params)
    })
    const { transport } = fixture(fake.spawn)
    t.after(() => transport.dispose())
    let abort
    const hooks = { onSpawn(fn) { abort = fn } }
    const pending = transport.run({ model: 'gemini-test', messages: userMessages('x'), prompt: 'x', hooks })
    await waitFor(() => promptMessage, 'prompt')
    const rejected = assert.rejects(pending, AcpCancelledError)
    abort('stop prompt')
    await settleWithin(rejected, 'prompt cancellation')
    assert.deepEqual(cancels, [{ sessionId: 's1' }])
    assert.equal(transport.health().sessions, 0)
  })
})

test('ACP 投影工具调用立即结束本地 promise 并清理迟到响应', async t => {
  let promptCount = 0
  let sessionCount = 0
  let firstPrompt
  const cancels = []
  const events = []
  const fake = fakeSpawn((child, message) => {
    if (message.method === 'initialize') child.reply(message, { protocolVersion: 1 })
    if (message.method === 'session/new') {
      sessionCount += 1
      child.reply(message, { sessionId: 's' + sessionCount, configOptions: [] })
    }
    if (message.method === 'session/prompt') {
      promptCount += 1
      if (promptCount === 1) {
        firstPrompt = message
        child.update(message.params.sessionId, 'WORKING')
      } else child.reply(message, { stopReason: 'end_turn' })
    }
    if (message.method === 'session/cancel') cancels.push(message.params)
  })
  const { transport } = fixture(fake.spawn)
  t.after(() => transport.dispose())
  const hooks = {}
  const args = { model: 'gemini-test', messages: userMessages('x'), prompt: 'x', hooks, onEvent: (kind, text) => events.push([kind, text]) }
  const pending = transport.run(args)
  await waitFor(() => firstPrompt && typeof hooks.onProjectedCall === 'function', 'projected hook')
  hooks.onProjectedCall()
  const result = await settleWithin(pending, 'projected call settlement')
  assert.equal(result.text, 'WORKING')
  assert.equal(result.sessionId, 's1')
  assert.deepEqual(cancels, [{ sessionId: 's1' }])
  assert.equal(transport.health().sessions, 0)

  const firstChild = fake.children[0]
  firstChild.reply(firstPrompt, { stopReason: 'end_turn' })
  firstChild.update('s1', 'LATE')
  await delay(10)
  assert.equal(events.some(([, text]) => text === 'LATE'), false)

  const second = await transport.run(args)
  assert.equal(second.sessionId, 's2')
  assert.equal(sessionCount, 2)
})

test('ACP prompt 开始后进程死亡返回 terminal error，失败后连接可恢复', async t => {
  let sessionCount = 0
  const fake = fakeSpawn((child, message) => {
    if (message.method === 'initialize') child.reply(message, { protocolVersion: 1 })
    if (message.method === 'session/new') {
      sessionCount += 1
      child.reply(message, { sessionId: 's' + sessionCount, configOptions: [] })
    }
    if (message.method === 'session/prompt') {
      if (child.index === 0) queueMicrotask(() => child.close(1))
      else child.reply(message, { stopReason: 'end_turn' })
    }
  })
  const { transport } = fixture(fake.spawn)
  t.after(() => transport.dispose())
  const args = { model: 'gemini-test', messages: userMessages('x'), prompt: 'x' }
  await assert.rejects(transport.run(args), error =>
    error instanceof AcpTerminalError && !(error instanceof AcpUnavailableError))
  assert.equal(transport.health().sessions, 0)
  const recovered = await transport.run(args)
  assert.equal(recovered.sessionId, 's2')
  assert.equal(fake.children.length, 2)
})

test('ACP 初始化失败关闭子进程，session/new 协议错误仍可回落', async t => {
  let sessionNewAttempts = 0
  const fake = fakeSpawn((child, message) => {
    if (message.method === 'initialize') {
      if (child.index === 0) child.replyError(message, 'initialize failed')
      else child.reply(message, { protocolVersion: 1 })
    }
    if (message.method === 'session/new') {
      sessionNewAttempts += 1
      if (child.index === 1 && sessionNewAttempts === 1) child.replyError(message, 'session/new failed')
      else child.reply(message, { sessionId: 's1', configOptions: [] })
    }
    if (message.method === 'session/prompt') child.reply(message, { stopReason: 'end_turn' })
  })
  const { transport } = fixture(fake.spawn)
  t.after(() => transport.dispose())
  const args = { model: 'gemini-test', messages: userMessages('x'), prompt: 'x' }
  await assert.rejects(transport.run(args), AcpUnavailableError)
  assert.equal(fake.children[0].killed, true)
  await assert.rejects(transport.run(args), AcpUnavailableError)
  const result = await transport.run(args)
  assert.equal(result.sessionId, 's1')
  assert.equal(fake.children.length, 2)
})

test('ACP thought chunk 以 reasoning 事件透传', async t => {
  const fake = fakeSpawn((child, message) => {
    if (message.method === 'initialize') child.reply(message, { protocolVersion: 1 })
    if (message.method === 'session/new') child.reply(message, { sessionId: 's1', configOptions: [] })
    if (message.method === 'session/prompt') {
      child.send({ jsonrpc: '2.0', method: 'session/update', params: {
        sessionId: 's1', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'think' } },
      } })
      child.reply(message, { stopReason: 'end_turn' })
    }
  })
  const { transport } = fixture(fake.spawn, { thinking: true })
  t.after(() => transport.dispose())
  const events = []
  await transport.run({
    model: 'gemini-test', messages: userMessages('x'), prompt: 'x',
    onEvent: (kind, text) => { if (kind === 'reasoning') events.push(text) },
  })
  assert.deepEqual(events, ['think'])
})

const IMAGE_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nWQAAAAASUVORK5CYII='
const IMAGE_GIF = 'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='
const imageMessage = (text, data = IMAGE_PNG, mime = 'image/png') => ({
  role: 'user',
  content: [
    { type: 'text', text },
    { type: 'image_url', image_url: { url: `data:${mime};base64,${data}` } },
  ],
})

test('ACP 冷路径把图片块与文本一起发送', async t => {
  let captured
  const fake = fakeSpawn((child, message) => {
    if (message.method === 'initialize') child.reply(message, { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } })
    if (message.method === 'session/new') child.reply(message, { sessionId: 's-image', configOptions: [] })
    if (message.method === 'session/prompt') {
      captured = message.params
      child.reply(message, { stopReason: 'end_turn' })
    }
  })
  const { transport } = fixture(fake.spawn)
  t.after(() => transport.dispose())
  await transport.run({ model: 'gemini-test', messages: [imageMessage('look')], prompt: 'look' })
  assert.equal(captured.prompt[0].type, 'text')
  assert.deepEqual(captured.prompt[1], { type: 'image', data: IMAGE_PNG, mimeType: 'image/png' })
})

test('ACP 纯图片消息不发送空文本块', async t => {
  let captured
  const fake = fakeSpawn((child, message) => {
    if (message.method === 'initialize') child.reply(message, { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } })
    if (message.method === 'session/new') child.reply(message, { sessionId: 's-image-only', configOptions: [] })
    if (message.method === 'session/prompt') {
      captured = message.params
      child.reply(message, { stopReason: 'end_turn' })
    }
  })
  const { transport } = fixture(fake.spawn)
  t.after(() => transport.dispose())
  await transport.run({ model: 'gemini-test', messages: [imageMessage('')], prompt: '' })
  assert.deepEqual(captured.prompt, [{ type: 'image', data: IMAGE_PNG, mimeType: 'image/png' }])
})

test('ACP 暖路径只发送新增图片', async t => {
  const prompts = []
  const fake = fakeSpawn((child, message) => {
    if (message.method === 'initialize') child.reply(message, { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } })
    if (message.method === 'session/new') child.reply(message, { sessionId: 's-warm-image', configOptions: [] })
    if (message.method === 'session/prompt') {
      prompts.push(message.params.prompt)
      child.reply(message, { stopReason: 'end_turn' })
    }
  })
  const { transport } = fixture(fake.spawn)
  t.after(() => transport.dispose())
  const first = imageMessage('first')
  await transport.run({ model: 'gemini-test', messages: [first], prompt: 'first' })
  const second = imageMessage('second', IMAGE_GIF, 'image/gif')
  await transport.run({ model: 'gemini-test', messages: [first, second], prompt: 'second' })
  assert.equal(prompts.length, 2)
  assert.equal(prompts[0].filter(block => block.type === 'image').length, 1)
  assert.deepEqual(prompts[1].filter(block => block.type === 'image'), [{ type: 'image', data: IMAGE_GIF, mimeType: 'image/gif' }])
})

test('ACP 未声明图片能力时明确失败', async t => {
  const fake = fakeSpawn((child, message) => {
    if (message.method === 'initialize') child.reply(message, { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: false } } })
    if (message.method === 'session/new') child.reply(message, { sessionId: 's-no-image', configOptions: [] })
  })
  const { transport } = fixture(fake.spawn)
  t.after(() => transport.dispose())
  await assert.rejects(
    transport.run({ model: 'gemini-test', messages: [imageMessage('look')], prompt: 'look' }),
    error => error instanceof AcpUnavailableError && /图片/.test(error.message),
  )
})

test('ACP 首 token 超时返回可重试错误并取消会话', async t => {
  const cancels = []
  const fake = fakeSpawn((child, message) => {
    if (message.method === 'initialize') child.reply(message, { protocolVersion: 1 })
    if (message.method === 'session/new') child.reply(message, { sessionId: 's1', configOptions: [] })
    if (message.method === 'session/prompt') {
      child.send({ jsonrpc: '2.0', method: 'session/update', params: {
        sessionId: message.params.sessionId,
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hidden thought' } },
      } })
    }
    if (message.method === 'session/cancel') cancels.push(message.params)
  })
  const { transport } = fixture(fake.spawn)
  t.after(() => transport.dispose())
  await assert.rejects(transport.run({
    model: 'gemini-test', messages: userMessages('x'), prompt: 'x', firstTokenTimeoutMs: 30,
  }), AcpRetryableError)
  assert.deepEqual(cancels, [{ sessionId: 's1' }])
  assert.equal(transport.health().acp.firstTokenTimeouts, 1)
  assert.equal(transport.health().sessions, 0)
})

test('ACP 预热空会话可被下一个冷对话复用', async t => {
  let sessionCount = 0
  const fake = fakeSpawn((child, message) => {
    if (message.method === 'initialize') child.reply(message, { protocolVersion: 1 })
    if (message.method === 'session/new') {
      sessionCount += 1
      child.reply(message, { sessionId: 's' + sessionCount, configOptions: [] })
    }
    if (message.method === 'session/prompt') child.reply(message, { stopReason: 'end_turn' })
  })
  const { transport } = fixture(fake.spawn)
  t.after(() => transport.dispose())
  assert.equal(await transport.prewarm({
    model: 'gemini-test', toolsSignature: 'sig', mcpServers: [], generation: 'deadbeef',
  }), true)
  assert.equal(transport.health().prewarmedSessions, 1)
  let bound = null
  const result = await transport.run({
    model: 'gemini-test', messages: userMessages('new conversation'), prompt: 'new',
    toolsSignature: 'sig', mcpServers: [], onSession: info => { bound = info },
  })
  assert.equal(result.prewarmed, true)
  assert.equal(bound.generation, 'deadbeef')
  assert.equal(sessionCount, 1)
  assert.equal(transport.health().prewarmedSessions, 0)
  assert.equal(transport.health().acp.lastSessionNewMs, 0)
})

test('ACP 暖路径最终 promptText 遵守字节预算并保留分阶段计时', async t => {
  let sessionCount = 0
  const prompts = []
  const fake = fakeSpawn((child, message) => {
    if (message.method === 'initialize') child.reply(message, { protocolVersion: 1 })
    if (message.method === 'session/new') {
      sessionCount += 1
      child.reply(message, { sessionId: 's' + sessionCount, configOptions: [] })
    }
    if (message.method === 'session/prompt') {
      prompts.push(message.params.prompt[0].text)
      child.update(message.params.sessionId, 'ok')
      child.reply(message, { stopReason: 'end_turn' })
    }
  })
  const { transport } = fixture(fake.spawn)
  t.after(() => transport.dispose())
  const maxPromptBytes = 80
  const first = await transport.run({
    model: 'gemini-test', messages: userMessages('seed'), prompt: 'COLD', maxPromptBytes,
  })
  assert.equal(first.text, 'ok')
  const longTail = 'START' + 'x'.repeat(300) + 'END'
  const second = await transport.run({
    model: 'gemini-test',
    messages: [
      { role: 'user', content: 'seed' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: longTail },
    ],
    prompt: longTail,
    maxPromptBytes,
  })
  assert.equal(second.warm, true)
  assert.equal(second.promptTruncated, true)
  assert.equal(sessionCount, 1)
  const warmPrompt = prompts[1]
  assert.ok(Buffer.byteLength(warmPrompt, 'utf8') <= maxPromptBytes)
  assert.ok(warmPrompt.startsWith('START'))
  assert.ok(warmPrompt.endsWith('END'))
  assert.match(warmPrompt, /截断/)

  const timings = transport.health().acp
  for (const key of [
    'lastInitMs', 'lastInitWaitMs', 'lastSessionNewMs', 'lastConfigMs',
    'lastPromptMs', 'lastFirstChunkMs', 'lastRunMs',
  ]) assert.equal(typeof timings[key], 'number', key)
  assert.equal(timings.lastPromptTruncated, true)
})
