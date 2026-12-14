// buzzwake intake report — the shadow run measured:
// against what the relay actually holds, against what buzz-acp delivered, and
// against the switch criteria. Reads logs/subscribe-shadow.jsonl, the shared
// logs/events.jsonl, subscribe.json and subscriber.log; reads the relay
// through the buzz CLI. Writes nothing.

import { join } from 'node:path'
import { color } from './args.mjs'
import { paths } from './paths.mjs'
import { nowSeconds, readText } from './util.mjs'
import { loadInstall, resolveBuzzCli } from './install-info.mjs'
import { cliEnv } from './cli-env.mjs'
import { readSubscribeState } from './subscribe-state.mjs'
import { runBuzzJson } from './subscribe-channels.mjs'

const KINDS = [9, 45001, 45003]
// Our reactions, and our deletions: buzz-acp takes its 👀 and 💬 back after replying.
const OWN_KINDS = [5, 7]
const HEX64 = /^[0-9a-f]{64}$/
// A lost line for an attempt that never got a connection up, not a drop of one.
const FAILED_ATTEMPT = /握手没成|没认证上|auth rejected/
const PAGE_LIMIT = 200
const MAX_PAGES = 25

const readJsonl = (file) =>
  readText(file, '')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line)
      } catch {
        return null
      }
    })
    .filter(Boolean)

const percentile = (values, p) => {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]
}

