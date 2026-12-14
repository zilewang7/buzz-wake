#!/usr/bin/env node
// Regression tests for running next to Buzz Desktop 1.0.
//
//   node tests/buzz-app.mjs
//
// 1.0 (github.com/block/buzz-app) replaced 0.5.x inside the same
// /Applications/Buzz.app. Its GUI binary Contents/MacOS/Buzz is what
// Contents/MacOS/buzz — the CLI path every 0.5.x install recorded — resolves to
// on case-insensitive APFS, so running "the CLI" brought the Buzz window to the
// front every 30s and read back nothing. It also ships no buzz-acp, and never
// runs the 0.5.x agent registry that doctor kept reading. Everything here runs
// against a fake bundle (BUZZWAKE_BUZZ_APP) and a throwaway HOME, never the real app.

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { sidecarExecTarget } from '../lib/cmd/service.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const CLI = join(ROOT, 'lib', 'cli.mjs')
const ME = 'b2'.repeat(32)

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

const plist = (bundleId, version) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleShortVersionString</key><string>${version}</string></dict></plist>
`

const touch = (file) => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, '#!/bin/sh\nexit 0\n')
}

// A fake Buzz.app of one generation, with a throwaway HOME and BUZZWAKE_HOME.
const machine = (generation) => {
  const root = mkdtempSync(join(tmpdir(), 'buzzwake-app-'))
  const home = join(root, 'home')
  const wake = join(root, 'wake')
  const app = join(root, 'Buzz.app')
  mkdirSync(home)
  mkdirSync(wake)
  mkdirSync(join(app, 'Contents'), { recursive: true })
  if (generation === 'v1') {
    writeFileSync(join(app, 'Contents', 'Info.plist'), plist('xyz.block.buzz.desktop', '1.0.2'))
    touch(join(app, 'Contents', 'MacOS', 'Buzz'))
    touch(join(app, 'Contents', 'Resources', 'bin', 'buzz'))
  } else {
    writeFileSync(join(app, 'Contents', 'Info.plist'), plist('xyz.block.buzz.app', '0.5.30'))
    for (const name of ['buzz-desktop', 'buzz', 'buzz-acp']) touch(join(app, 'Contents', 'MacOS', name))
  }
  return {
    root,
    home,
    wake,
    app,
    env: { ...process.env, HOME: home, BUZZWAKE_HOME: wake, BUZZWAKE_BUZZ_APP: app },
  }
}

// Module constants are fixed at import, so each machine gets a fresh process.
const probe = (box, body) => {
  const lib = (name) => JSON.stringify(pathToFileURL(join(ROOT, 'lib', name)).href)
  const code = `
