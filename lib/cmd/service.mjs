import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir, userInfo } from 'node:os'
import { color } from '../args.mjs'
import { paths } from '../paths.mjs'
import { LAUNCHD_LABEL, existsExact, FETCH_HINT, intakeMode } from '../install-info.mjs'
import { nowSeconds, readText } from '../util.mjs'
import { linkState, readLogTail } from '../sidecar-log.mjs'
import { providerPid, restartProvider, startProvider, stopProvider } from '../provider-service.mjs'
import { readSubscribeState } from '../subscribe-state.mjs'
import { launchctl } from '../launchctl.mjs'

// Under intake=subscribe the provider is the realtime intake and the sidecar is
// gone: these commands act on the provider, so none of them brings buzz-acp
// back.
const subscribed = () => intakeMode() === 'subscribe'

// What launchd will actually start next, read from the generated script —
// install.json only records what it was meant to be.
export const sidecarExecTarget = (scriptText) => scriptText.match(/^exec\s+"([^"]+)"/m)?.[1] || null

export const readSidecarExecTarget = () => sidecarExecTarget(readText(join(paths.home, 'run-sidecar.sh'), ''))

export const plistPathFor = (label) =>
  join(homedir(), 'Library', 'LaunchAgents', `${label}.plist`)

export const plistPath = plistPathFor(LAUNCHD_LABEL)
const domain = () => `gui/${userInfo().uid}`
const serviceTarget = (label = LAUNCHD_LABEL) => `${domain()}/${label}`

// The label argument only exists for `buzzwake profiles`, which reports on the
// other profiles' services; everything else operates on its own label.
export const serviceRunning = (label = LAUNCHD_LABEL) => {
  const result = launchctl(['print', serviceTarget(label)])
  if (result.status !== 0) return { loaded: false, pid: null }
  const pid = result.stdout.match(/\bpid = (\d+)/)?.[1]
  return { loaded: true, pid: pid ? Number.parseInt(pid, 10) : null }
}

const UNLOAD_TIMEOUT_MS = 5000

// bootout returns once the job has been *asked* to exit, so bootstrapping the
// same label right after races the teardown and launchd answers
// `Bootstrap failed: 5: Input/output error`. A fresh install never sees it —
// nothing to boot out — while every upgrade does, which made install.sh fail
// for everyone re-running it. Poll until the label is really gone.
//
// bootout+bootstrap rather than kickstart -k on purpose: install.sh rewrites the
// plist, and kickstart restarts the job from launchd's cached copy of it.
const waitForUnload = () => {
  const deadline = Date.now() + UNLOAD_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (!serviceRunning().loaded) return true
    spawnSync('/bin/sleep', ['0.1'])
  }
  return false
}

// Starting toward a missing binary turns launchd's KeepAlive into a crash loop,
// and restart kills first — after a Buzz update deleted buzz-acp, the old process
// running from memory is the only one that still works. Every path that starts
// the sidecar (doctor's hints, peer add/rm) goes through these two commands.
const refuseMissingTarget = () => {
  const target = readSidecarExecTarget()
  if (!target || existsExact(target)) return false
  console.error(color.bad(`没动 sidecar：run-sidecar.sh 要执行的 ${target} 不存在，现在启动只会反复失败。`))
  console.error(FETCH_HINT)
  return true
}

// bootout, then bootstrap from the plist: { ok, message }. Prints nothing.
const startSidecar = () => {
  if (!existsSync(plistPath)) return { ok: false, message: `找不到 ${plistPath}，先跑 ./install.sh` }
  launchctl(['bootout', serviceTarget()])
  const unloaded = waitForUnload()
  const result = launchctl(['bootstrap', domain(), plistPath])
  if (result.status === 0) return { ok: true }
  // Name the teardown when it is the likely cause — a bare EIO reads like a
  // broken install rather than "wait a second and try again".
  const why = unloaded ? '' : `\n旧 sidecar ${UNLOAD_TIMEOUT_MS / 1000}s 内没退干净，等几秒再跑 buzzwake start`
  return { ok: false, message: `启动失败: ${result.stderr.trim() || result.stdout.trim()}${why}` }
}

// kickstart -k, falling back to a fresh start: { ok, message }. Prints nothing,
// so `buzzwake desktop act` can use it; its message may quote launchctl.
export const restartSidecar = () => {
  const target = readSidecarExecTarget()
  if (target && !existsExact(target)) return { ok: false, message: `run-sidecar.sh 要执行的 ${target} 不存在` }
  return launchctl(['kickstart', '-k', serviceTarget()]).status === 0 ? { ok: true } : startSidecar()
}

