import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const fixture = join(root, 'test', 'fixtures', 'profile-patch.yml')
// 默认读仓库内夹具；装了真实 profile 时可以 DSH_PROFILE_PATCH=... 对照本地配置。
const profilePath = process.env.DSH_PROFILE_PATCH || fixture

// profile 里 input 既可写成内联数组，也可写成多行列表，两种都要认。
function declaredInputs(modelBlock) {
  const inline = /input:\s*\[([^\]]*)\]/.exec(modelBlock)
  if (inline) return inline[1].split(',').map((item) => item.trim()).filter(Boolean)
  const multiline = /input:\s*\n((?:[ \t]*-[ \t]*\w+[ \t]*\n?)+)/.exec(modelBlock)
  if (!multiline) return []
  return multiline[1]
    .split('\n')
    .map((line) => line.replace(/^[ \t]*-[ \t]*/, '').trim())
    .filter(Boolean)
}

test('agy 模型目录全部声明 text + image', { skip: !existsSync(profilePath) }, () => {
  const source = readFileSync(profilePath, 'utf8')
  const start = source.indexOf('      agy:\n')
  const end = source.indexOf('\n- id: agent-default-model', start)
  assert.ok(start >= 0 && end > start, 'profile 中未找到 agy provider')
  const block = source.slice(start, end)
  const models = block.split(/\n\s+- id: /).slice(1)
  assert.equal(models.length, 6)
  for (const model of models) {
    const id = model.split('\n')[0].trim()
    const inputs = declaredInputs(model)
    assert.ok(inputs.includes('text'), '模型缺少 text 输入: ' + id)
    assert.ok(inputs.includes('image'), '模型缺少 image 输入: ' + id)
  }
})

test('夹具同时覆盖内联与多行两种 input 写法', () => {
  const source = readFileSync(fixture, 'utf8')
  assert.match(source, /input:\s*\[text,\s*image\]/)
  assert.match(source, /input:\n[ \t]+-[ \t]*text\n[ \t]+-[ \t]*image/)
})
