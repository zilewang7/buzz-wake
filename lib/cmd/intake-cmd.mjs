// buzzwake intake — which road realtime messages take — and internal-intake, the child the subscription runs per
// batch. Loaded only on demand (lib/cli.mjs), so no hook ever imports it.
//
//   intake                 where things stand
//   intake shadow          buzz-acp delivers; the provider's subscription records
//   intake subscribe       the subscription delivers, with receipts; sidecar off
//   intake acp             back to buzz-acp alone
//   intake report          the shadow run measured against relay and buzz-acp

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createInterface } from 'node:readline/promises'
import { color } from '../args.mjs'
import { paths } from '../paths.mjs'
import { nowSeconds, readJson, readText } from '../util.mjs'
import { existsExact, FETCH_HINT, findBinary, intakeMode, loadInstall, readEnvFile, updateInstall } from '../install-info.mjs'
import { busyNote } from '../json-file.mjs'
import { loadConfig } from '../config.mjs'
import { reportLine, runIntakeBatch } from '../intake-batch.mjs'
import { cliSupportsProvider, installProvider, providerPid } from '../provider-service.mjs'
import { providerEnv } from '../cli-env.mjs'
import { readSubscribeState } from '../subscribe-state.mjs'
import { removeSidecar, sidecarPlistPath, writeSidecarPlist, writeSidecarScript } from '../sidecar-service.mjs'
import { resetCrashes } from '../crash-guard.mjs'
import { cmdStart, serviceRunning } from './service.mjs'

const WAIT_LIVE_SECONDS = 60
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const say = (text = '') => console.log(text)
const refuse = (text) => {
  console.error(color.bad(text))
  return 1
}

