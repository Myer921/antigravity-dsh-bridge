import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMcpServer } from '../lib/mcp.js'

async function fixture(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-mcp-'))
  const root = join(dir, 'root')
  const outside = join(dir, 'outside')
  const { mkdirSync } = await import('node:fs')
  mkdirSync(root)
  mkdirSync(outside)
  const calls = []
  const cfg = {
    host: '127.0.0.1', port: 0, token: 'test-token', roots: [root],
    allowWrite: true, allowBash: false,
    auditFile: join(dir, 'audit.log'),
    nativeTools: () => [], inFlight: () => false, projectedGeneration: () => null,
    recordNativeCall: (...args) => { calls.push(args); return 'ok' },
    ...overrides,
  }
  const handle = createMcpServer(cfg, () => {})
  if (!handle.server.listening) await once(handle.server, 'listening')
  const port = handle.server.address().port
  const request = async (body, { token = cfg.token, raw = false } = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
      body: raw ? body : JSON.stringify(body),
    })
    const text = await response.text()
    let value
    try { value = JSON.parse(text) } catch { value = text }
    return { status: response.status, value }
  }
  return { dir, root, outside, cfg, handle, port, request, calls }
}

test('畸形 JSON-RPC 请求不会崩溃服务', async t => {
  const f = await fixture()
  t.after(async () => { await f.handle.close(); rmSync(f.dir, { recursive: true, force: true }) })
  let result = await f.request(null)
  assert.equal(result.status, 200)
  assert.equal(result.value.error.code, -32600)
  result = await f.request({ id: 1, method: 42 })
  assert.equal(result.value.error.code, -32600)
  result = await f.request({ id: 2, method: 'tools/call', params: { name: null, arguments: {} } })
  assert.equal(result.value.error.code, -32602)
  result = await f.request({ id: 3, method: 'ping', params: {} })
  assert.equal(result.status, 200)
  assert.deepEqual(result.value.result, {})
})

test('空 token 与错误 token 都被拒绝', async t => {
  const f = await fixture({ token: '' })
  t.after(async () => { await f.handle.close(); rmSync(f.dir, { recursive: true, force: true }) })
  assert.equal((await f.request({ id: 1, method: 'ping' }, { token: '' })).status, 401)
  assert.equal((await f.request({ id: 1, method: 'ping' }, { token: 'wrong' })).status, 401)
})

test('符号链接不能越出 roots 读写', async t => {
  const f = await fixture()
  t.after(async () => { await f.handle.close(); rmSync(f.dir, { recursive: true, force: true }) })
  writeFileSync(join(f.outside, 'secret.txt'), 'OUTSIDE_CONTENT')
  symlinkSync(f.outside, join(f.root, 'link'))
  let result = await f.request({ id: 1, method: 'tools/call', params: { name: 'dsh_fs_read', arguments: { path: 'link/secret.txt' } } })
  assert.equal(result.value.result.isError, true)
  assert.equal(JSON.stringify(result.value).includes('OUTSIDE_CONTENT'), false)
  result = await f.request({ id: 2, method: 'tools/call', params: { name: 'dsh_fs_write', arguments: { path: 'link/new.txt', content: 'BAD' } } })
  assert.equal(result.value.result.isError, true)
  assert.equal(existsSync(join(f.outside, 'new.txt')), false)
})

test('正常文件读写、列表和检索保持可用', async t => {
  const f = await fixture()
  t.after(async () => { await f.handle.close(); rmSync(f.dir, { recursive: true, force: true }) })
  let result = await f.request({ id: 1, method: 'tools/call', params: {
    name: 'dsh_fs_write', arguments: { path: 'nested/a.txt', content: 'hello agy' },
  } })
  assert.equal(result.value.result.isError, false)
  result = await f.request({ id: 2, method: 'tools/call', params: { name: 'dsh_fs_read', arguments: { path: 'nested/a.txt' } } })
  assert.equal(result.value.result.isError, false)
  assert.match(result.value.result.content[0].text, /hello agy/)
  result = await f.request({ id: 3, method: 'tools/call', params: { name: 'dsh_fs_grep', arguments: { pattern: 'agy', path: 'nested' } } })
  assert.equal(result.value.result.isError, false)
  assert.match(result.value.result.content[0].text, /nested\/a\.txt/)
  result = await f.request({ id: 4, method: 'tools/call', params: { name: 'dsh_fs_list', arguments: { path: 'nested' } } })
  assert.equal(result.value.result.isError, false)
  assert.match(result.value.result.content[0].text, /a\.txt/)
})

test('投影工具严格绑定 generation', async t => {
  const f = await fixture({
    nativeTools: () => [{ type: 'function', function: { name: 'ping', description: 'ping', parameters: { type: 'object' } } }],
    projectedGeneration: () => 'deadbeef',
  })
  t.after(async () => { await f.handle.close(); rmSync(f.dir, { recursive: true, force: true }) })
  let result = await f.request({ id: 1, method: 'tools/list', params: {} })
  assert.deepEqual(result.value.result.tools.map(tool => tool.name), ['dsh__deadbeef__ping'])
  result = await f.request({ id: 2, method: 'tools/call', params: { name: 'dsh__deadbeef__ping', arguments: { value: 1 } } })
  assert.equal(result.value.result.isError, false)
  assert.deepEqual(f.calls[0], ['deadbeef', 'ping', { value: 1 }])
  result = await f.request({ id: 3, method: 'tools/call', params: { name: 'dsh__00000000__ping', arguments: {} } })
  assert.equal(result.value.result.isError, true)
  assert.equal(f.calls.length, 1)
  result = await f.request({ id: 4, method: 'tools/call', params: { name: 'dsh__ping', arguments: {} } })
  assert.equal(result.value.result.isError, true)
  assert.equal(f.calls.length, 1)
})

test('审计日志脱敏且权限为 0600', async t => {
  const f = await fixture({
    nativeTools: () => [{ type: 'function', function: { name: 'ping', parameters: { type: 'object' } } }],
    projectedGeneration: () => 'deadbeef',
  })
  t.after(async () => { await f.handle.close(); rmSync(f.dir, { recursive: true, force: true }) })
  await f.request({ id: 1, method: 'tools/call', params: {
    name: 'dsh__deadbeef__ping',
    arguments: { token: 'TOKEN_SECRET', content: 'CONTENT_SECRET', command: 'echo password=PASS_SECRET' },
  } })
  const audit = readFileSync(f.cfg.auditFile, 'utf8')
  assert.equal(audit.includes('TOKEN_SECRET'), false)
  assert.equal(audit.includes('CONTENT_SECRET'), false)
  assert.equal(audit.includes('PASS_SECRET'), false)
  assert.equal(statSync(f.cfg.auditFile).mode & 0o777, 0o600)
})

test('请求体超限返回 413 且连接仍可用', async t => {
  const f = await fixture({ maxBodyBytes: 1024 })
  t.after(async () => { await f.handle.close(); rmSync(f.dir, { recursive: true, force: true }) })
  const result = await f.request(JSON.stringify({ id: 1, method: 'ping', params: { pad: 'x'.repeat(2000) } }))
  assert.equal(result.status, 413)
  assert.equal((await f.request({ id: 2, method: 'ping', params: {} })).status, 200)
})

test('close 幂等且停止监听', async t => {
  const f = await fixture()
  t.after(() => rmSync(f.dir, { recursive: true, force: true }))
  await f.handle.close()
  await f.handle.close()
  assert.equal(f.handle.server.listening, false)
})