// Everything the report says, from its inputs alone (tests feed these):
//   shadow    lines of subscribe-shadow.jsonl
//   events    lines of events.jsonl
//   relay     the relay's events in the window, per channel: [{ ch, event }]
//   own       the relay's kind 7 and kind 5 of ours, per channel: [{ ch, event }]
//   outages   subscribe.json's windows; logLines subscriber.log's lines
export const buildReport = ({ shadow, events, relay, own = [], outages, logLines, from, until }) => {
  const frames = new Map()
  const verdicts = new Map()
  for (const record of shadow) {
    if (record.verdict !== undefined) {
      if (!verdicts.has(record.id)) verdicts.set(record.id, record)
      continue
    }
    const known = frames.get(record.id)
    if (known) {
      known.subs.add(record.sub)
      continue
    }
    frames.set(record.id, { ...record, subs: new Set([record.sub]), first: record.sub })
  }
  const inWindow = (at) => at >= from && at <= until
  const inOutage = (at) => outages.some((window) => at >= window.from && at <= (window.to ?? Infinity) + 180)

  // 1. The relay's own record, ours included: the subscription must have seen all.
  const relayEvents = relay.filter(({ event }) => inWindow(event.created_at))
  const missed = relayEvents.filter(({ event }) => !frames.has(event.id)).map(({ ch, event }) => ({ id: event.id, ch, created_at: event.created_at, during_outage: inOutage(event.created_at) }))

  // 2. buzz-acp's deliveries, and the author gate's verdicts beside them.
  const sidecar = events.filter((event) => event.via === 'sidecar' && inWindow(event.received_at))
  const polled = new Set(events.filter((event) => event.via === 'poll').map((event) => event.id))
  const sidecarIds = new Set(sidecar.map((event) => event.id))
  const unseenSidecar = sidecar.filter((event) => !frames.has(event.id)).map((event) => event.id)
  const disagreements = []
  for (const event of sidecar) {
    const verdict = verdicts.get(event.id)?.verdict
    if (verdict && verdict !== 'pass') disagreements.push({ id: event.id, buzz_acp: 'delivered', subscription: verdict })
  }
  for (const [id, record] of verdicts) {
    const frame = frames.get(id)
    if (record.verdict !== 'pass' || !frame || !inWindow(frame.created_at) || frame.own) continue
    if (!sidecarIds.has(id) && !polled.has(id)) disagreements.push({ id, buzz_acp: 'not delivered', subscription: 'pass' })
  }

  // 3. Arrival: live pushes both sides got, subscription ready minus buzz-acp
  // received (whole seconds there, so ±1 s).
  const lags = sidecar
    .map((event) => {
      const frame = frames.get(event.id)
      const ready = verdicts.get(event.id)?.ready_ms
      return frame?.first === 'live' && ready ? (ready - event.received_at * 1000) / 1000 : null
    })
    .filter((lag) => lag !== null)

  // 4. Events first heard through a backfill: a reconnect or restart recovered them.
  const backfillFirst = [...frames.values()].filter((frame) => frame.first === 'fill' && !frame.own && inWindow(frame.created_at)).length

  // 5. Our own reactions as the relay records them: those still there, and
  // those since deleted, known by our kind 5s (buzz-acp takes its 👀 and 💬
  // back after replying; a deleted message of ours counts the same). The
  // subscription must have heard every one, or removing 👀 on a reaction could
  // never work. A deletion's own time stands in for its target's. One posted
  // and deleted while the subscription was down is no miss of its: no
  // backfill returns a deleted event.
  const ownEvents = new Map()
  for (const { ch, event } of own) {
    if (!inWindow(event.created_at)) continue
    if (event.kind === 7) ownEvents.set(event.id, { id: event.id, ch, at: event.created_at, deleted: false })
    if (event.kind !== 5 || !Array.isArray(event.tags)) continue
    for (const tag of event.tags) {
      if (Array.isArray(tag) && tag[0] === 'e' && HEX64.test(String(tag[1]))) ownEvents.set(tag[1], { id: tag[1], ch, at: event.created_at, deleted: true })
    }
  }
  const ownList = [...ownEvents.values()]
  const ownReactions = {
    kept: ownList.filter((entry) => !entry.deleted).length,
    deleted: ownList.filter((entry) => entry.deleted).length,
    unheard: ownList.filter((entry) => !frames.has(entry.id)).map((entry) => ({ ...entry, during_outage: inOutage(entry.at) })),
  }
  const ownMissed = ownReactions.unheard.filter((entry) => !(entry.deleted && entry.during_outage))

  // 6. How it ran, from its log lines in the window (an earlier run's are not
  // this one's). A reconnect is the drop of a connection that was up; attempts
  // that never got one up are counted apart.
  const runLines = logLines.filter((line) => inWindow(Math.floor(Date.parse(line.slice(0, 24)) / 1000)))
  const count = (pattern) => runLines.filter((line) => pattern.test(line)).length
  const lost = runLines.filter((line) => / lost /.test(line))
  const running = {
    reconnects: lost.filter((line) => !FAILED_ATTEMPT.test(line)).length,
    failed_attempts: lost.filter((line) => FAILED_ATTEMPT.test(line)).length,
    starts: count(/ started（/),
    auth_rejected: count(/auth rejected/),
    truncated: count(/fill truncated/),
    breaker: count(/订阅已熔断/),
  }

  const criteria = [
    ['并跑满 7 天', until - from >= 7 * 86400 - 600],
    ['relay 上至少 120 条', relayEvents.length >= 120],
    ['新订阅漏收 0 条', missed.length === 0],
    ['buzz-acp 投的全都收到', unseenSidecar.length === 0],
    ['门禁结论一致', disagreements.length === 0],
    ['至少 3 条靠回补收到', backfillFirst >= 3],
    ['至少重启过一次 provider', running.starts >= 2],
    ['实时 p95 不比 buzz-acp 晚 2 秒以上', lags.length > 0 && percentile(lags, 95) <= 3],
    ['没崩溃循环、没熔断、AUTH 没被拒、回补没截断', running.breaker === 0 && running.auth_rejected === 0 && running.truncated === 0],
    ['自己点的表情（含已撤的）全收到', ownList.length > 0 && ownMissed.length === 0],
  ]
  return {
    relay_count: relayEvents.length,
    missed,
    sidecar_count: sidecar.length,
    unseen_sidecar: unseenSidecar,
    disagreements,
    lag: { count: lags.length, p50: percentile(lags, 50), p95: percentile(lags, 95), max: lags.length ? Math.max(...lags) : null },
    backfill_first: backfillFirst,
    own_reactions: ownReactions,
    running,
    criteria,
  }
}

// One unheard reaction of ours, for the report: when, and what may explain it.
const ownMissNote = (miss) => {
  const at = new Date(miss.at * 1000).toLocaleString()
  if (!miss.deleted) return `${at}${miss.during_outage ? '（断线窗口内）' : ''}`
  if (miss.during_outage) return `撤于 ${at}（断线期间撤掉的，回补拿不到，不算）`
  return `撤于 ${at}（目标可能早于本轮，要人工看）`
}

// Where the window opens: when the shadow run began (intake_since), never more
// than `days` back. Older relay events were never its to see, and an earlier
// run's records (the log is never cleared) are not this one's. Not from the
// first event heard: a quiet start would shorten the run, and a subscription
// deaf from the start would hide its misses. That is only the fallback.
export const windowFrom = ({ now, days, install, firstShadowMs }) => {
  const runSince = install.intake === 'shadow' ? Number(install.intake_since) || 0 : 0
  const start = runSince || (firstShadowMs ? Math.floor(firstShadowMs / 1000) : now)
  return Math.max(now - days * 86400, start)
}

