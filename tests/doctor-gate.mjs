#!/usr/bin/env node
// Regression test for doctor's 作者门禁 check in both mode.
//
//   node tests/doctor-gate.mjs
//
// Both mode has two gates: the sidecar's decides who can wake the agent, the
// Desktop registry's is published as its access policy and decides who sees it
// in their @ picker. Doctor once reported only the sidecar (anyone, green)
// while the published policy was a one-name allowlist. Runs the real doctor
// with a throwaway HOME (where Desktop's registry is looked up) and
// BUZZWAKE_HOME, and reads only that one line.

import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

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

// A Buzz.app with nothing but the Info.plist that tells the generations apart.
const fakeApp = (home, bundleId) => {
  const app = join(home, 'Buzz.app')
  mkdirSync(join(app, 'Contents'), { recursive: true })
  writeFileSync(
    join(app, 'Contents', 'Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string><key>CFBundleShortVersionString</key><string>0.5.30</string></dict></plist>
`,
  )
  return app
}

// The 作者门禁 line (and its fix line, if any) for one combination of gates. The
// Desktop-side comparison only exists on 0.5.x, so the machine plays one.
const gateLine = ({ mode, sidecar, desktop }) => {
  const home = mkdtempSync(join(tmpdir(), 'buzzwake-doctor-home-'))
  const wake = mkdtempSync(join(tmpdir(), 'buzzwake-doctor-wake-'))
  try {
    const app = fakeApp(home, 'xyz.block.buzz.app')
    const registry = join(home, 'Library', 'Application Support', 'xyz.block.buzz.app', 'agents')
    mkdirSync(registry, { recursive: true })
    if (desktop) {
      const [respondTo, listed = 0] = desktop
      const allowlist = Array.from({ length: listed }, (_, i) => String(i).padStart(64, 'a'))
      writeFileSync(join(registry, 'managed-agents.json'), JSON.stringify([{ pubkey: ME, name: 'frontend', respond_to: respondTo, respond_to_allowlist: allowlist }]))
    }
    writeFileSync(join(wake, 'install.json'), JSON.stringify({ mode, respond_to: sidecar, pubkey_hint: ME, root: ROOT }))
    let out = ''
    try {
      out = execFileSync(process.execPath, [CLI, 'doctor'], {
        env: { ...process.env, HOME: home, BUZZWAKE_HOME: wake, BUZZWAKE_BUZZ_APP: app },
        encoding: 'utf8',
      })
    } catch (error) {
      out = error.stdout || '' // doctor exits 1 when anything fails; the line is still there
    }
    const lines = out.replace(/\x1b\[[0-9;]*m/g, '').split('\n')
    const at = lines.findIndex((line) => line.includes('作者门禁'))
    return at === -1 ? '' : [lines[at], lines[at + 1] || ''].join('\n')
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(wake, { recursive: true, force: true })
  }
}

console.log('1. both：Desktop 侧比 sidecar 窄 —— 警告，说清 @ 列表看不到')
{
  const line = gateLine({ mode: 'both', sidecar: 'anyone', desktop: ['allowlist', 1] })
  check('是警告', line.startsWith('!'), true)
  check('两侧都说出来', line.includes('sidecar 是 anyone') && line.includes('Desktop 侧是 allowlist(1)'), true)
  check('给出改法', line.includes('Manage agent access'), true)
  check('owner-only 同样警告', gateLine({ mode: 'both', sidecar: 'anyone', desktop: ['owner-only'] }).startsWith('!'), true)
}

console.log('2. both：两侧一致，或 Desktop 更宽 —— 通过，并标出 Desktop 侧')
{
  const same = gateLine({ mode: 'both', sidecar: 'anyone', desktop: ['anyone'] })
  check('一致：通过', same.startsWith('✓'), true)
  check('一致：标出 Desktop 侧', same.includes('Desktop 侧 anyone'), true)
  // An empty sidecar allowlist warns on its own; only the Desktop comparison is under test here.
  check('Desktop 更宽：不报两侧不一致', gateLine({ mode: 'both', sidecar: 'allowlist', desktop: ['anyone'] }).includes('但 Desktop 侧是'), false)
}

console.log('3. standalone：没有 Desktop 这一侧 —— 行为不变')
{
  const line = gateLine({ mode: 'standalone', sidecar: 'anyone', desktop: ['allowlist', 1] })
  check('通过', line.startsWith('✓'), true)
  check('不提 Desktop', line.includes('Desktop'), false)
}

console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}：${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
