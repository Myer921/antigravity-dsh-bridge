import test from 'node:test'
import assert from 'node:assert/strict'
import { imageBlocksFromContent, imageBlocksFromMessages, imageFingerprint, imageBytes } from '../lib/images.js'

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nWQAAAAASUVORK5CYII='
const GIF = 'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString('base64')
const WEBP = Buffer.from('RIFF0000WEBPVP8 ', 'ascii').toString('base64')

function imageUrl(data = PNG, mime = 'image/png') {
  return { type: 'image_url', image_url: { url: `data:${mime};base64,${data}` } }
}

test('OpenAI data URI 与 ACP 图片块都能解析', () => {
  const blocks = imageBlocksFromContent([
    { type: 'text', text: 'look' },
    imageUrl(),
    { type: 'image', data: GIF, mimeType: 'image/gif' },
  ])
  assert.deepEqual(blocks, [
    { type: 'image', data: PNG, mimeType: 'image/png' },
    { type: 'image', data: GIF, mimeType: 'image/gif' },
  ])
  assert.equal(imageBytes(blocks), Buffer.byteLength(PNG + GIF, 'utf8'))
})

test('四种 MIME 与多图顺序保持', () => {
  const blocks = imageBlocksFromContent([
    imageUrl(PNG, 'image/png'), imageUrl(JPEG, 'image/jpeg'),
    imageUrl(WEBP, 'image/webp'), imageUrl(GIF, 'image/gif'),
  ])
  assert.deepEqual(blocks.map(block => block.mimeType), ['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
})

test('远程 URL、非法 MIME、非规范 base64 与空数据被拒绝', () => {
  assert.throws(() => imageBlocksFromContent([imageUrl(PNG, 'image/svg+xml')]), error => error.code === 'IMAGE_URL_UNSUPPORTED')
  assert.throws(() => imageBlocksFromContent([{ type: 'image', data: PNG, mimeType: 'image/svg+xml' }]), error => error.code === 'IMAGE_MIME_UNSUPPORTED')
  assert.throws(() => imageBlocksFromContent([imageUrl('not base64!')]), error => error.code === 'IMAGE_URL_UNSUPPORTED')
  assert.throws(() => imageBlocksFromContent([{ type: 'image', data: '', mimeType: 'image/png' }]), error => error.code === 'IMAGE_DATA_INVALID')
  assert.throws(() => imageBlocksFromContent([{ type: 'image', data: PNG, mimeType: 'image/jpeg' }]), error => error.code === 'IMAGE_DATA_INVALID')
})

test('消息维度合并限额并忽略 system/assistant 图片', () => {
  const messages = [
    { role: 'system', content: [imageUrl()] },
    { role: 'assistant', content: [imageUrl()] },
    { role: 'user', content: [imageUrl()] },
    { role: 'tool', content: [imageUrl(GIF, 'image/gif')] },
  ]
  const blocks = imageBlocksFromMessages(messages)
  assert.equal(blocks.length, 2)
  assert.throws(() => imageBlocksFromMessages(messages, { imageMaxCount: 1 }), error => error.code === 'IMAGE_COUNT_LIMIT')
})

test('单图与总字节上限返回 413', () => {
  const large = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200)]).toString('base64')
  assert.throws(() => imageBlocksFromContent([imageUrl(large)], { imageMaxBytesEach: 100 }), error => error.code === 'IMAGE_TOO_LARGE' && error.status === 413)
  assert.throws(() => imageBlocksFromMessages([
    { role: 'user', content: [imageUrl(large)] },
    { role: 'user', content: [imageUrl(large)] },
  ], { imageMaxTotalBytes: 200 }), error => error.code === 'IMAGE_TOO_LARGE' && error.status === 413)
})

test('图片指纹稳定且区分不同图片', () => {
  const one = { type: 'image', data: PNG, mimeType: 'image/png' }
  const two = { type: 'image', data: GIF, mimeType: 'image/gif' }
  assert.equal(imageFingerprint(one), imageFingerprint(one))
  assert.notEqual(imageFingerprint(one), imageFingerprint(two))
})