export const cmdStart = () => {
  if (subscribed()) {
    const result = startProvider()
    if (!result.ok) {
      console.error(color.bad(`provider 没启动：${result.message}`))
      return 1
    }
    console.log(color.ok('provider 已启动（intake=subscribe，消息由它里面的订阅接收）'))
    return 0
  }
  if (refuseMissingTarget()) return 1
  const result = startSidecar()
  if (!result.ok) {
    console.error(color.bad(result.message))
    return 1
  }
  console.log(color.ok('sidecar 已启动'))
  return 0
}

export const cmdStop = () => {
  if (subscribed()) {
    stopProvider()
    console.log(color.ok('provider 已停止：实时接收停了，buzz CLI 退回私钥直签（buzzwake start 恢复）'))
    return 0
  }
  const result = launchctl(['bootout', serviceTarget()])
  if (result.status !== 0 && !/No such process/i.test(result.stderr)) {
    console.error(color.bad(result.stderr.trim()))
    return 1
  }
  console.log(color.ok('sidecar 已停止'))
  return 0
}

export const cmdRestart = () => {
  if (subscribed()) {
    const result = restartProvider()
    if (!result.ok) {
      console.error(color.bad(`provider 没重启：${result.message}`))
      return 1
    }
    console.log(color.ok('provider 已重启'))
    return 0
  }
  if (refuseMissingTarget()) return 1
  const result = restartSidecar()
  if (!result.ok) {
    console.error(color.bad(result.message))
    return 1
  }
  console.log(color.ok('sidecar 已重启'))
  return 0
}

const subscriptionStatus = () => {
  const pid = providerPid()
  console.log(`provider: ${pid ? color.ok(`在跑 (pid ${pid})`) : color.bad('没在跑')}`)
  const status = readSubscribeState().status
  const words = { live: color.ok('已连上'), connecting: color.warn('连接中'), down: color.warn('断线，重连中'), disabled: color.bad('已熔断'), stopped: color.dim('已停止') }
  const stale = pid && status.pid !== pid ? color.dim('（状态来自上一个进程）') : ''
  console.log(`订阅    : ${words[status.state] || color.dim('还没有状态')} ${status.live_channels ?? 0}/${status.member_channels ?? 0} 个频道${stale}`)
  if (status.last_live_at) console.log(`最近健康: ${nowSeconds() - status.last_live_at}s 前；24 小时重连 ${status.reconnects_24h ?? 0} 次`)
  if (status.auth_rejected) console.log(color.bad(`AUTH 被拒：${status.auth_rejected}`))
  if (status.next_rotation_at) console.log(`下次换连接: ${new Date(status.next_rotation_at * 1000).toLocaleString()}`)
  return 0
}

export const cmdStatus = () => {
  if (subscribed()) return subscriptionStatus()
  const { loaded, pid } = serviceRunning()
  console.log(`launchd : ${loaded ? color.ok('已加载') : color.bad('未加载')}${pid ? ` (pid ${pid})` : ''}`)
  // A crash loop leaves launchd loaded with no pid, and its bash error matches
  // none of the patterns below — say so instead of showing an old "connected".
  if (loaded && !pid) console.log(color.warn('进程没在跑 —— 多半在反复启动失败，看 buzzwake logs'))
  const target = readSidecarExecTarget()
  if (target && !existsExact(target)) console.log(color.bad(`run-sidecar.sh 要执行的 ${target} 不存在`))
  // The last line about the connection, not errors since the startup "connected
  // to relay": every routine reconnect used to show up here as an error.
  const lines = readLogTail(join(paths.logsDir, 'sidecar.log'))
  const link = lines ? linkState(lines) : null
  const state = {
    up: color.ok('已连上'),
    down: color.warn('断线，重连中'),
    starting: color.warn('启动中'),
    exited: color.bad('已退出'),
    unknown: color.dim('日志末尾没有连接状态'),
  }
  console.log(`连接    : ${link ? state[link.state] : color.dim('还没有日志')}${link?.line ? `  ${color.dim(link.line.slice(0, 120))}` : ''}`)
  return 0
}

export const cmdLogs = (args) => {
  const subscriber = args.subscriber || (subscribed() && !args.sidecar)
  const file = args.router ? paths.routerLog : subscriber ? paths.subscriberLog : join(paths.logsDir, 'sidecar.log')
  if (!existsSync(file)) {
    console.error(color.bad(`还没有日志: ${file}`))
    return 1
  }
  const lines = args.lines ? String(args.lines) : '60'
  if (args.follow) {
    spawnSync('/usr/bin/tail', ['-f', '-n', lines, file], { stdio: 'inherit' })
    return 0
  }
  process.stdout.write(execFileSync('/usr/bin/tail', ['-n', lines, file], { encoding: 'utf8' }))
  return 0
}
