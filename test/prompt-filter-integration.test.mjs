import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'

async function freePort() {
  const server = http.createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}

test('dsh-agy 注册的监听器只对 agy 生效', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-prompt-filter-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  const listeners = new Map()
  const cleanups = []
  const scope = {
    on(event, handler) { listeners.set(event, handler) },
    effect(fn) { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup) },
    connection: { fetch: { register() { return async () => {} } } },
  }
  const ctx = {
    logger: { info() {}, warn() {} },
    effect(fn) { const cleanup = fn(); if (typeof cleanup === 'function') cleanups.push(cleanup) },
    inject(names, callback) {
      if (names.includes('systemPrompt') || names.includes('connection')) callback(scope)
    },
    on(event, handler) { listeners.set(event, handler) },
  }
  apply(ctx, {
    host: '127.0.0.1', port: await freePort(), transport: 'print',
    mcp: { enabled: false, roots: [dir] },
  })
  t.after(() => {
    for (const cleanup of cleanups.reverse()) { try { cleanup() } catch {} }
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    rmSync(dir, { recursive: true, force: true })
  })

  const assembly = {
    sections: [{ name: 'uncensored:armor', text: 'armor' }, { name: 'tool:bash', text: 'base' }],
    contexts: [], variables: {}, tools: [],
  }
  const assemble = listeners.get('system-prompt/assemble')
  assert.equal(typeof assemble, 'function')
  const agy = await assemble(assembly, { modelSelection: { provider: 'agy' } }, async () => assembly)
  assert.deepEqual(agy.sections.map(section => section.name), ['tool:bash'])
  const other = await assemble(assembly, { modelSelection: { provider: 'other' } }, async () => assembly)
  assert.equal(other, assembly)

  const normal = { role: 'user', content: [{ type: 'text', text: 'normal' }], source: { kind: 'user' } }
  const retry = { role: 'user', content: [{ type: 'text', text: 'retry' }], source: { kind: 'refusal-retry' } }
  const decision = { kind: 'enter', messages: [normal, retry], startsRequestSeries: true }
  const preStep = listeners.get('agent/pre-step')
  assert.equal(typeof preStep, 'function')
  const filtered = await preStep({ modelSelection: { provider: 'agy' }, messages: decision.messages }, async () => decision)
  assert.deepEqual(filtered.messages, [normal])
  assert.equal(filtered.startsRequestSeries, true)
  const untouched = await preStep({ modelSelection: { provider: 'other' }, messages: decision.messages }, async () => decision)
  assert.equal(untouched, decision)
})