const info = await import(${lib('install-info.mjs')})
const app = await import(${lib('buzz-app.mjs')})
console.log(JSON.stringify(await (async () => { ${body} })()))
`
  return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', code], { env: box.env, encoding: 'utf8' }))
}

const doctorLine = (box, install, name) => {
  writeFileSync(join(box.wake, 'install.json'), JSON.stringify({ root: ROOT, pubkey_hint: ME, ...install }))
  let out = ''
  try {
    out = execFileSync(process.execPath, [CLI, 'doctor'], { env: box.env, encoding: 'utf8' })
  } catch (error) {
    out = error.stdout || '' // doctor exits 1 when anything fails; the line is still there
  }
  const lines = out.replace(/\x1b\[[0-9;]*m/g, '').split('\n')
  // "<icon> <name> <detail>": match the name column, not any mention in a detail.
  const at = lines.findIndex((line) => line.slice(2).startsWith(name))
  return at === -1 ? '' : [lines[at], lines[at + 1] || ''].join('\n')
}

const legacyRegistry = (box) => {
  const dir = join(box.home, 'Library', 'Application Support', 'xyz.block.buzz.app', 'agents')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'managed-agents.json'), JSON.stringify([{ pubkey: ME, name: 'frontend' }]))
}

// 1.0's agent store: identities.json and memberships.json, each written as given
// (a string verbatim) or removed when undefined.
const v1Store = (box, identities, memberships) => {
  const dir = join(box.home, 'Library', 'Application Support', 'xyz.block.buzz.desktop', 'agents')
  mkdirSync(dir, { recursive: true })
  for (const [name, data] of [['identities.json', identities], ['memberships.json', memberships]]) {
    const file = join(dir, name)
    if (data === undefined) rmSync(file, { force: true })
    else writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data))
  }
}

const RELAY = 'wss://relay.example'
const CLAUDE = 'buzz.claude-code/claude-code'
const ROW = { pubkey: ME, relay: RELAY, type: CLAUDE, name: 'frontend' }

const boxes = []
const v1 = machine('v1')
const legacy = machine('legacy')
boxes.push(v1, legacy)

try {
  const gui = join(v1.app, 'Contents', 'MacOS', 'Buzz')
  const oldCli = join(v1.app, 'Contents', 'MacOS', 'buzz')
  const newCli = join(v1.app, 'Contents', 'Resources', 'bin', 'buzz')
  const vendored = join(v1.home, '.buzz-wake', 'vendor', 'buzz-desktop-0.5.30', 'buzz-acp')

  console.log('1. 1.0：旧 CLI 路径（MacOS/buzz）是 GUI，不许当 CLI 用')
  {
    const got = probe(
      v1,
      `return {
        generation: app.buzzApp().generation,
        guiIsApp: app.isAppExecutable(${JSON.stringify(gui)}),
        oldExact: info.existsExact(${JSON.stringify(oldCli)}),
        found: info.findBinary('buzz'),
        healed: info.resolveBuzzCli(${JSON.stringify(oldCli)}),
        missing: info.resolveBuzzCli(undefined),
      }`,
    )
    check('认出 1.0', got.generation, 'v1')
    check('GUI 认得出', got.guiIsApp, true)
    check('MacOS/buzz 不算存在（只认大小写一致的目录项）', got.oldExact, false)
    check('找 buzz 找到 Resources/bin', got.found, newCli)
    check('install.json 记着旧路径时自动改用 Resources/bin', got.healed, newCli)
    check('install.json 没记时也能找到', got.missing, newCli)
  }

  console.log('2. 1.0：没带 buzz-acp，退到 vendor 目录里那份')
  {
    // One a developer put in a PATH dir outranks the vendored copy by design.
    if (['/opt/homebrew/bin/buzz-acp', '/usr/local/bin/buzz-acp'].some((p) => existsSync(p))) {
      console.log('    （本机 PATH 目录里另有 buzz-acp，跳过）')
      touch(vendored)
    } else {
      check('没有 vendor 时找不到', probe(v1, `return info.findBinary('buzz-acp')`), null)
      touch(vendored)
      check('有 vendor 时找到它', probe(v1, `return info.findBinary('buzz-acp')`), vendored)
    }
  }

  console.log('3. 0.5.x：一切照旧')
  {
    const cli = join(legacy.app, 'Contents', 'MacOS', 'buzz')
    const got = probe(
      legacy,
      `return { generation: app.buzzApp().generation, found: info.findBinary('buzz'), kept: info.resolveBuzzCli(${JSON.stringify(cli)}), acp: info.findBinary('buzz-acp') }`,
    )
    check('认出 0.5.x', got.generation, 'legacy')
    check('buzz 在 MacOS', got.found, cli)
    check('记着的 MacOS/buzz 原样沿用', got.kept, cli)
    check('buzz-acp 在 MacOS', got.acp, join(legacy.app, 'Contents', 'MacOS', 'buzz-acp'))
  }

  console.log('4. 1.0 托管名册：按 1.0.2 的读法，只有会运行的那一行才算')
  {
    const hosting = () =>
      probe(v1, `const got = app.v1Hosting(${JSON.stringify(ME)}); return { type: got.row?.type ?? null, readable: got.readable }`)
    const hosted = { type: CLAUDE, readable: true }
    const absent = { type: null, readable: true }
    const unreadable = { type: null, readable: false }
    v1Store(v1, undefined, undefined)
    check('没有名册', hosting(), absent)
    // 1.0.2 writes the plain array by default; an envelope only after an upgrade.
    v1Store(v1, [ROW])
    check('默认格式（纯数组）：托管中', hosting(), hosted)
    v1Store(v1, [{ ...ROW, deleting: true }])
    check('正在 Delete 的不算', hosting(), absent)
    v1Store(v1, [], [{ ...ROW, relay: 'wss://other.example', home: RELAY }])
    check('join 加进别的社区的（memberships.json）也算', hosting(), hosted)
    v1Store(v1, [], [{ ...ROW, joining: true }])
    check('join 还没存好密钥的不算', hosting(), absent)
    v1Store(v1, [{ ...ROW, deleted: true }], [ROW])
    check('两个文件都有同一行时以纯数组为准', hosting(), absent)
    v1Store(v1, { version: 4, agents: [ROW], protectionClock: 0 })
    check('v4 信封：托管中', hosting(), hosted)
    v1Store(v1, { version: 4, agents: [], protectionClock: 0 }, [ROW])
    check('v4 信封旁残留的 memberships.json 不算', hosting(), absent)
    v1Store(v1, '{"agents": [', undefined)
    check('不是 JSON：不能当成没托管', hosting(), unreadable)
    v1Store(v1, { version: 9, agents: [ROW] })
    check('不认识的版本：不能当成没托管', hosting(), unreadable)
    v1Store(v1, [], '{}')
    check('memberships.json 不是数组：不能当成没托管', hosting(), unreadable)
    v1Store(v1, undefined, undefined)
  }

  console.log('5. doctor 在 1.0 下')
  {
    const base = { buzz: newCli, buzz_acp: vendored, mode: 'standalone' }
    const binaries = doctorLine(v1, { ...base, buzz: oldCli }, '二进制')
    check('buzz 指向 GUI：失败', binaries.startsWith('✗'), true)
    check('说出是 Buzz 主程序', binaries.includes('Buzz 主程序'), true)
    check('给出正确路径', binaries.includes(newCli), true)
    check('路径正确时通过', doctorLine(v1, base, '二进制').startsWith('✓'), true)

    const both = doctorLine(v1, { ...base, mode: 'both' }, '工作模式')
    check('both：警告', both.startsWith('!'), true)
    check('both：说出等同 standalone', both.includes('实际等同 standalone'), true)
    check('desktop：失败', doctorLine(v1, { ...base, mode: 'desktop' }, '工作模式').startsWith('✗'), true)

    check('没托管：通过', doctorLine(v1, base, 'Desktop 抢答').startsWith('✓'), true)
    legacyRegistry(v1)
    check('旧名册还在：提醒别导入', doctorLine(v1, base, 'Desktop 抢答').includes('1.0 会提示导入'), true)
    v1Store(v1, [ROW])
    const hostedLine = doctorLine(v1, base, 'Desktop 抢答')
    check('1.0 托管了这个身份：失败', hostedLine.startsWith('✗'), true)
    check('说出托管类型', hostedLine.includes(CLAUDE), true)
    v1Store(v1, 'not json')
    check('名册读不懂：警告而不是通过', doctorLine(v1, base, 'Desktop 抢答').startsWith('!'), true)
    v1Store(v1, undefined, undefined)

    const intake = doctorLine(v1, { ...base, mode: 'desktop' }, '订阅范围')
    check('desktop 的订阅范围：说没有接收端', intake.includes('没有接收端'), true)
    check('desktop 的订阅范围：不再建议 both', intake.includes('both'), false)
  }

  console.log('6. run-sidecar.sh 的 exec 目标')
  {
    check('读出路径', sidecarExecTarget('set -e\nexec "/x/y/buzz-acp" "${ARGS[@]}"\n'), '/x/y/buzz-acp')
    check('没有 exec 行', sidecarExecTarget('echo hi\n'), null)
  }

  // After a Buzz update deleted buzz-acp, the process still running from memory
  // is the only working one: start/restart must not trade it for a crash loop.
  // The box's label (xyz.buzz.wake.wake) is never loaded, and the refusal comes
  // before any launchctl call.
  console.log('7. exec 目标不存在时不许启动')
  {
    const gone = join(v1.root, 'gone', 'buzz-acp')
    writeFileSync(join(v1.wake, 'run-sidecar.sh'), `#!/bin/bash\nexec "${gone}" "\${ARGS[@]}"\n`)
    const plistFile = join(v1.home, 'Library', 'LaunchAgents', 'xyz.buzz.wake.wake.plist')
    mkdirSync(dirname(plistFile), { recursive: true })
    writeFileSync(plistFile, 'not a plist\n')
    const run = (command) => {
      try {
        execFileSync(process.execPath, [CLI, command], { env: v1.env, encoding: 'utf8', stdio: 'pipe' })
        return { code: 0, stderr: '' }
      } catch (error) {
        return { code: error.status, stderr: error.stderr || '' }
      }
    }
    for (const command of ['start', 'restart']) {
      const got = run(command)
      check(`${command}：拒绝`, got.code, 1)
      check(`${command}：说出缺的文件`, got.stderr.includes(gone), true)
    }
    const line = doctorLine(v1, { buzz: newCli, buzz_acp: gone, mode: 'standalone' }, 'sidecar')
    check('doctor：没加载时也先报目标缺失', line.includes('不存在'), true)
    check('doctor：给取回的办法', line.includes('fetch-legacy-binaries.sh'), true)
  }
} finally {
  for (const box of boxes) rmSync(box.root, { recursive: true, force: true })
}

console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}：${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
