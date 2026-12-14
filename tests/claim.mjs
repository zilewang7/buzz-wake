#!/usr/bin/env node
// Tests for lib/claim.mjs — exactly-once across processes.
//
//   node tests/claim.mjs
//
// paths.mjs fixes BUZZWAKE_HOME at import, so every case runs its own child
// process against its own throwaway home.

import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLAIM = pathToFileURL(join(HERE, '..', 'lib', 'claim.mjs')).href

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

const group = async (name, body) => {
  console.log(name)
  try {
    await body()
  } catch (error) {
    failed += 1
    console.log(`  ✗ 用例抛错：${error?.message || error}`)
  }
}

const homes = []
process.on('exit', () => {
  for (const home of homes) rmSync(home, { recursive: true, force: true })
})

const makeHome = (state) => {
  const home = mkdtempSync(join(tmpdir(), 'buzzwake-claim-test-'))
  homes.push(home)
  if (state) writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  return home
}

// Runs `body` (module source using `claim`) in a child with BUZZWAKE_HOME=home
// and returns whatever it prints as JSON.
const inChild = (home, body) =>
  JSON.parse(
    execFileSync(process.execPath, ['--input-type=module', '-e', `const claim = await import(${JSON.stringify(CLAIM)});\n${body}`], {
      env: { ...process.env, BUZZWAKE_HOME: home },
      encoding: 'utf8',
    }),
  )

const ids = Array.from({ length: 1000 }, (_, n) => `${n.toString(16).padStart(8, '0')}${'c'.repeat(56)}`)
const A = ids[0]
const B = ids[1]
const OLD = 'ab'.repeat(32)

const ring = (home) => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')).seen_events

await group('1. 单进程 —— 第一次赢，之后都输', () => {
  const home = makeHome()
  const result = inChild(home, `console.log(JSON.stringify([claim.claimOnce('${A}'), claim.claimOnce('${A}'), claim.isClaimed('${A}'), claim.isClaimed('${B}')]))`)
  check('赢、输、已认领、未认领', result, [true, false, true, false])
  check('标记文件在', existsSync(join(home, 'seen', A)), true)
  check('id 也写进了旧环（给没重启的 spool 看）', ring(home), [A])
})

await group('2. 旧环里已有的 —— 算已见，不建标记', () => {
  const home = makeHome({ seen_events: [OLD], installed_cursor: 1 })
  const result = inChild(home, `console.log(JSON.stringify([claim.isClaimed('${OLD}'), claim.claimOnce('${OLD}')]))`)
  check('已认领、claim 失败', result, [true, false])
  check('没建标记', existsSync(join(home, 'seen', OLD)), false)
  inChild(home, `claim.claimOnce('${A}'); console.log('null')`)
  const state = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  check('追加到环尾，别的键原样保留', [state.seen_events, state.installed_cursor], [[OLD, A], 1])
})

await group('3. 环最多 500 条', () => {
  const home = makeHome({ seen_events: ids.slice(0, 500) })
  inChild(home, `claim.claimOnce('${ids[500]}'); console.log('null')`)
  const seen = ring(home)
  check('长度 500，最老的被挤掉', [seen.length, seen[0], seen.at(-1)], [500, ids[1], ids[500]])
})

await group('4. 不是 64 位小写 hex 的 id —— 拒绝（它会变成文件名）', () => {
  const home = makeHome()
  const result = inChild(
    home,
    `const out = []
for (const id of ['../../etc/passwd', 'AB'.repeat(32), 'ab', '', null]) {
  try { claim.claimOnce(id); out.push('accepted') } catch { out.push('rejected') }
}
console.log(JSON.stringify(out))`,
  )
  check('全部拒绝', result, ['rejected', 'rejected', 'rejected', 'rejected', 'rejected'])
  check('一个标记都没建', existsSync(join(home, 'seen')) ? readdirSync(join(home, 'seen')).length : 0, 0)
})

await group('5. 过期清理 —— 只删 4 天前的', () => {
  const home = makeHome()
  inChild(home, `claim.claimOnce('${A}'); claim.claimOnce('${B}'); console.log('null')`)
  const old = new Date(Date.now() - 5 * 86400 * 1000)
  utimesSync(join(home, 'seen', A), old, old)
  const removed = inChild(home, `console.log(JSON.stringify(claim.pruneClaims(Math.floor(Date.now() / 1000))))`)
  check('删了 1 个', removed, 1)
  check('剩下新的', readdirSync(join(home, 'seen')), [B])
})

// The property the whole module exists for: two processes racing over the same
// ids, in the same order, each win exactly once between them.
await group('6. 两个进程抢同一批 1000 个 id —— 每个只赢一次', async () => {
  const home = makeHome()
  const racer = () =>
    new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `const claim = await import(${JSON.stringify(CLAIM)});
const ids = ${JSON.stringify(ids)};
const won = ids.filter((id) => claim.claimOnce(id));
console.log(JSON.stringify(won))`,
        ],
        { env: { ...process.env, BUZZWAKE_HOME: home } },
      )
      let out = ''
      child.stdout.on('data', (chunk) => {
        out += chunk
      })
      child.on('error', reject)
      child.on('close', (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`exit ${code}`))))
    })
  const [first, second] = await Promise.all([racer(), racer()])
  const both = first.filter((id) => second.includes(id))
  check('没有一个 id 被两边都赢', both.length, 0)
  check('合起来正好 1000 个', new Set([...first, ...second]).size, 1000)
  check('标记 1000 个', readdirSync(join(home, 'seen')).length, 1000)
  console.log(`    （两边各赢 ${first.length} / ${second.length}）`)
})

console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}：${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
