import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerControlApi } from '../lib/control-api.js'
import { createAgyRuntime, createRootStore } from '../lib/runtime.js'

function fixture() {
  const routes = new Map()
  let cleanup
  const scope = {
    connection: {
      fetch: {
        register(route) {
          routes.set(route.path, route)
          return async () => { routes.delete(route.path) }
        },
      },
    },
    effect(fn) { cleanup = fn() },
  }
  const ctx = { inject(_names, callback) { callback(scope) } }
  const dir = mkdtempSync(join(tmpdir(), 'agy-api-'))
  const roots = createRootStore(join(dir, 'roots.json'), ['/tmp'])
  const quotaReader = { read: async () => ({ source: 'test', stale: false, groups: [] }) }
  const runtime = createAgyRuntime({
    quotaReader,
    cfg: {
      host: '127.0.0.1', port: 8792, binary: 'agy', proxyUrl: 'http://u:p@127.0.0.1:18080',
      geminiModels: ['gemini-test'], maxPromptBytes: 100000, minIntervalMs: 0,
      maxConcurrent: 2, timeoutMs: 1000, modelTools: true, thinking: false,
      transport: 'print', acpPermission: 'allow', acpMode: 'auto',
      mcp: { enabled: true, host: '127.0.0.1', port: 8793, allowWrite: true, allowBash: true },
      token: 'never-return-this',
    },
    logger: { warn() {} }, roots, acp: null, version: 'test',
  })
  registerControlApi(ctx, runtime)
  return { routes, runtime, dir, cleanup }
}

function post(route, body, contentType = 'application/json') {
  return route.fetch(new Request('http://dsh.internal' + route.path, {
    method: 'POST',
    headers: { 'content-type': contentType },
    body: JSON.stringify(body),
  }))
}

test('GET state 返回脱敏快照', async () => {
  const { routes, runtime, dir, cleanup } = fixture()
  try {
    const response = await routes.get('/api/agy/state').fetch(new Request('http://dsh.internal/api/agy/state'))
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.ok, true)
    assert.equal(body.data.service, 'dsh-agy')
    assert.equal(body.data.config.proxyUrl, 'http://127.0.0.1:18080/')
    assert.equal(JSON.stringify(body).includes('never-return-this'), false)
    assert.equal(JSON.stringify(body).includes('u:p'), false)
  } finally {
    runtime.dispose()
    await cleanup()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('GET quota 返回宿主额度快照', async () => {
  const { routes, runtime, dir, cleanup } = fixture()
  try {
    const response = await routes.get('/api/agy/quota').fetch(new Request('http://dsh.internal/api/agy/quota'))
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.ok, true)
    assert.equal(body.data.source, 'test')
  } finally {
    runtime.dispose()
    await cleanup()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('roots 路由校验输入并持久化', async () => {
  const { routes, runtime, dir, cleanup } = fixture()
  try {
    let response = await post(routes.get('/api/agy/roots'), { roots: ['relative'] })
    assert.equal(response.status, 400)
    assert.equal((await response.json()).error.code, 'ROOTS_INVALID')

    response = await post(routes.get('/api/agy/roots'), { roots: ['/tmp', '/var/tmp', '/tmp/'] })
    assert.equal(response.status, 200)
    assert.deepEqual((await response.json()).data.roots, ['/tmp', '/var/tmp'])
    assert.deepEqual(runtime.health().roots.roots, ['/tmp', '/var/tmp'])

    response = await post(routes.get('/api/agy/roots'), { roots: ['/tmp'] }, 'text/plain')
    assert.equal(response.status, 415)
  } finally {
    runtime.dispose()
    await cleanup()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('cancel 路由返回取消数量且幂等', async () => {
  const { routes, runtime, dir, cleanup } = fixture()
  try {
    const request = runtime.registerRequest('gemini-test')
    let response = await post(routes.get('/api/agy/cancel'), { requestId: request.id })
    assert.equal(response.status, 200)
    assert.deepEqual((await response.json()).data, { cancelled: 1 })

    response = await post(routes.get('/api/agy/cancel'), { requestId: request.id })
    assert.deepEqual((await response.json()).data, { cancelled: 0 })

    response = await post(routes.get('/api/agy/cancel'), { requestId: 42 })
    assert.equal(response.status, 400)
  } finally {
    runtime.dispose()
    await cleanup()
    rmSync(dir, { recursive: true, force: true })
  }
})
