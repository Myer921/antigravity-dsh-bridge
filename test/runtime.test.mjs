import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgyError, createAgyRuntime, createRootStore } from '../lib/runtime.js'

function config(overrides = {}) {
  return {
    host: '127.0.0.1', port: 8792, binary: 'agy', proxyUrl: '',
    geminiModels: ['gemini-test'], maxPromptBytes: 100000, minIntervalMs: 0,
    maxConcurrent: 1, timeoutMs: 1000, modelTools: true, thinking: false,
    transport: 'acp', acpPermission: 'allow', acpMode: 'auto',
    mcp: { enabled: true, host: '127.0.0.1', port: 8793, allowWrite: true, allowBash: true },
    ...overrides,
  }
}

function fakeResponse() {
  return {
    statusCode: 200,
    writableEnded: false,
    headers: {},
    setHeader(name, value) { this.headers[name] = value },
    end() { this.writableEnded = true },
  }
}

function runtimeFor(overrides = {}, acp = null) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-runtime-'))
  const roots = createRootStore(join(dir, 'roots.json'), ['/tmp'])
  const logger = { warn() {} }
  const runtime = createAgyRuntime({ cfg: config(overrides), logger, roots, acp, version: 'test' })
  return { runtime, roots, dir }
}

test('roots 校验、去重与原子持久化', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-roots-'))
  try {
    const file = join(dir, 'nested', 'roots.json')
    const store = createRootStore(file, ['/tmp'])
    assert.deepEqual(store.get(), ['/tmp'])
    assert.deepEqual(store.set(['/tmp', '/var/tmp', '/tmp/']), ['/tmp', '/var/tmp'])
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).roots, ['/tmp', '/var/tmp'])
    assert.throws(() => store.set([]), AgyError)
    assert.throws(() => store.set(['relative/path']), AgyError)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('roots 损坏时 fail closed 并暴露错误', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-roots-bad-'))
  try {
    const file = join(dir, 'roots.json')
    const store = createRootStore(file, ['/tmp'])
    writeFileSync(file, '{broken', 'utf8')
    assert.deepEqual(store.get(), [])
    assert.equal(typeof store.error(), 'string')
    assert.deepEqual(store.set(['/tmp']), ['/tmp'])
    assert.equal(store.error(), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('health 脱敏代理 URL 且不泄露 token/prompt', () => {
  const { runtime, dir } = runtimeFor({
    proxyUrl: 'http://user:secret@127.0.0.1:18080/?api_token=QUERY_SECRET#FRAGMENT_SECRET',
    token: 'top-secret',
  }, {
    health: () => ({ transport: 'acp', sessions: 0, connections: [{ key: 'x', ready: false, dead: 'Bearer AUTH_SECRET' }], acp: { lastError: 'token=ERROR_SECRET' } }),
    listSessions: () => [],
  })
  try {
    const health = runtime.health()
    assert.equal(health.config.proxyUrl, 'http://127.0.0.1:18080/')
    assert.equal(health.promptFilter.provider, 'agy')
    assert.equal(health.promptFilter.filteredSections, 0)
    const serialized = JSON.stringify(health)
    assert.equal(serialized.includes('top-secret'), false)
    assert.equal(serialized.includes('QUERY_SECRET'), false)
    assert.equal(serialized.includes('FRAGMENT_SECRET'), false)
    assert.equal(serialized.includes('AUTH_SECRET'), false)
    assert.equal(serialized.includes('ERROR_SECRET'), false)
    assert.equal(serialized.includes('raw user text'), false)
  } finally {
    runtime.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('排队请求可取消并释放响应', async () => {
  const { runtime, dir } = runtimeFor({ maxConcurrent: 1 })
  try {
    let releaseFirst
    const first = runtime.registerRequest('model-a')
    runtime.bindResponse(first, fakeResponse())
    const blocked = runtime.enqueue(async () => {
      assert.equal(runtime.beginRequest(first), true)
      await new Promise(resolve => { releaseFirst = resolve })
      runtime.finishRequest(first)
    })
    await new Promise(resolve => setImmediate(resolve))

    const second = runtime.registerRequest('model-b')
    const response = fakeResponse()
    runtime.bindResponse(second, response)
    const queued = runtime.enqueue(async () => {
      if (second.cancelled) return
      assert.equal(runtime.beginRequest(second), true)
      runtime.finishRequest(second)
    })
    assert.equal(runtime.cancel(second.id), true)
    assert.equal(response.statusCode, 499)
    assert.equal(response.writableEnded, true)
    assert.equal(runtime.health().activeRequests.some(item => item.id === second.id), false)
    assert.equal(runtime.stats.aborted, 1)

    releaseFirst()
    await Promise.all([blocked, queued])
    assert.equal(runtime.stats.running, 0)
  } finally {
    runtime.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('队列满时返回 QUEUE_FULL 且不注册新任务', async () => {
  const { runtime, dir } = runtimeFor({ maxConcurrent: 1, maxQueue: 1 })
  try {
    let releaseFirst
    const first = runtime.registerRequest('model-a')
    const blocked = runtime.enqueue(async () => {
      runtime.beginRequest(first)
      await new Promise(resolve => { releaseFirst = resolve })
      runtime.finishRequest(first)
    })
    await new Promise(resolve => setImmediate(resolve))
    const second = runtime.registerRequest('model-b')
    const queued = runtime.enqueue(async () => {})
    await assert.rejects(runtime.enqueue(async () => {}), error => error.code === 'QUEUE_FULL' && error.status === 429)
    runtime.cancel(second.id)
    releaseFirst()
    await Promise.all([blocked, queued])
  } finally {
    runtime.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('运行请求取消调用 abort 并可重复取消', () => {
  const { runtime, dir } = runtimeFor()
  try {
    const request = runtime.registerRequest('model-a')
    runtime.beginRequest(request)
    let aborted = 0
    request.abort = () => { aborted += 1 }
    assert.equal(runtime.cancel(request.id), true)
    assert.equal(aborted, 1)
    assert.equal(runtime.cancel(request.id), false)
    assert.equal(aborted, 1)
    runtime.finishRequest(request)
    assert.equal(runtime.cancel(request.id), false)
    assert.equal(runtime.stats.running, 0)
  } finally {
    runtime.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('工具投影调用与钩子只属于当前活动请求', () => {
  const { runtime, dir } = runtimeFor()
  try {
    const tools = [{ type: 'function', function: { name: 'ping' } }]
    const request = runtime.registerRequest('model-a')
    runtime.setActiveTools(tools, request)
    assert.match(runtime.projectedGeneration(), /^[a-f0-9]{8}$/)
    runtime.bindGeneration(request, 'cafebabe')
    const generation = runtime.projectedGeneration()
    assert.equal(generation, 'cafebabe')
    let projected = 0
    runtime.setProjectedCallHook(() => { projected += 1 })
    const note = runtime.recordNativeCall(generation, 'ping', {})
    assert.match(note, /DSH 真正执行/)
    assert.deepEqual(runtime.activeCalls().map(call => call.name), ['ping'])
    assert.equal(projected, 1)
    assert.throws(() => runtime.recordNativeCall('00000000', 'ping', {}), AgyError)
    runtime.clearActiveTools()
    assert.deepEqual(runtime.activeCalls(), [])
    assert.deepEqual(runtime.nativeTools(), [])
  } finally {
    runtime.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})
