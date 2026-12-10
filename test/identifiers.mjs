#!/usr/bin/env node
// dsh-agy 作用域审计：找出「被调用、但在调用点看不见」的标识符。
//
// 为什么需要它：2026-11-23 我把 `mcpServerSpec` 写在 apply() 里，
// 却在 startServer() 的请求处理里调用。两个函数互不可见，
// 于是「带 tools 的请求」全部 0.06 秒就抛 ReferenceError —— 而 node --check 只看语法，
// 纯聊天的探针也照样 200，一切都显示正常。
//
// 同一个错法那天在容器管理器那边也崩过一次（formatUptime 调了没定义）。
// 所以这道审计不是「以防万一」，是补一个已经发生过两次的漏。
//
// 做法：
//   1. 把注释、字符串、模板字面量的文本内容抹成空格（保留插值 ${...} 里的代码），
//      这样后面数括号不会被内容干扰
//   2. 按 function / 箭头函数切出作用域树（用括号配平求范围）
//   3. 收集声明（const/let/var/function/class）、形参、import 名
//   4. 扫裸调用 `name(`（排除 obj.name( 与方法定义），判断该名字在调用点的
//      祖先链上是否可见；看不见就报
//
// 已知取舍：插值里的代码会被检查，但模板字面量本身不算作用域边界；
// 正则字面量里的括号不特殊处理（本项目的正则不含花括号）。

import { readFileSync, readdirSync } from 'node:fs'
import { join, basename } from 'node:path'
import { fileURLToPath } from 'node:url'

// IDENT_LIB 可指向另一份 lib 副本，用于验证「这道审计在坏代码上真的会红」
const LIB = process.env.IDENT_LIB || join(fileURLToPath(new URL('.', import.meta.url)), '..', 'lib')

const KEYWORDS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'typeof', 'await',
  'new', 'delete', 'void', 'in', 'of', 'do', 'else', 'yield', 'throw', 'case',
  'instanceof', 'super', 'this', 'constructor', 'async', 'import', 'static',
  'get', 'set', 'from', 'export', 'default',
])

const GLOBALS = new Set([
  'Object', 'Array', 'String', 'Number', 'Boolean', 'Symbol', 'BigInt', 'Promise',
  'Map', 'Set', 'WeakMap', 'WeakSet', 'JSON', 'Math', 'Date', 'RegExp', 'Error',
  'TypeError', 'RangeError', 'SyntaxError', 'Function', 'Proxy', 'Reflect',
  'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'encodeURIComponent',
  'decodeURIComponent', 'encodeURI', 'decodeURI', 'setTimeout', 'setInterval',
  'clearTimeout', 'clearInterval', 'setImmediate', 'clearImmediate', 'queueMicrotask',
  'fetch', 'Response', 'Request', 'URL', 'URLSearchParams', 'AbortController', 'AbortSignal', 'TextEncoder',
  'TextDecoder', 'Buffer', 'process', 'require', 'console', 'globalThis',
  'structuredClone', 'atob', 'btoa', 'String', 'parseInt', 'Intl', 'crypto',
])

// 1) 抹掉注释与字符串内容，保留长度与换行
function blankCommentsAndStrings(src) {
  const out = src.split('')
  let i = 0
  const n = src.length
  const blank = (from, to) => { for (let k = from; k < to && k < n; k++) if (out[k] !== '\n') out[k] = ' ' }
  while (i < n) {
    const c = src[i]
    const d = src[i + 1]
    if (c === '/' && d === '/') { const e = src.indexOf('\n', i); const end = e === -1 ? n : e; blank(i, end); i = end; continue }
    if (c === '/' && d === '*') { const e = src.indexOf('*/', i + 2); const end = e === -1 ? n : e + 2; blank(i, end); i = end; continue }
    if (c === "'" || c === '"') {
      let j = i + 1
      while (j < n) { if (src[j] === '\\') { j += 2; continue } if (src[j] === c) { j++; break } j++ }
      blank(i + 1, j - 1); i = j; continue
    }
    if (c === '`') {
      let j = i + 1
      while (j < n) {
        if (src[j] === '\\') { j += 2; continue }
        if (src[j] === '`') { j++; break }
        if (src[j] === '$' && src[j + 1] === '{') {
          // 保留插值里的代码：把 ${ 抹掉，按括号配平找结尾，然后继续当模板文本
          blank(j, j + 2)
          let depth = 1
          let k = j + 2
          while (k < n && depth > 0) {
            if (src[k] === '{') depth++
            else if (src[k] === '}') depth--
            k++
          }
          if (depth === 0) blank(k - 1, k)
          j = k
          continue
        }
        j++
      }
      blank(i + 1, j - 1); i = j; continue
    }
    i++
  }
  return out.join('')
}