const readAll = async () => {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

// stdin: the batch as JSON; stdout: { id, claimed } and { id, outcome } lines.
export const cmdInternalIntake = async () => {
  // The provider may be gone before this batch is (it restarted): finish the
  // batch anyway rather than die on a closed pipe.
  process.stdout.on('error', () => {})
  process.stderr.on('error', () => {})
  let items
  try {
    items = JSON.parse(await readAll())
  } catch {
    console.error('internal-intake: stdin 不是 JSON')
    return 2
  }
  if (!Array.isArray(items)) return 2
  runIntakeBatch(items, { install: loadInstall(), env: readEnvFile(), report: reportLine })
  return 0
}

const nodeMajor = (node) => Number(String(spawnSync(node, ['--version'], { encoding: 'utf8' }).stdout || '').replace(/^v/, '').split('.')[0]) || 0

const confirm = async (args, question) => {
  if (args.yes === true || args.y === true) return true
  if (!process.stdin.isTTY) {
    console.error(color.dim('不是交互终端：确认无误后加 --yes 再跑'))
    return false
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const answer = (await rl.question(`${question} (y/N) `)).trim().toLowerCase()
  rl.close()
  return answer.startsWith('y')
}

// intake_since: what the poll recovered before it belongs to the old road.
// Whether install.json took the change; it stays locked only while another
// command writes it.
const setIntake = (mode, extra = {}) => updateInstall((install) => ({ ...install, ...extra, intake: mode, intake_since: nowSeconds() })).ok

// The subscription needs the provider (it lives in it), a CLI that knows the
// provider, and Node 24's WebSocket.
const problemsFor = (install) => {
  const problems = []
  if (!install.node || !install.root) problems.push('install.json 里没有 node 或 root：先跑 ./install.sh')
  else if (nodeMajor(install.node) < 24) problems.push(`${install.node} 低于 Node 24：订阅要用它自带的 WebSocket`)
  if (!cliSupportsProvider(install.buzz)) problems.push('这个 buzz CLI 不认 credential provider（Buzz Desktop 0.5.29 起才支持）')
  if (!providerEnv()) problems.push('provider 没在跑：先 buzzwake fi enable')
  return problems
}

// The provider just restarted, reporting its subscription live on every
// member channel: { ok, status, why }.
const waitLive = async (seconds) => {
  const deadline = Date.now() + seconds * 1000
  while (Date.now() < deadline) {
    const pid = providerPid()
    const status = readSubscribeState().status
    if (pid && status.pid === pid) {
      if (status.state === 'live' && status.live_channels === status.member_channels) return { ok: true, status }
      if (status.state === 'disabled') return { ok: false, status, why: '订阅已熔断（看 logs/provider.log）' }
      if (status.auth_rejected) return { ok: false, status, why: `AUTH 被拒：${status.auth_rejected}` }
    }
    await sleep(500)
  }
  return { ok: false, status: readSubscribeState().status, why: `${seconds} 秒内没连上所有频道` }
}

const logTail = () =>
  readText(paths.subscriberLog, '')
    .trim()
    .split('\n')
    .slice(-8)
    .map((line) => `  ${color.dim(line)}`)
    .join('\n')

// Already on target: undo what leaves it half done — a tripped crash breaker,
// a provider that is not running, a sidecar still there under subscribe. The
// hints in doctor and in the provider's log send people here.
const repair = async (target, args) => {
  const install = loadInstall()
  const pid = providerPid()
  const status = readSubscribeState().status
  const tripped = status.state === 'disabled' && (!pid || status.pid === pid)
  if (target === 'subscribe' && (serviceRunning().loaded || existsSync(sidecarPlistPath))) {
    removeSidecar()
    say(color.ok('✓ 卸掉了残留的 buzz-acp sidecar'))
  }
  if (pid && !tripped) {
    say(`已经是 ${target}`)
    return 0
  }
  say(tripped ? '订阅熔断了：清掉崩溃计数，重启 provider 再加载一次。' : 'provider 没在跑：启动它。')
  say(color.dim('要重启 provider（几秒内 buzz CLI 退回私钥直签）。'))
  if (!(await confirm(args, '继续？'))) return 1
  resetCrashes({ file: paths.subscriberCrashes })
  const restarted = installProvider({ node: install.node, root: install.root })
  if (!restarted.ok) return refuse(`provider 没重启：${restarted.message}`)
  const live = await waitLive(Number(args.wait) || WAIT_LIVE_SECONDS)
  if (!live.ok) {
    say(logTail())
    return refuse(`订阅还是没起来（${live.why}）`)
  }
  say(color.ok(`✓ intake=${target}：订阅在线，${live.status.live_channels} 个频道`))
  return 0
}

const toSubscription = async (target, args) => {
  const install = loadInstall()
  const from = intakeMode(install)
  if (from === target) return repair(target, args)
  if (from === 'subscribe') return refuse('subscribe 下没有 buzz-acp 在跑：要回影子模式，先 buzzwake intake acp')
  const problems = problemsFor(install)
  if (problems.length > 0) return refuse(problems.join('\n'))
  say(
    target === 'shadow'
      ? '影子模式：buzz-acp 照常投递；provider 里的订阅只记录收到了什么（logs/subscribe-shadow.jsonl），不认领、不投递、不写 relay。'
      : '切到 subscribe：provider 里的订阅接手投递，👀 和「正在输入」上线；确认连上后卸掉 buzz-acp 的 sidecar。',
  )
  say(color.dim('要重启 provider（几秒内 buzz CLI 退回私钥直签）。'))
  if (!(await confirm(args, '继续？'))) return 1
  if (!setIntake(target)) return refuse(busyNote('install.json'))
  const restarted = installProvider({ node: install.node, root: install.root })
  const live = restarted.ok ? await waitLive(Number(args.wait) || WAIT_LIVE_SECONDS) : { ok: false, why: `provider 没重启：${restarted.message}` }
  if (!live.ok) {
    setIntake(from)
    installProvider({ node: install.node, root: install.root })
    say(logTail())
    return refuse(`订阅没起来（${live.why}），已改回 ${from}`)
  }
  if (target === 'subscribe') {
    removeSidecar()
    say(color.ok('✓ 卸掉了 buzz-acp 的 sidecar（buzzwake intake acp 可以装回来）'))
  }
  say(color.ok(`✓ intake=${target}：订阅在线，${live.status.live_channels} 个频道`))
  return 0
}

const toAcp = async (args) => {
  const install = loadInstall()
  const from = intakeMode(install)
  if (from === 'acp') {
    say('已经是 acp')
    return 0
  }
  const buzzAcp = existsExact(install.buzz_acp) ? install.buzz_acp : findBinary('buzz-acp')
  if (!buzzAcp) return refuse(`找不到 buzz-acp，退不回去：${FETCH_HINT}`)
  say(from === 'subscribe' ? '退回 acp：装回 buzz-acp 的 sidecar，provider 不再加载订阅。没撤的 👀 留在消息上。' : '退回 acp：provider 不再加载订阅，buzz-acp 照旧。')
  if (!(await confirm(args, '继续？'))) return 1
  if (from === 'subscribe') {
    if (!setIntake('acp', { buzz_acp: buzzAcp })) return refuse(busyNote('install.json'))
    writeSidecarPlist(writeSidecarScript({ buzzAcp, subscribe: install.subscribe || 'mentions', kinds: loadConfig().kinds, node: install.node, root: install.root }))
    if (cmdStart() !== 0) {
      removeSidecar()
      setIntake(from)
      return refuse('sidecar 没起来，还是 subscribe（订阅照常在跑）')
    }
  } else if (!setIntake('acp')) {
    return refuse(busyNote('install.json'))
  }
  const restarted = installProvider({ node: install.node, root: install.root })
  if (!restarted.ok) return refuse(`provider 没重启：${restarted.message}（订阅要到它下次重启才卸下）`)
  say(color.ok('✓ intake=acp'))
  return 0
}

const receiptCounts = () => {
  const state = readJson(paths.receiptsState, null) || {}
  const events = Object.values(state.events || {})
  const day = Date.now() - 86400_000
  return {
    added: events.filter((ev) => ev.reacted_at >= day).length,
    removed: events.filter((ev) => ev.removed_at >= day).length,
    failed: events.filter((ev) => ev.failed_at >= day).length,
  }
}

const status = () => {
  const install = loadInstall()
  const mode = intakeMode(install)
  const sidecar = serviceRunning()
  const pid = providerPid()
  say(`intake  : ${color.bold(mode)}`)
  say(`sidecar : ${sidecar.loaded ? `在跑${sidecar.pid ? ` (pid ${sidecar.pid})` : ''}` : '没在跑'}`)
  say(`provider: ${pid ? `在跑 (pid ${pid})` : color.warn('没在跑')}`)
  if (mode === 'acp') return 0
  const state = readSubscribeState()
  const current = state.status
  const mine = pid && current.pid === pid ? '' : color.dim('（来自上一个 provider 进程）')
  say(`订阅    : ${current.state || '还没有状态'}，${current.live_channels ?? 0}/${current.member_channels ?? 0} 个频道${mine}`)
  if (current.last_live_at) say(`          ${nowSeconds() - current.last_live_at}s 前确认健康；24 小时重连 ${current.reconnects_24h ?? 0} 次`)
  if (current.auth_rejected) say(color.bad(`          AUTH 被拒：${current.auth_rejected}`))
  if (current.policy_failure) say(color.warn(`          ${current.policy_failure}`))
  if (current.next_rotation_at) say(`          下次换连接 ${new Date(current.next_rotation_at * 1000).toLocaleString()}（L=${current.lifetime_l}s）`)
  if (mode === 'subscribe') {
    const counts = receiptCounts()
    say(`回执    : 24 小时点 👀 ${counts.added}，撤 ${counts.removed}，失败 ${counts.failed}`)
  }
  return 0
}

export const cmdIntake = async (args) => {
  const action = args._[1] || 'status'
  if (action === 'status') return status()
  if (action === 'shadow' || action === 'subscribe') return toSubscription(action, args)
  if (action === 'acp') return toAcp(args)
  if (action === 'report') return (await import('../intake-report.mjs')).cmdIntakeReport(args)
  return refuse('用法：buzzwake intake [status | shadow | subscribe | acp | report [--days N]] [--yes]')
}
