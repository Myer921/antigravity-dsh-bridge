import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createQuotaReader } from '../lib/quota.js'

const PAYLOAD = {
  status: 'SUCCESS',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          description: 'Gemini 4 Hydrogen, Gemini 3.8 Flash',
          buckets: [
            { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.894701361656189, reset_time: '2026-12-05T08:50:22Z' },
            { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.6623387932777405, reset_time: '2026-11-28T13:50:22Z' },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            { id: '3p-weekly', window: 'weekly', remaining_fraction: 1, reset_time: '2026-12-05T12:01:15Z' },
            { id: '3p-5h', window: '5h', remaining_fraction: 1, reset_time: '2026-11-28T17:01:15Z' },
          ],
        },
      ],
    },
  },
}

const FAKE_AGY = `#!/usr/bin/env node
const fs = require('fs')
const mode = process.env.FAKE_QUOTA_MODE || 'ok'
fs.appendFileSync(process.env.FAKE_QUOTA_COUNT, mode + '\\n')
if (mode === 'slow') { setTimeout(() => process.stdout.write(JSON.stringify(${JSON.stringify(PAYLOAD)})), Number(process.env.FAKE_QUOTA_SLOW_MS || 500)); return }
if (mode === 'malformed') { process.stdout.write('{bad'); return }
if (mode === 'failed') { process.stdout.write(JSON.stringify({ status: 'FAILED' })); return }
if (mode === 'noauth') { process.stderr.write('not authenticated'); process.exit(1) }
process.stdout.write(JSON.stringify(${JSON.stringify(PAYLOAD)}))
`

async function fixture(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-quota-'))
  const binary = join(dir, 'fake-agy')
  const countFile = join(dir, 'count')
  writeFileSync(binary, FAKE_AGY)
  chmodSync(binary, 0o755)
  writeFileSync(countFile, '')
  process.env.FAKE_QUOTA_COUNT = countFile
  process.env.FAKE_QUOTA_MODE = overrides.mode || 'ok'
  process.env.FAKE_QUOTA_SLOW_MS = String(overrides.slowMs || 500)
  const cfg = {
    binary,
    proxyUrl: '',
    quotaCacheMs: 60000,
    quotaTimeoutMs: 1000,
    ...overrides.cfg,
  }
  const reader = createQuotaReader({ cfg, logger: { warn() {} }, logFile: join(dir, 'quota.log') })
  return {
    reader, dir, countFile,
    count: () => readFileSync(countFile, 'utf8').split('\n').filter(Boolean).length,
    async close() {
      reader.dispose()
      delete process.env.FAKE_QUOTA_COUNT
      delete process.env.FAKE_QUOTA_MODE
      delete process.env.FAKE_QUOTA_SLOW_MS
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test('官方 /usage JSON 归一化为 5h 与周额度', async t => {
  const f = await fixture()
  t.after(() => f.close())
  const value = await f.reader.read()
  assert.equal(value.source, 'agy-usage')
  assert.equal(value.stale, false)
  const gemini = value.groups.find(group => group.name === 'Gemini Models')
  assert.ok(gemini)
  const weekly = gemini.buckets.find(bucket => bucket.window === 'weekly')
  const fiveHour = gemini.buckets.find(bucket => bucket.window === '5h')
  assert.equal(weekly.remainingPercent, 89)
  assert.equal(fiveHour.remainingPercent, 66)
  assert.equal(weekly.resetAt, '2026-12-05T08:50:22.000Z')
  assert.equal(fiveHour.resetAt, '2026-11-28T13:50:22.000Z')
})

test('并发读取单飞且成功结果走缓存', async t => {
  const f = await fixture()
  t.after(() => f.close())
  const values = await Promise.all(Array.from({ length: 8 }, () => f.reader.read()))
  assert.equal(values.length, 8)
  assert.equal(values.every(value => value.source === 'agy-usage'), true)
  assert.equal(f.count(), 1)
  await f.reader.read()
  assert.equal(f.count(), 1)
})

test('刷新失败时返回旧缓存并标记 stale', async t => {
  const f = await fixture({ cfg: { quotaCacheMs: 1000 } })
  t.after(() => f.close())
  await f.reader.read()
  await new Promise(resolve => setTimeout(resolve, 1100))
  process.env.FAKE_QUOTA_MODE = 'failed'
  const value = await f.reader.read()
  assert.equal(value.stale, true)
  assert.equal(value.groups[0].name, 'Gemini Models')
  assert.equal(f.count(), 2)
})

test('超时会终止子进程并返回 TIMEOUT', async t => {
  const f = await fixture({ mode: 'slow', slowMs: 1500, cfg: { quotaTimeoutMs: 1000 } })
  t.after(() => f.close())
  const startedAt = Date.now()
  await assert.rejects(f.reader.read(), error => error.code === 'TIMEOUT')
  assert.ok(Date.now() - startedAt < 1500)
})

test('畸形 JSON 与非成功状态返回明确错误', async t => {
  const malformed = await fixture({ mode: 'malformed' })
  t.after(() => malformed.close())
  await assert.rejects(malformed.reader.read(), error => error.code === 'SCHEMA_INVALID')

  const failed = await fixture({ mode: 'failed' })
  t.after(() => failed.close())
  await assert.rejects(failed.reader.read(), error => error.code === 'UPSTREAM_FAILED')
})

test('dispose 会终止运行中的读取', async t => {
  const f = await fixture({ mode: 'slow', slowMs: 1500, cfg: { quotaTimeoutMs: 1000 } })
  t.after(() => f.close())
  const pending = f.reader.read()
  await new Promise(resolve => setTimeout(resolve, 20))
  f.reader.dispose()
  await assert.rejects(pending, error => error.code === 'DISPOSED')
})