// 2) 作用域树：根 = 整个文件；每个 function / 箭头函数体是一个子作用域
function buildScopes(code) {
  const scopes = [{ start: 0, end: code.length, parent: -1, kind: 'module' }]
  const innermost = (pos) => {
    let best = 0
    for (let s = 1; s < scopes.length; s++) {
      const sc = scopes[s]
      if (pos >= sc.start && pos < sc.end && (sc.end - sc.start) < (scopes[best].end - scopes[best].start)) best = s
    }
    return best
  }
  const matchBrace = (open) => {
    let depth = 0
    for (let k = open; k < code.length; k++) {
      if (code[k] === '{') depth++
      else if (code[k] === '}') { depth--; if (depth === 0) return k }
    }
    return code.length - 1
  }
  // 收集候选（按出现顺序处理，父作用域先于子作用域建立）
  const found = []
  const reFn = /\bfunction\b/g
  let m
  while ((m = reFn.exec(code))) {
    const after = code.slice(m.index + 8, m.index + 400)
    const paren = after.indexOf('(')
    if (paren === -1) continue
    let depth = 0
    let k = m.index + 8 + paren
    let close = -1
    for (; k < code.length; k++) {
      if (code[k] === '(') depth++
      else if (code[k] === ')') { depth--; if (depth === 0) { close = k; break } }
    }
    if (close === -1) continue
    let b = code.indexOf('{', close)
    if (b === -1) continue
    found.push({ start: b, end: matchBrace(b), paramsFrom: m.index + 8 + paren, paramsTo: close, kind: 'function' })
  }
  const reArrow = /=>/g
  while ((m = reArrow.exec(code))) {
    let k = m.index + 2
    while (k < code.length && /\s/.test(code[k])) k++
    if (code[k] === '{') {
      // 往回找形参起点
      let p = m.index - 1
      while (p >= 0 && /\s/.test(code[p])) p--
      let paramsFrom = -1
      let paramsTo = -1
      if (code[p] === ')') {
        let depth = 0
        for (let q = p; q >= 0; q--) {
          if (code[q] === ')') depth++
          else if (code[q] === '(') { depth--; if (depth === 0) { paramsFrom = q + 1; paramsTo = p; break } }
        }
      } else {
        let q = p
        while (q >= 0 && /[\w$]/.test(code[q])) q--
        paramsFrom = q + 1; paramsTo = p + 1
      }
      found.push({ start: k, end: matchBrace(k), paramsFrom, paramsTo, kind: 'arrow' })
    }
  }
  // 对象字面量 / 类里的方法简写：name(a, b) { … }，它们同样是函数作用域，
  // 形参也要收（漏了就会把 emit 这种形参误报成未定义）。
  const reMethod = /(?:^|[\s;{}])((?:async\s+|static\s+|get\s+|set\s+)*)(#?[A-Za-z_$][\w$]*)\s*\(/gm
  let mm
  while ((mm = reMethod.exec(code))) {
    const name = mm[2]
    if (KEYWORDS.has(name)) continue
    const before = code.slice(0, mm.index + mm[0].length - mm[1].length - name.length).trimEnd()
    if (/\bfunction$/.test(before)) continue
    const openParen = mm.index + mm[0].length - 1
    let depth = 0
    let close = -1
    for (let k = openParen; k < code.length; k++) {
      if (code[k] === '(') depth++
      else if (code[k] === ')') { depth--; if (depth === 0) { close = k; break } }
    }
    if (close === -1) continue
    let b = close + 1
    while (b < code.length && /\s/.test(code[b])) b++
    if (code[b] !== '{') continue
    found.push({ start: b, end: matchBrace(b), paramsFrom: openParen + 1, paramsTo: close, kind: 'method' })
  }

  found.sort((a, b) => a.start - b.start)
  for (const f of found) {
    const parent = innermost(f.start)
    scopes.push({ start: f.start, end: f.end, parent, kind: f.kind, paramsFrom: f.paramsFrom, paramsTo: f.paramsTo })
  }
  return scopes
}

function declarations(code, scopes) {
  const byScope = scopes.map(() => new Set())
  const all = []
  const re = /\b(const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/g
  let m
  while ((m = re.exec(code))) {
    const name = m[2]
    const pos = m.index
    let owner = 0
    for (let s = 1; s < scopes.length; s++) {
      const sc = scopes[s]
      if (pos >= sc.start && pos < sc.end) {
        if (owner === 0 || (sc.end - sc.start) < (scopes[owner].end - scopes[owner].start)) owner = s
      }
    }
    byScope[owner].add(name)
    all.push({ name, scope: owner })
  }
  // 解构声明：const { a, b } = ... / const [a, b] = ...
  const reDestr = /\b(?:const|let|var)\s*[{[]([\s\S]*?)[}\]]\s*=/g
  let md
  while ((md = reDestr.exec(code))) {
    const body = md[1]
    const reN = /([A-Za-z_$][\w$]*)/g
    let mn
    while ((mn = reN.exec(body))) {
      const nm = mn[1]
      if (KEYWORDS.has(nm)) continue
      // 跳过默认值右侧的引用（形如 a = foo.bar）与重命名右侧（a: b 只收 a）
      const after = body.slice(mn.index + nm.length)
      const before = body.slice(0, mn.index)
      const lastSep = Math.max(before.lastIndexOf(','), before.lastIndexOf('{'), before.lastIndexOf('['))
      const prev = before.slice(lastSep + 1).trim()
      if (prev.endsWith(':')) continue // a: b 里的 b 是目标名，收法不同，忽略
      if (/^\s*=/.test(after)) continue // 默认值右边的表达式不在这里收
      let owner = 0
      for (let s = 1; s < scopes.length; s++) {
        const sc = scopes[s]
        if (md.index >= sc.start && md.index < sc.end) {
          if (owner === 0 || (sc.end - sc.start) < (scopes[owner].end - scopes[owner].start)) owner = s
        }
      }
      byScope[owner].add(nm)
      all.push({ name: nm, scope: owner })
    }
  }

  // 形参
  for (let s = 1; s < scopes.length; s++) {
    const sc = scopes[s]
    if (sc.paramsFrom == null || sc.paramsTo == null || sc.paramsTo <= sc.paramsFrom) continue
    const text = code.slice(sc.paramsFrom, sc.paramsTo)
    const reP = /([A-Za-z_$][\w$]*)\s*(?=[,}=]|$)/g
    let mp
    while ((mp = reP.exec(text))) {
      const nm = mp[1]
      if (KEYWORDS.has(nm)) continue
      // 形参里的默认值会带出别的名字，这里只收形参本身（左侧的）
      const before = text.slice(0, mp.index)
      const eq = before.lastIndexOf('=')
      if (eq !== -1 && before.indexOf(',', eq) === -1 && /[\w$]/.test(before.slice(eq + 1).trim()[0] || '')) continue
      byScope[s].add(nm)
    }
  }
  return { byScope, all }
}

function imports(code) {
  const names = new Set()
  const re = /\bimport\s+([\s\S]*?)\s+from\s*['"]/g
  let m
  while ((m = re.exec(code))) {
    const spec = m[1]
    const reN = /([A-Za-z_$][\w$]*)/g
    let mn
    while ((mn = reN.exec(spec))) {
      const nm = mn[1]
      if (nm === 'as' || nm === 'default') continue
      names.add(nm)
    }
  }
  return names
}

function audit(file) {
  const raw = readFileSync(file, 'utf8')
  const code = blankCommentsAndStrings(raw)
  const scopes = buildScopes(code)
  const { byScope } = declarations(code, scopes)
  const imported = imports(code)
  const visibleInChain = (scopeId, name) => {
    let s = scopeId
    while (s >= 0) {
      if (byScope[s].has(name)) return true
      s = scopes[s].parent
    }
    return false
  }
  const flags = []
  // 排除 obj.name( 与 #name(（私有方法），以及方法简写定义本身 name(...) {
  const reCall = /(?<![.\w$#])([A-Za-z_$][\w$]*)\s*\(/g
  let m
  while ((m = reCall.exec(code))) {
    const name = m[1]
    if (KEYWORDS.has(name)) continue
    // 方法简写定义：name(...) 后面紧跟 {，且行首（或前面只有 async/static/get/set）
    const lineStart = code.lastIndexOf('\n', m.index) + 1
    const prefix = code.slice(lineStart, m.index).trim()
    if (/^(async|static|get|set)?$/.test(prefix)) {
      // 找到与这个 '(' 配对的 ')'，看后面是不是 {
      let depth = 0
      let k = m.index + name.length
      let close = -1
      for (; k < code.length; k++) {
        if (code[k] === '(') depth++
        else if (code[k] === ')') { depth--; if (depth === 0) { close = k; break } }
      }
      if (close !== -1) {
        let j = close + 1
        while (j < code.length && /\s/.test(code[j])) j++
        if (code[j] === '{') continue // 这是方法定义，不是调用
      }
    }
    if (GLOBALS.has(name)) continue
    if (imported.has(name)) continue
    let owner = 0
    const pos = m.index
    for (let s = 1; s < scopes.length; s++) {
      const sc = scopes[s]
      if (pos >= sc.start && pos < sc.end) {
        if (owner === 0 || (sc.end - sc.start) < (scopes[owner].end - scopes[owner].start)) owner = s
      }
    }
    if (visibleInChain(owner, name)) continue
    flags.push({ file: basename(file), name, line: raw.slice(0, pos).split('\n').length })
  }
  return flags
}

const files = readdirSync(LIB).filter((f) => f.endsWith('.js')).map((f) => join(LIB, f))
let bad = 0
for (const f of files) {
  const flags = audit(f)
  if (flags.length === 0) { console.log('  ok   ' + basename(f)); continue }
  bad += flags.length
  for (const x of flags) console.log('  FAIL ' + x.file + ':' + x.line + ' → ' + x.name + ' 在调用点看不见（ReferenceError）')
}

if (process.argv.includes('--self-test')) {
  // 自检：把 mcpServerSpec 的声明挪进 apply 之外（模拟「调了但看不见」），审计必须抓到。
  // 这里不碰真实文件，直接对一段最小复现做审计。
  const probe = [
    'const A = () => {',
    '  const inner = () => 1',
    '  return inner()',
    '}',
    'const B = () => {',
    '  return inner()',
    '}',
    'export const run = () => A() + B()',
  ].join('\n')
  const { writeFileSync, mkdtempSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const dir = mkdtempSync(join(tmpdir(), 'ident-'))
  writeFileSync(join(dir, 'probe.js'), probe)
  const scopes2 = buildScopes(blankCommentsAndStrings(readFileSync(join(dir, 'probe.js'), 'utf8')))
  const code2 = blankCommentsAndStrings(probe)
  const d2 = declarations(code2, scopes2)
  const imp2 = imports(code2)
  let found = null
  const re2 = /(?<![.\w$])([A-Za-z_$][\w$]*)\s*\(/g
  let m2
  while ((m2 = re2.exec(code2))) {
    const nm = m2[1]
    if (GLOBALS.has(nm) || imp2.has(nm)) continue
    let owner = 0
    for (let s = 1; s < scopes2.length; s++) {
      const sc = scopes2[s]
      if (m2.index >= sc.start && m2.index < sc.end) {
        if (owner === 0 || (sc.end - sc.start) < (scopes2[owner].end - scopes2[owner].start)) owner = s
      }
    }
    let s2 = owner
    let ok = false
    while (s2 >= 0) { if (d2.byScope[s2].has(nm)) { ok = true; break } s2 = scopes2[s2].parent }
    if (!ok && nm === 'inner') found = true
  }
  if (!found) { console.log('  FAIL 自检：审计认不出跨作用域调用，这道防线本身是坏的'); bad += 1 }
  else console.log('  ok   自检：能认出跨作用域的「调了看不见」')
}

if (bad > 0) { console.log('\n共 ' + bad + ' 处；这些名字在真机上会抛 ReferenceError'); process.exit(1) }
console.log('\n全部通过：lib/ 下没有「调了但看不见」的标识符')
