import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { paths } from './paths.mjs'
import { nowSeconds } from './util.mjs'
import { intakeMode, loadInstall, readEnvFile } from './install-info.mjs'
import { buzzApp } from './buzz-app.mjs'
import { plistPath, serviceRunning } from './cmd/service.mjs'
import { linkState, readLogTail } from './sidecar-log.mjs'
import { readPollState } from './mention-poll.mjs'
import { readStatus } from './fi-store.mjs'
import { readSubscribeState } from './subscribe-state.mjs'

// buzz-acp drops and re-establishes its connection dozens of times a day and is
// back within seconds; past this it is an outage, not a blip.
export const DOWN_AFTER_SECONDS = 180
// The poll runs every 3 minutes; this many minutes of nothing but errors is not
// one unlucky call.
const POLL_BROKEN_AFTER_SECONDS = 900

const minutes = (seconds) => `${Math.max(1, Math.round(seconds / 60))} 分钟`

// Whether the provider process named in provider.env is alive. No port probe:
// hooks call this, and a pid check is all they can afford.
const providerAlive = () => {
  const pid = Number.parseInt(readEnvFile(paths.providerEnv).BUZZWAKE_PROVIDER_PID, 10)
  if (!(pid > 0)) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// Under intake=subscribe: the provider's subscription, by its status block.
const subscriptionDown = (now) => {
  if (!providerAlive()) return '没在跑（provider 没在运行）'
  const status = readSubscribeState().status
  if (status.state === 'disabled') return '已熔断（订阅反复崩溃，暂停加载）'
  // Connected, but some channel (or the channel list) never came up.
  if (status.state === 'connecting' && status.partial_since && now - status.partial_since >= DOWN_AFTER_SECONDS)
    return `只订上了 ${status.live_channels ?? 0}/${status.member_channels ?? 0} 个频道（已 ${minutes(now - status.partial_since)}）`
  if (status.state !== 'down' || !status.down_since) return null
  const age = now - status.down_since
  if (age < DOWN_AFTER_SECONDS) return null
  return status.auth_rejected ? `连不上：AUTH 被拒（${status.auth_rejected}）` : `断线 ${minutes(age)}，还在重连`
}

// Why the realtime intake is not delivering right now, or null when it is — or
// when there is no way to tell, as with 0.5.x Desktop hosting it.
export const realtimeDown = (install = loadInstall(), now = nowSeconds()) => {
  if (intakeMode(install) === 'subscribe') return subscriptionDown(now)
  const mode = install.mode || 'standalone'
  if (mode === 'desktop') return buzzApp().generation === 'v1' ? '不存在（desktop 模式在 Buzz 1.0 下没有接收端）' : null
  if (!existsSync(plistPath)) return '没装（缺 launchd 服务）'
  const { loaded, pid } = serviceRunning()
  if (!loaded) return '没在跑（launchd 未加载）'
  if (!pid) return '没在跑（进程反复启动失败）'
  const lines = readLogTail(join(paths.logsDir, 'sidecar.log'))
  if (!lines) return null
  const link = linkState(lines)
  if (link.state === 'exited') return '已退出'
  if (link.state !== 'down' && link.state !== 'starting') return null
  if (link.since === null || now - link.since < DOWN_AFTER_SECONDS) return null
  if (link.starts > 1) return `${minutes(now - link.since)}没连上 relay，其间进程重启了 ${link.starts} 次`
  return link.state === 'down' ? `断线 ${minutes(now - link.since)}，还在重连` : '启动后一直没连上 relay'
}

// One line for the session when the realtime intake is down, else null. Only the
// present state: messages the poll recovered carry their own note
// (formatEvent), so repeating yesterday's outage on every delivery says nothing.
export const sessionAlert = () => {
  const now = nowSeconds()
  const nip = readStatus()
  // Under NIP-FI a failed renewal stops the poll and replies, not just realtime.
  if (nip.requires_nip_fi === true && nip.needs_login)
    return '[buzz-wake 告警] 社区要求 NIP-FI，而 Builderlab 授权没能自动续办：运行 buzzwake fi login，不然授权一到期，补拉和回帖都会被拒绝。'
  const install = loadInstall()
  const reason = realtimeDown(install, now)
  if (!reason) return null
  const poll = readPollState()
  const pollBroken = Boolean(poll.last_error) && now - poll.last_ok_at >= POLL_BROKEN_AFTER_SECONDS
  const fallback = pollBroken
    ? `补拉也在报错（${poll.last_error.message.slice(0, 80)}），新消息暂时收不到`
    : '新消息改由补拉送达，会晚几分钟'
  if (intakeMode(install) === 'subscribe') return `[buzz-wake 告警] 实时通道（订阅）${reason}：${fallback}。跑 buzzwake doctor 看详情。`
  // Under NIP-FI a running sidecar cannot connect at all: say why rather than
  // alarm. A sidecar that is not running is a fault of its own, said as such.
  const { loaded, pid } = serviceRunning()
  if (nip.requires_nip_fi === true && existsSync(plistPath) && loaded && pid)
    return `[buzz-wake 告警] 社区要求 NIP-FI，buzz-acp 的实时通道连不上：${fallback}。切到 buzzwake intake subscribe 后恢复；跑 buzzwake doctor 看详情。`
  return `[buzz-wake 告警] 实时通道（sidecar）${reason}：${fallback}。跑 buzzwake doctor 看详情。`
}
