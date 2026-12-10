import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const read = path => readFileSync(join(root, path), 'utf8')
const pkg = JSON.parse(read('package.json'))
const client = read('client.js')
const css = read('src/client.css')
const messages = JSON.parse(read('src/client-messages.json'))

test('插件声明 Client 导出与运行依赖', () => {
  assert.equal(pkg.exports['./client'], './client.js')
  assert.equal(pkg.dsh.client.platform, 'web')
  for (const dependency of [
    '@deepseek-ai/dsh-api-remotes',
    '@deepseek-ai/dsh-api-session-controller',
    '@deepseek-ai/dsh-api-workspace-controller',
    '@deepseek-ai/dsh-client-locale',
    '@deepseek-ai/dsh-client-ui-layout',
    '@deepseek-ai/dsh-client-ui-model-selection',
    '@deepseek-ai/dsh-client-ui-sidebar',
    '@deepseek-ai/dsh-client-ui-workspace',
  ]) assert.equal(pkg.dsh.client.inject.includes(dependency), true, dependency)
  assert.equal(pkg.files.includes('client.js'), true)
  assert.equal(pkg.files.includes('locale/*.json'), true)
  assert.equal(pkg.files.includes('icon.svg'), true)
})

test('Client bundle 使用 DSH module loader 与原生槽位', () => {
  assert.match(client, /window\.__ModuleLoader__\.load\(/)
  assert.match(client, /id: 'antigravity-dsh-bridge'/)
  assert.match(client, /slots\.inject\('main'/)
  assert.match(client, /slots\.inject\('sidebar\.panellist'/)
  assert.match(client, /name: 'main', key: PANEL_ID/)
  assert.match(client, /name: 'sidebar\.panellist', id: PANEL_ID/)
  assert.match(client, /ctx\.locale\.register\('agy'/)
  assert.match(client, /'remote\.session'/)
  assert.match(client, /conversation\.input\.right/)
  assert.match(client, /id: 'agy-quota'/)
  assert.match(client, /provider !== 'agy'/)
  assert.match(client, /api\('\/quota'/)
  assert.match(client, /inject: props => \(\{\s*t,\s*directory:/)
})

test('前端覆盖超时、失败重试、roots 保存与导航竞争', () => {
  assert.match(client, /AbortController/)
  assert.match(client, /STATE_TIMEOUT_MS/)
  assert.match(client, /value\.failures\.find/)
  assert.match(client, /catalogVersion/)
  assert.match(client, /setRootsDraft\(data\.roots\.join/)
  assert.match(client, /disabled: savingRoots/)
  assert.match(client, /beginNavigation\(\)/)
  assert.match(client, /navigation\.aborted/)
  assert.match(client, /role: 'tabpanel'/)
  assert.match(client, /ArrowRight/)
  assert.match(client, /'agy-table-scroll'/)
  assert.match(client, /snapshot\.roots\?\.error/)
  assert.match(client, /\['status', 'models', 'workspace', 'diagnostics'\]\.map/)
})

test('浏览器只访问同源控制 API 且不接触桥密钥', () => {
  assert.match(client, /const API = '\/api\/agy'/)
  assert.equal(client.includes('127.0.0.1:8792'), false)
  assert.equal(client.includes('localhost:8792'), false)
  assert.equal(client.includes('mcp-token'), false)
  assert.equal(client.includes('Authorization'), false)
  assert.equal(client.includes('Bearer '), false)
  assert.equal(client.includes('iframe'), false)
  assert.equal(client.includes('dangerouslySetInnerHTML'), false)
  assert.equal(client.includes('document.body.append'), false)
  assert.equal(client.includes("@deepseek-ai/dsh-client-ui-primitives"), false)
})

test('样式只使用宿主主题 token', () => {
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(css), false)
  assert.equal(/\brgba?\(/i.test(css), false)
  assert.equal(/\bhsla?\(/i.test(css), false)
  assert.match(css, /var\(--dsw-alias-bg-base\)/)
  assert.match(css, /var\(--dsw-alias-label-primary\)/)
  assert.match(css, /var\(--dsw-radius-md\)/)
  assert.match(css, /html\[data-platform='darwin'\] \.agy-root/)
  assert.match(css, /var\(--dsh-frame-top-clearance, 0px\)/)
  assert.match(css, /\.agy-table-scroll/)
})

test('中英文案键齐全且构建产物一致', () => {
  const zh = Object.keys(messages.zh).sort()
  const en = Object.keys(messages.en).sort()
  assert.deepEqual(en, zh)
  execFileSync(process.execPath, [join(root, 'scripts/build-client.mjs'), '--check'], { stdio: 'pipe' })
  for (const locale of ['zh', 'en']) {
    const meta = JSON.parse(read('locale/' + locale + '.json')).meta
    assert.equal(typeof meta.title, 'string')
    assert.equal(typeof meta.description, 'string')
    assert.equal(meta.detail, 'docs/DETAIL.md')
  }
  assert.match(read('icon.svg'), /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/)
})

test('包名、Client module id 与 bundle patch 行名一致', () => {
  // 改包名时最容易漏的就是这两处：浏览器模块 id 和 bundle patch 的 name。
  assert.match(pkg.name, /^[a-z0-9][a-z0-9-]*$/)
  assert.ok(client.includes("id: '" + pkg.name + "'"), 'client.js 的 module id 与包名不一致')
  assert.ok(read('cordis.patch.yml').includes("name: '" + pkg.name + "'"), 'cordis.patch.yml 的行名与包名不一致')
  assert.equal(client.includes('@local/'), false)
})
