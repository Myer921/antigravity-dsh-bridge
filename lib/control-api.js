import { AgyError } from './runtime.js'
import { QuotaError } from './quota.js'

const BODY_LIMIT = 64 * 1024

function jsonResponse(status, value) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  })
}

function errorResponse(error) {
  const known = error instanceof AgyError || error instanceof QuotaError
  const status = known ? error.status : 500
  const code = known ? error.code : 'INTERNAL'
  const message = known ? error.message : 'agy 控制接口内部错误'
  return jsonResponse(status, { ok: false, error: { code, message } })
}

async function readJson(request) {
  const contentType = String(request.headers.get('content-type') || '').toLowerCase()
  if (!contentType.includes('application/json')) {
    throw new AgyError('BAD_ARGS', '请求体必须是 application/json', 415)
  }
  const reader = request.body?.getReader()
  if (!reader) throw new AgyError('BAD_ARGS', '请求体为空')
  const chunks = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > BODY_LIMIT) {
        await reader.cancel()
        throw new AgyError('PAYLOAD_TOO_LARGE', '请求体超过 64KB 限制', 413)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const raw = Buffer.concat(chunks).toString('utf8')
  try {
    const value = JSON.parse(raw || '{}')
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object')
    return value
  } catch {
    throw new AgyError('BAD_ARGS', '请求体不是合法 JSON 对象')
  }
}

export function registerControlApi(ctx, runtime) {
  if (typeof ctx.inject !== 'function') return
  ctx.inject(['connection'], scope => {
    const routes = [
      {
        path: '/api/agy/state',
        methods: ['GET'],
        requestBody: 'buffered',
        async fetch() {
          try {
            return jsonResponse(200, { ok: true, data: runtime.health() })
          } catch (error) {
            return errorResponse(error)
          }
        },
      },
      {
        path: '/api/agy/quota',
        methods: ['GET'],
        requestBody: 'buffered',
        async fetch() {
          try {
            return jsonResponse(200, { ok: true, data: await runtime.quota() })
          } catch (error) {
            return errorResponse(error)
          }
        },
      },
      {
        path: '/api/agy/roots',
        methods: ['POST'],
        requestBody: 'buffered',
        async fetch(request) {
          try {
            const body = await readJson(request)
            const roots = runtime.setRoots(body.roots)
            return jsonResponse(200, { ok: true, data: { roots } })
          } catch (error) {
            return errorResponse(error)
          }
        },
      },
      {
        path: '/api/agy/cancel',
        methods: ['POST'],
        requestBody: 'buffered',
        async fetch(request) {
          try {
            const body = await readJson(request)
            if (body.requestId !== undefined && (typeof body.requestId !== 'string' || body.requestId.length === 0)) {
              throw new AgyError('BAD_ARGS', 'requestId 必须是非空字符串')
            }
            const cancelled = body.requestId === undefined
              ? runtime.cancel()
              : (runtime.cancel(body.requestId) ? 1 : 0)
            return jsonResponse(200, { ok: true, data: { cancelled } })
          } catch (error) {
            return errorResponse(error)
          }
        },
      },
    ]

    scope.effect(() => {
      const disposers = routes.map(route => scope.connection.fetch.register(route))
      return async () => {
        for (const dispose of disposers) {
          try { await dispose() } catch {}
        }
      }
    }, 'dsh-agy: same-origin control API')
  })
}
