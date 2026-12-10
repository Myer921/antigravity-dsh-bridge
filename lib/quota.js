import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

export class QuotaError extends Error {
  constructor(code, message, status = 502) {
    super(message)
    this.name = 'QuotaError'
    this.code = code
    this.status = status
  }
}

function envFor(cfg) {
  const env = { ...process.env }
  if (cfg.proxyUrl) {
    env.HTTPS_PROXY = cfg.proxyUrl
    env.HTTP_PROXY = cfg.proxyUrl
    env.https_proxy = cfg.proxyUrl
    env.http_proxy = cfg.proxyUrl
  } else {
    for (const key of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy', 'ALL_PROXY', 'all_proxy']) delete env[key]
  }
  return env
}

function normalizeQuota(payload) {
  if (!payload || payload.status !== 'SUCCESS') {
    throw new QuotaError('UPSTREAM_FAILED', 'agy /usage 返回非成功状态')
  }
  const groups = payload?.command?.data?.groups
  if (!Array.isArray(groups)) throw new QuotaError('SCHEMA_INVALID', 'agy /usage 缺少 groups')
  const normalized = []
  for (const group of groups) {
    if (!group || typeof group.name !== 'string' || !Array.isArray(group.buckets)) continue
    const buckets = []
    for (const bucket of group.buckets) {
      if (!bucket || !['5h', 'weekly'].includes(bucket.window)) continue
      const fraction = Number(bucket.remaining_fraction)
      if (!Number.isFinite(fraction)) continue
      const clamped = Math.max(0, Math.min(1, fraction))
      const resetAt = typeof bucket.reset_time === 'string' && Number.isFinite(Date.parse(bucket.reset_time))
        ? new Date(bucket.reset_time).toISOString()
        : null
      buckets.push({
        id: typeof bucket.id === 'string' ? bucket.id : bucket.window,
        name: typeof bucket.name === 'string' ? bucket.name : bucket.window,
        window: bucket.window,
        remainingFraction: clamped,
        remainingPercent: Math.round(clamped * 100),
        resetAt,
      })
    }
    if (buckets.length) normalized.push({
      name: group.name,
      description: typeof group.description === 'string' ? group.description : '',
      buckets,
    })
  }
  if (!normalized.length) throw new QuotaError('SCHEMA_INVALID', 'agy /usage 没有可用的 5h/weekly 额度桶')
  return {
    source: 'agy-usage',
    fetchedAt: new Date().toISOString(),
    stale: false,
    groups: normalized,
  }
}

export function createQuotaReader({ cfg, logger, logFile }) {
  const cacheMs = Math.max(1000, Number(cfg.quotaCacheMs) || 60000)
  const timeoutMs = Math.max(1000, Number(cfg.quotaTimeoutMs) || 15000)
  let cache = null
  let cachedAt = 0
  let inflight = null
  let current = null
  let disposed = false

  function fetchQuota() {
    return new Promise((resolve, reject) => {
      if (logFile) {
        try { mkdirSync(dirname(logFile), { recursive: true }) } catch {}
      }
      const args = ['-p', '/usage', '--output-format', 'json']
      if (logFile) args.push('--log-file', logFile)
      let child
      try {
        child = spawn(cfg.binary, args, { env: envFor(cfg), stdio: ['ignore', 'pipe', 'pipe'] })
      } catch (error) {
        reject(new QuotaError('SPAWN_FAILED', 'agy /usage 启动失败'))
        return
      }
      current = child
      let stdout = ''
      let stderr = ''
      let settled = false
      const finish = (error, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (current === child) current = null
        if (error) reject(error)
        else resolve(value)
      }
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch {}
        finish(new QuotaError('TIMEOUT', 'agy /usage 超时（' + timeoutMs + 'ms）', 504))
      }, timeoutMs)
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', chunk => {
        stdout = (stdout + chunk).slice(-1024 * 1024)
      })
      child.stderr.on('data', chunk => {
        stderr = (stderr + chunk).slice(-4000)
      })
      child.on('error', () => finish(new QuotaError('SPAWN_FAILED', 'agy /usage 进程错误')))
      child.on('close', code => {
        if (settled) return
        if (disposed) {
          finish(new QuotaError('DISPOSED', '额度读取器已停止', 503))
          return
        }
        if (code !== 0) {
          const hint = stderr.includes('not authenticated') || stderr.includes('sign in')
            ? 'agy 未登录，请先在 CLI 完成认证'
            : 'agy /usage 退出码 ' + code
          finish(new QuotaError('UPSTREAM_FAILED', hint))
          return
        }
        try {
          finish(null, normalizeQuota(JSON.parse(stdout)))
        } catch (error) {
          finish(error instanceof QuotaError ? error : new QuotaError('SCHEMA_INVALID', 'agy /usage JSON 解析失败'))
        }
      })
    })
  }

  async function read() {
    if (disposed) throw new QuotaError('DISPOSED', '额度读取器已停止', 503)
    if (cache && Date.now() - cachedAt < cacheMs) return cache
    if (inflight) return inflight
    inflight = fetchQuota().then(value => {
      cache = value
      cachedAt = Date.now()
      return value
    }).catch(error => {
      if (cache) {
        try { logger.warn('dsh-agy: 额度刷新失败，使用旧缓存：%s', error.message) } catch {}
        return { ...cache, stale: true }
      }
      throw error
    }).finally(() => {
      inflight = null
    })
    return inflight
  }

  function dispose() {
    disposed = true
    if (current) {
      try { current.kill('SIGKILL') } catch {}
      current = null
    }
  }

  return { read, dispose }
}
