import { createHash } from 'node:crypto'

const MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const DATA_URI = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]*={0,2})$/i

export class ImageError extends Error {
  constructor(code, message, status = 400) {
    super(message)
    this.name = 'ImageError'
    this.code = code
    this.status = status
  }
}

function limit(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : fallback
}

function decodeData(data, mimeType) {
  if (typeof data !== 'string' || data.length === 0) {
    throw new ImageError('IMAGE_DATA_INVALID', '图片 data 必须是非空 base64')
  }
  if (!MIME_TYPES.has(mimeType)) {
    throw new ImageError('IMAGE_MIME_UNSUPPORTED', '图片 MIME 仅支持 PNG/JPEG/WebP/GIF')
  }
  const bytes = Buffer.from(data, 'base64')
  if (bytes.toString('base64') !== data) {
    throw new ImageError('IMAGE_BASE64_INVALID', '图片 base64 不是规范编码')
  }
  const valid = mimeType === 'image/png'
    ? bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    : mimeType === 'image/jpeg'
      ? bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
      : mimeType === 'image/webp'
        ? bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP'
        : bytes.subarray(0, 6).toString('ascii') === 'GIF87a' || bytes.subarray(0, 6).toString('ascii') === 'GIF89a'
  if (!valid) throw new ImageError('IMAGE_DATA_INVALID', '图片字节与 MIME 类型不匹配')
  return bytes
}

function parseBlock(block) {
  if (!block || typeof block !== 'object') return null
  if (block.type === 'image') {
    const mimeType = String(block.mimeType || '').toLowerCase()
    const bytes = decodeData(block.data, mimeType)
    return { type: 'image', data: block.data, mimeType }
  }
  if (block.type !== 'image_url') return null
  const url = typeof block.image_url === 'string' ? block.image_url : block.image_url?.url
  if (typeof url !== 'string' || !url) {
    throw new ImageError('IMAGE_URL_INVALID', 'image_url 缺少 url')
  }
  const match = DATA_URI.exec(url)
  if (!match) {
    throw new ImageError('IMAGE_URL_UNSUPPORTED', '仅支持图片 data URI，不在 Host 侧拉取远程 URL')
  }
  const mimeType = match[1].toLowerCase()
  const data = match[2]
  decodeData(data, mimeType)
  return { type: 'image', data, mimeType }
}

export function imageBlocksFromContent(content, cfg = {}) {
  if (!Array.isArray(content)) return []
  const maxCount = limit(cfg.imageMaxCount, 8)
  const maxEach = limit(cfg.imageMaxBytesEach, 8 * 1024 * 1024)
  const maxTotal = limit(cfg.imageMaxTotalBytes, 20 * 1024 * 1024)
  const blocks = []
  let total = 0
  for (const part of content) {
    const image = parseBlock(part)
    if (!image) continue
    const bytes = Buffer.byteLength(image.data, 'utf8')
    if (bytes > maxEach) {
      throw new ImageError('IMAGE_TOO_LARGE', '单张图片超过 ' + maxEach + ' 字节', 413)
    }
    total += bytes
    if (total > maxTotal) {
      throw new ImageError('IMAGE_TOO_LARGE', '图片总大小超过 ' + maxTotal + ' 字节', 413)
    }
    blocks.push(image)
    if (blocks.length > maxCount) {
      throw new ImageError('IMAGE_COUNT_LIMIT', '单条消息图片数量超过 ' + maxCount)
    }
  }
  return blocks
}

export function imageBlocksFromMessages(messages, cfg = {}) {
  if (!Array.isArray(messages)) return []
  const maxCount = limit(cfg.imageMaxCount, 8)
  const maxEach = limit(cfg.imageMaxBytesEach, 8 * 1024 * 1024)
  const maxTotal = limit(cfg.imageMaxTotalBytes, 20 * 1024 * 1024)
  const blocks = []
  let total = 0
  for (const message of messages) {
    if (!message || !['user', 'tool'].includes(message.role)) continue
    const current = imageBlocksFromContent(message.content, cfg)
    for (const image of current) {
      const bytes = Buffer.byteLength(image.data, 'utf8')
      total += bytes
      if (total > maxTotal) {
        throw new ImageError('IMAGE_TOO_LARGE', '请求图片总大小超过 ' + maxTotal + ' 字节', 413)
      }
      blocks.push(image)
      if (blocks.length > maxCount) {
        throw new ImageError('IMAGE_COUNT_LIMIT', '请求图片数量超过 ' + maxCount)
      }
    }
  }
  return blocks
}

export function imageFingerprint(block) {
  return block.mimeType + ':' + createHash('sha256').update(block.data, 'base64').digest('hex').slice(0, 20)
}

export function imageBytes(blocks) {
  return (blocks || []).reduce((total, block) => total + Buffer.byteLength(block.data, 'utf8'), 0)
}
