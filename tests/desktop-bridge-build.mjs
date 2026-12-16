#!/usr/bin/env node
// Tests for tools/desktop-bridge-src/build.mjs, which joins the plugin's
// sources into the one plugin.js Desktop loads: the committed plugin.js is
// current, and the join refuses what Desktop couldn't load.
//
//   node tests/desktop-bridge-build.mjs

import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { bundle } from '../tools/desktop-bridge-src/build.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = join(HERE, '..', 'tools', 'desktop-bridge-src')

let passed = 0
let failed = 0

const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want)
  if (ok) {
    passed += 1
    console.log(`  ✓ ${name}`)
    return
  }
  failed += 1
  console.log(`  ✗ ${name}\n      得到 ${JSON.stringify(got)}\n      期望 ${JSON.stringify(want)}`)
}

const refusal = (sources) => {
  try {
    bundle(sources)
    return null
  } catch (error) {
    return error.message
  }
}

console.log('1. 提交的 plugin.js 和源码一致')
{
  const result = spawnSync(process.execPath, [join(SRC, 'build.mjs'), '--check'], { encoding: 'utf8' })
  check('build.mjs --check 通过', [result.status, result.stderr], [0, ''])
}

console.log('2. 拼接')
{
  const built = bundle([
    { name: 'a.js', text: "// A.\n\nexport const A = 1\nconst hidden = 2\n" },
    { name: 'b.js', text: "import { A } from './a.js'\nimport {\n  A as B,\n} from '../x/a.js'\n\nexport function f() {\n  return A + 1\n}\nexport let later = null\n" },
  ])
  check('去掉相对 import，包括多行的', /^import/m.test(built), false)
  check('去掉 export 关键字，末尾统一导出', built.trim().endsWith('export {\n  A,\n  f,\n  later,\n}'), true)
  check('没导出的名字不出现在导出列表里', /^\s+hidden,$/m.test(built), false)
  const dir = mkdtempSync(join(tmpdir(), 'bridge-build-'))
  writeFileSync(join(dir, 'plugin.mjs'), built)
  const module = await import(pathToFileURL(join(dir, 'plugin.mjs')).href)
  check('拼出来的是能加载的 ES module', [module.A, module.f()], [1, 2])
  rmSync(dir, { recursive: true, force: true })
}

console.log('3. 拼不安全时失败')
{
  check('顶层名字重复：失败并点出两个文件', refusal([{ name: 'a.js', text: 'export const x = 1\n' }, { name: 'b.js', text: 'const x = 2\n' }]), 'x is declared in both a.js and b.js')
  check('export default：失败', Boolean(refusal([{ name: 'a.js', text: 'export default 1\n' }])), true)
  check('export 列表：失败', Boolean(refusal([{ name: 'a.js', text: 'const a = 1\nexport { a }\n' }])), true)
  check('非相对 import（Desktop 解析不了）：失败', Boolean(refusal([{ name: 'a.js', text: "import React from 'react'\n" }])), true)
  // All files share one scope, so a missing import would bind silently.
  const a = { name: 'a.js', text: "const failure = (code) => new Error(code)\nexport const t = (key) => key\n" }
  check('用了别的文件的顶层名字却没 import：失败', refusal([a, { name: 'b.js', text: "export const run = () => failure('x')\n" }]), 'b.js uses failure from a.js without importing it; import it, or rename a local that shadows it')
  check('局部变量和别的文件的顶层名字同名：失败', Boolean(refusal([a, { name: 'b.js', text: 'export const run = (t) => t + 1\n' }])), true)
  check('import 了对方没导出的名字：失败', refusal([a, { name: 'b.js', text: "import { failure } from './a.js'\nexport const run = () => failure('x')\n" }]), "b.js imports failure from a.js, which doesn't export it")
  check('对象的键、属性、字符串和注释里的同名词不算', refusal([a, { name: 'b.js', text: "// t failure\nexport const run = (x) => ({ t: x.t, s: 't failure', u: `${x.failure}` })\n" }]), null)
}

console.log('4. --check 发现过期的 plugin.js')
{
  const dir = mkdtempSync(join(tmpdir(), 'bridge-stale-'))
  cpSync(SRC, join(dir, 'desktop-bridge-src'), { recursive: true })
  mkdirSync(join(dir, 'desktop-bridge'))
  writeFileSync(join(dir, 'desktop-bridge', 'plugin.js'), '// stale\n')
  const result = spawnSync(process.execPath, [join(dir, 'desktop-bridge-src', 'build.mjs'), '--check'], { encoding: 'utf8' })
  check('过期：退出 1 并说怎么重新生成', [result.status, result.stderr.includes('build.mjs')], [1, true])
  rmSync(dir, { recursive: true, force: true })
}

console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}：${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