// --before is inclusive: page back while pages come back full.
const fetchChannel = async (buzz, env, ch, kinds, from, until) => {
  const byId = new Map()
  let before = until
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const result = await runBuzzJson(buzz, env, ['messages', 'get', '--channel', ch, '--kinds', kinds.join(','), '--since', String(from), '--before', String(before), '--limit', String(PAGE_LIMIT)])
    if (!result.ok) return { ok: false, message: result.message }
    const list = Array.isArray(result.data) ? result.data : []
    const fresh = list.filter((event) => typeof event?.id === 'string' && !byId.has(event.id))
    for (const event of fresh) byId.set(event.id, event)
    if (list.length < PAGE_LIMIT || fresh.length === 0) break
    before = Math.min(...list.map((event) => Number(event.created_at) || 0))
  }
  return { ok: true, events: [...byId.values()] }
}

export const cmdIntakeReport = async (args) => {
  const days = Number(args.days) || 7
  const now = nowSeconds()
  const until = now - 300
  const shadow = readJsonl(paths.subscribeShadowLog)
  const install = loadInstall()
  const from = windowFrom({ now, days, install, firstShadowMs: shadow.find((record) => record.recv_ms)?.recv_ms })
  const state = readSubscribeState()
  const me = String(install.pubkey_hint || '').toLowerCase()
  const buzz = resolveBuzzCli(install.buzz)
  if (!buzz) {
    console.error(color.bad('找不到 buzz CLI'))
    return 1
  }
  const env = cliEnv()
  const fetchOrSay = async (ch, kinds) => {
    const fetched = await fetchChannel(buzz, env, ch, kinds, from, until)
    if (!fetched.ok) console.error(color.bad(`读 ${ch.slice(0, 8)} 失败：${fetched.message}`))
    return fetched
  }
  const relay = []
  const own = []
  for (const channel of state.known) {
    const content = await fetchOrSay(channel.id, KINDS)
    if (!content.ok) return 1
    const reactions = await fetchOrSay(channel.id, OWN_KINDS)
    if (!reactions.ok) return 1
    for (const event of content.events) relay.push({ ch: channel.id, event })
    for (const event of reactions.events) if (event.pubkey === me) own.push({ ch: channel.id, event })
  }
  const report = buildReport({
    shadow,
    events: readJsonl(join(paths.logsDir, 'events.jsonl')),
    relay,
    own,
    outages: state.outages,
    logLines: readText(paths.subscriberLog, '').split('\n'),
    from,
    until,
  })
  const say = (text = '') => console.log(text)
  const hours = ((until - from) / 3600).toFixed(1)
  say(color.bold(`影子并跑对账：${new Date(from * 1000).toLocaleString()} 起 ${hours} 小时，${state.known.length} 个频道`))
  say(`1. relay 上 ${report.relay_count} 条，新订阅漏收 ${report.missed.length} 条`)
  for (const miss of report.missed) say(`   ${miss.id.slice(0, 8)} ch=${miss.ch.slice(0, 8)} ${new Date(miss.created_at * 1000).toLocaleString()}${miss.during_outage ? '（断线窗口内）' : ''}`)
  say(`2. buzz-acp 投递 ${report.sidecar_count} 条，新订阅没收到 ${report.unseen_sidecar.length} 条；门禁结论不一致 ${report.disagreements.length} 条`)
  for (const item of report.disagreements) say(`   ${item.id.slice(0, 8)} buzz-acp ${item.buzz_acp}，新订阅 ${item.subscription}`)
  const lag = report.lag
  say(`3. 实时到达（新订阅 − buzz-acp，秒，buzz-acp ±1）：${lag.count} 条，p50 ${lag.p50 ?? '-'}，p95 ${lag.p95 ?? '-'}，最大 ${lag.max ?? '-'}`)
  say(`4. 靠回补才第一次收到：${report.backfill_first} 条`)
  const mine = report.own_reactions
  say(`5. 自己点的表情（含撤了的；删掉的自己的消息也算）：relay 上 ${mine.kept} 个还在、${mine.deleted} 个已撤，新订阅没收到 ${mine.unheard.length} 个`)
  for (const miss of mine.unheard) say(`   ${miss.id.slice(0, 8)} ch=${miss.ch.slice(0, 8)} ${ownMissNote(miss)}`)
  const run = report.running
  say(`6. 掉线重连 ${run.reconnects}（另有 ${run.failed_attempts} 次没连上），进程启动 ${run.starts}，AUTH 被拒 ${run.auth_rejected}，回补截断 ${run.truncated}，熔断 ${run.breaker}`)
  say()
  say(color.bold('切换标准'))
  for (const [name, met] of report.criteria) say(`  ${met ? color.ok('✓') : color.warn('·')} ${name}`)
  return 0
}
