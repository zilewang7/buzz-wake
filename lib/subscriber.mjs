// The provider's own relay subscription: what
// buzz-acp did for buzz-wake, minus the agent harness. It connects as this
// profile's agent, follows every member channel live, backfills what it missed
// from per-channel watermarks, keeps up with membership, reconnects, and under
// NIP-FI enforcement replaces the connection before the relay ends it.
//
// What it hears goes three ways: our own events to the receipts, others'
// verified and enriched events to the intake child (subscribe), or to the
// shadow record (shadow). Everything here is asynchronous: it shares the
// process with the credential provider, which must answer every CLI call.

import { openLink } from './relay-link.mjs'
import { createEnricher, signatureValid } from './subscribe-enrich.mjs'
import { readSubscribeState, writeSubscribeState } from './subscribe-state.mjs'
import { isClaimed } from './claim.mjs'
import { paths } from './paths.mjs'

export const CONTENT_KINDS = [9, 45001, 45003]
const CONTENT = new Set(CONTENT_KINDS)
const HEX64 = /^[0-9a-f]{64}$/
const OVERLAP_SECONDS = 900 // the relay accepts created_at up to 900 s off
const MAX_LOOKBACK_SECONDS = 72 * 3600
const NOTICE_GRACE_MS = 600_000 // a channel joined by notice may lag the CLI's list
const SEEN_MAX = 10_000

const DEFAULT_TIMING = {
  liveTimeoutMs: 30_000,
  fillTimeoutMs: 30_000,
  profileTimeoutMs: 5000,
  relistMs: 600_000,
  saveEveryMs: 300_000,
  backoffBaseMs: 1000,
  backoffCapMs: 60_000,
  stableMs: 60_000,
  policyBackoffMs: 300_000,
  restartJitterMs: 10_000,
  rotateAheadSeconds: 300,
  defaultLifetimeSeconds: 3600,
  // A learned connection lifetime: never below this, and forgotten after a
  // day, so one odd early denial cannot pin the rotation to a short cycle.
  minLifetimeSeconds: 600,
  lifetimeMemorySeconds: 86_400,
  minRotateGapSeconds: 60,
  rotateRetryMs: 30_000,
  fillRetryMs: [30_000, 60_000, 120_000, 240_000, 300_000],
  invalidateGapMs: 300_000,
  refreshGapMs: 60_000,
  forcedAssertionWaitMs: 20_000,
  selfTtlMs: 24 * 3600_000,
  // Verifying costs ~2 ms; yielding this often keeps the provider answering.
  yieldEvery: 5,
  pageSize: 500,
  maxPages: 5,
  // An authorization denial after this long is the connection's deadline;
  // sooner, it is a refusal.
  denialMinLifeMs: 60_000,
  link: {},
}

const short = (hex) => String(hex || '').slice(0, 8)
const tagValue = (event, name) => (Array.isArray(event?.tags) ? event.tags.find((tag) => Array.isArray(tag) && tag[0] === name)?.[1] : undefined)
const wsUrlOf = (relay) => {
  const url = new URL(String(relay).replace(/^http(s?):/i, 'ws$1:'))
  return `${url.protocol}//${url.host}`
}

// The channel a subscription id is about: live-<ch>, fill-<ch>-<n>, fill7-<ch>-<n>.
const channelOfSub = (subId) => {
  const match = /^(?:live|fill7?)-([0-9a-f-]{36})(?:-\d+)?$/.exec(String(subId))
  return match ? match[1] : null
}

// opts:
//   mode            'shadow' | 'subscribe'
//   identity()      { privateKey, agent, owner, attestation, relay } or { problem }
//   assertions      { required(), current(), assertionFor({ minRemaining, waitMs }),
//                   invalidate(jwt), refreshInfo() } — the provider's
//   listChannels()  { ok, channels: [{ id, name, type }] }
//   fetchInfo(url)  the relay's NIP-11, or null
//   probeInfo(url)  { status, server, unavailable, info, line }: the NIP-11
//                   GET once handshakes keep failing (status null: nothing
//                   answered)
//   intake          { push(item) } — subscribe
//   receipts        { onOwnEvent(event, channelId) } — subscribe; channel types
//                   it reads through channels()
//   shadowLog(rec)  shadow
//   shadowVerdict(item) — shadow: the author gate's verdict, null to keep
export const startSubscriber = (opts) => {
  const { mode, identity, assertions, listChannels, fetchInfo, intake, receipts, log = () => {} } = opts
  const timing = { ...DEFAULT_TIMING, ...(opts.timing || {}) }
  const stateFile = opts.stateFile || paths.subscribeState
  const now = opts.now || (() => Date.now())
  const nowS = () => Math.floor(now() / 1000)
  const shadowLog = opts.shadowLog || (() => {})

  const st = readSubscribeState(stateFile)
  const channels = new Map(st.known.filter((channel) => channel?.id).map((channel) => [channel.id, { id: channel.id, name: channel.name || '', type: channel.type || null }]))
  const viaNotice = new Map()
  const links = new Map()
  const collectors = new Map()
  const timers = new Set()
  const seen = new Set()
  const ownSeen = new Set()
  const verifyQueue = []
  let stopped = false
  let current = null
  let pending = null
  let attempt = 0
  let handshakeFailures = 0
  let denialStreak = 0
  let forceAssertion = false
  let lastInvalidateAt = 0
  let lastRefreshAt = 0
  let lastSaveAt = 0
  let outageFrom = null
  let reconnectTimer = null
  let stableTimer = null
  let seq = 0
  let verifying = false
  let relaySelf = null
  let relaySelfAt = 0
  let relaySelfTriedAt = 0
  let enricher = null
  let enricherKey = null
  // What answered the last NIP-11 probe of this outage: logged when it changes.
  let probeKey = null
  // One probe at a time, each for the outage it began in: answers out of order,
  // or after a connection came up (and maybe went again), would mislead.
  let probing = false
  let readyCount = 0
  // Until the CLI's channel list has been read once, an empty cache proves
  // nothing: "every channel live" of zero channels is not live.
  let listedOnce = false

  // Every task started without being awaited goes through this: an escaped
  // rejection would take the whole provider down.
  const task = (promise, what) => {
    Promise.resolve(promise).catch((error) => log(`${what} 出错：${error?.stack || error}`))
  }

  const later = (ms, run) => {
    const timer = setTimeout(() => {
      timers.delete(timer)
      if (stopped) return
      Promise.resolve()
        .then(run)
        .catch((error) => log(`定时任务出错：${error?.stack || error}`))
    }, Math.max(0, ms))
    timers.add(timer)
    return timer
  }
  const cancel = (timer) => {
    if (!timer) return
    clearTimeout(timer)
    timers.delete(timer)
  }

  const save = () => {
    lastSaveAt = now()
    st.known = [...channels.values()]
    try {
      writeSubscribeState(st, stateFile, nowS())
    } catch (error) {
      log(`写 subscribe.json 失败：${error?.message || error}`)
    }
  }
  const lifetime = () =>
    st.lifetime_l && nowS() - (st.lifetime_l_at || 0) < timing.lifetimeMemorySeconds ? st.lifetime_l : timing.defaultLifetimeSeconds

  const setStatus = (patch, { persist = true } = {}) => {
    const day = nowS() - 86400
    st.reconnects = st.reconnects.filter((at) => at >= day)
    Object.assign(st.status, patch, {
      pid: process.pid,
      mode,
      at: nowS(),
      member_channels: channels.size,
      live_channels: current ? current.live.size : 0,
      reconnects_24h: st.reconnects.length,
      lifetime_l: lifetime(),
    })
    // Down from whatever path: health and doctor time the outage from this.
    if (st.status.state === 'down' && !st.status.down_since) st.status.down_since = nowS()
    if (persist) save()
  }
  const remember = (set, id) => {
    set.add(id)
    if (set.size > SEEN_MAX) set.delete(set.values().next().value)
  }
  const setCovered = (ch, at) => {
    const entry = st.channels[ch] || {}
    if (!(Number(entry.covered_until) >= at)) st.channels[ch] = { ...entry, covered_until: at }
  }

  const id = () => identity()
  const me = () => id()?.agent || null

  const currentEnricher = () => {
    const who = id()
    const key = `${who?.agent}|${who?.owner}`
    if (!enricher || enricherKey !== key) {
      enricherKey = key
      enricher = createEnricher({ me: who?.agent, owner: () => id()?.owner || null, relaySelf: () => relaySelf, queryProfiles, now })
    }
    return enricher
  }

  const refreshSelf = async () => {
    if (relaySelf && now() - relaySelfAt < timing.selfTtlMs) return
    if (now() - relaySelfTriedAt < 60_000) return
    relaySelfTriedAt = now()
    const info = await fetchInfo(wsUrlOf(id().relay).replace(/^ws(s?):/, 'http$1:')).catch(() => null)
    if (info && HEX64.test(String(info.self || ''))) {
      relaySelf = info.self
      relaySelfAt = now()
    } else if (!relaySelf) {
      log('取不到 NIP-11 的 self，workflow 归属暂不生效')
    }
  }

  // A history read on `conn`: its events, and how it ended. The relay keeps
  // any REQ live until CLOSE, so a finished one is closed.
  const collect = async (conn, subId, filters, timeoutMs, { priority = false } = {}) => {
    const events = []
    collectors.set(subId, events)
    const result = await conn.link.request(subId, filters, { timeoutMs, priority })
    collectors.delete(subId)
    if (result.status === 'eose') conn.link.close(subId)
    return { status: result.status, message: result.message, events }
  }

  const queryProfiles = async (pubkeys) => {
    const conn = current
    if (!conn) return null
    seq += 1
    const { status, events } = await collect(conn, `k0-${seq}`, [{ kinds: [0], authors: pubkeys, limit: pubkeys.length * 3 }], timing.profileTimeoutMs, { priority: true })
    return status === 'eose' ? events : null
  }

  // --------------------------------------------------------------- channels

  const startFor = (ch) => {
    const covered = Number(st.channels[ch]?.covered_until) || 0
    if (covered) return Math.max(covered, nowS() - MAX_LOOKBACK_SECONDS) - OVERLAP_SECONDS
    if (st.live_until) return Math.max(st.live_until, nowS() - MAX_LOOKBACK_SECONDS) - OVERLAP_SECONDS
    return null
  }

  const markLive = () => {
    if (!current) return
    const allLive = (listedOnce || channels.size > 0) && [...channels.keys()].every((ch) => current.live.has(ch))
    if (allLive) return setStatus({ state: 'live', last_live_at: nowS(), down_since: null, partial_since: null })
    // Connected but not on every channel: timed, so a channel that never comes
    // up (or a list that never arrives) is an outage, not "connecting".
    setStatus({ state: 'connecting', partial_since: st.status.partial_since || nowS() })
  }

  const maybeCloseOutage = (conn) => {
    if (outageFrom === null || conn !== current) return
    if (![...channels.keys()].every((ch) => conn.filled.has(ch))) return
    st.outages.push({ from: outageFrom, to: nowS() })
    log(`缺口补齐：${outageFrom} → ${nowS()}`)
    outageFrom = null
    save()
  }

  const subscribeLive = async (conn, ch) => {
    const result = await conn.link.request(
      `live-${ch}`,
      [{ '#h': [ch], kinds: CONTENT_KINDS, limit: 0 }, { '#h': [ch], kinds: [7], authors: [me()], limit: 0 }],
      { timeoutMs: timing.liveTimeoutMs },
    )
    if (result.status === 'eose') {
      conn.live.add(ch)
      return true
    }
    if (result.status === 'timeout' && conn === current) later(timing.fillRetryMs[0], () => conn === current && channels.has(ch) && subscribeChannel(conn, ch))
    return false
  }

  const scheduleFillRetry = (conn, ch, since) => {
    const tries = (conn.fillTries.get(ch) || 0) + 1
    conn.fillTries.set(ch, tries)
    const wait = timing.fillRetryMs[Math.min(tries - 1, timing.fillRetryMs.length - 1)]
    later(wait, () => conn === current && conn.live.has(ch) && backfill(conn, ch, since))
  }

  // Pages back from now to `since`. Only a complete read moves the watermark:
  // a failed or truncated one leaves it for the next try, or for the poll.
  const backfill = async (conn, ch, since) => {
    const PAGE = timing.pageSize
    const startedAt = nowS()
    seq += 1
    task(collect(conn, `fill7-${ch}-${seq}`, [{ '#h': [ch], kinds: [7], authors: [me()], since, limit: PAGE }], timing.fillTimeoutMs), 'fill7')
    const ids = new Set()
    let until = null
    for (let page = 0; page < timing.maxPages; page += 1) {
      if (conn.link.ended || conn.retired) return 'gone'
      seq += 1
      const filter = { '#h': [ch], kinds: CONTENT_KINDS, since, limit: PAGE, ...(until === null ? {} : { until }) }
      const { status, message, events } = await collect(conn, `fill-${ch}-${seq}`, [filter], timing.fillTimeoutMs)
      if (status !== 'eose') {
        if (status !== 'gone') {
          log(`fill failed ${short(ch)} ${status}${message ? ` ${message}` : ''}`)
          scheduleFillRetry(conn, ch, since)
        }
        return 'failed'
      }
      const fresh = events.filter((event) => !ids.has(event?.id))
      for (const event of events) ids.add(event?.id)
      if (events.length < PAGE) {
        conn.fillTries.delete(ch)
        setCovered(ch, startedAt)
        conn.filled.add(ch)
        log(`fill done ${short(ch)} ${ids.size} 条（自 ${since}）`)
        save()
        maybeCloseOutage(conn)
        return 'done'
      }
      if (fresh.length === 0) break
      until = Math.min(...events.map((event) => Number(event?.created_at) || 0))
    }
    // The newest pages are in hand and live covers the rest: carry on from
    // here, and leave the gap before the oldest page to the poll — on record,
    // so doctor knows what the poll recovers there is no miss of ours.
    const oldest = until ?? startedAt
    log(`fill truncated ${short(ch)}：超过 ${PAGE * timing.maxPages} 条，${since}–${oldest} 这段交给补拉，水位从现在接着走`)
    st.outages.push({ from: since, to: oldest, channel: ch, truncated: true })
    conn.fillTries.delete(ch)
    setCovered(ch, startedAt)
    conn.filled.add(ch)
    save()
    maybeCloseOutage(conn)
    return 'truncated'
  }

  // Live first, then the backfill: no gap between them, and the overlap is
  // deduplicated. since === null is the very first run: nothing to replay.
  const subscribeChannel = async (conn, ch, since = startFor(ch)) => {
    if (!(await subscribeLive(conn, ch))) return
    markLive()
    if (since === null) {
      setCovered(ch, nowS())
      conn.filled.add(ch)
      save()
      maybeCloseOutage(conn)
      return
    }
    await backfill(conn, ch, since)
  }

  const dropChannel = (ch, why) => {
    if (!channels.delete(ch)) return
    viaNotice.delete(ch)
    for (const conn of links.values()) {
      conn.link.close(`live-${ch}`)
      conn.live.delete(ch)
      conn.filled.delete(ch)
    }
    log(`不再订阅 ${short(ch)}：${why}`)
    setStatus({})
    markLive()
  }

  const relist = async () => {
    const listed = await listChannels()
    if (stopped) return
    if (!listed.ok) {
      log(`列频道失败：${listed.message}`)
      return
    }
    listedOnce = true
    const fresh = new Map(listed.channels.map((channel) => [channel.id, channel]))
    for (const [ch, channel] of fresh) {
      const known = channels.get(ch)
      channels.set(ch, { ...known, ...channel, type: channel.type || known?.type || null })
      if (!known) {
        log(`发现频道 ${short(ch)} ${channel.name || ''}`)
        if (current) task(subscribeChannel(current, ch), 'subscribe')
      }
    }
    for (const ch of [...channels.keys()]) {
      if (fresh.has(ch)) continue
      if (now() - (viaNotice.get(ch) || 0) < NOTICE_GRACE_MS) continue
      dropChannel(ch, '已不是成员（或已归档）')
    }
    setStatus({})
    markLive()
  }

  const subscribeMembers = async (conn) => {
    const result = await conn.link.request('members', [{ '#p': [me()], kinds: [44100, 44101], limit: 0 }], { timeoutMs: timing.liveTimeoutMs })
    if (result.status === 'timeout' && conn === current) later(timing.fillRetryMs[0], () => conn === current && subscribeMembers(conn))
  }

  const onMembership = (event) => {
    if (event?.kind !== 44100 && event?.kind !== 44101) return
    if (!signatureValid(event) || (relaySelf && event.pubkey !== relaySelf)) return
    const ch = String(tagValue(event, 'h') || '').toLowerCase()
    if (!/^[0-9a-f-]{36}$/.test(ch)) return
    if (event.kind === 44101) return dropChannel(ch, '被移出频道')
    if (channels.has(ch)) return
    const type = tagValue(event, 't')
    channels.set(ch, { id: ch, name: '', type: typeof type === 'string' ? type.toLowerCase() : null })
    viaNotice.set(ch, now())
    log(`加入频道 ${short(ch)}（${type || '类型未知'}）`)
    save()
    // No replay from before we joined, as buzz-acp.
    if (current) task(subscribeChannel(current, ch, event.created_at), 'subscribe')
    later(5000, relist)
  }

  // ------------------------------------------------------------- events in

  const onOwn = (event, ch) => {
    if (ownSeen.has(event.id)) return
    remember(ownSeen, event.id)
    if (mode !== 'subscribe' || !signatureValid(event)) return
    try {
      receipts?.onOwnEvent(event, ch)
    } catch (error) {
      log(`回执处理出错：${error?.stack || error}`)
    }
  }

  const processEvent = async ({ event, ch, backfilled }) => {
    if (!signatureValid(event)) {
      log(`dropped ${short(event.id)} ch=${short(ch)} 签名不对`)
      return
    }
    await refreshSelf()
    const enriched = await currentEnricher().enrich(event)
    const channel = channels.get(ch)
    const item = {
      channel: { id: ch, name: channel?.name || null, type: channel?.type || null },
      raw: event,
      effectiveAuthor: enriched.effectiveAuthor,
      isSibling: enriched.isSibling,
      authorLabel: enriched.authorLabel,
      labels: enriched.labels,
      backfilled,
    }
    if (mode === 'shadow') {
      shadowLog({ id: event.id, verdict: opts.shadowVerdict?.(item) || 'pass', ready_ms: now() })
      return
    }
    intake?.push(item)
  }

  // One at a time, yielding every few: a backfill of hundreds must not keep the
  // provider from answering the CLI.
  const pumpVerify = async () => {
    if (verifying) return
    verifying = true
    let count = 0
    try {
      while (verifyQueue.length > 0 && !stopped) {
        const item = verifyQueue.shift()
        count += 1
        if (count % timing.yieldEvery === 0) await new Promise((resolve) => setImmediate(resolve))
        try {
          await processEvent(item)
        } catch (error) {
          log(`处理 ${short(item.event?.id)} 出错：${error?.stack || error}`)
        }
      }
    } finally {
      verifying = false
    }
  }

  const onFrameEvent = (link, subId, event) => {
    const conn = links.get(link)
    if (!conn || !event || typeof event !== 'object') return
    collectors.get(subId)?.push(event)
    if (subId === 'members') return onMembership(event)
    const ch = channelOfSub(subId)
    if (!ch || !HEX64.test(String(event.id)) || !HEX64.test(String(event.pubkey))) return
    const own = event.pubkey === me()
    if (mode === 'shadow') {
      shadowLog({
        id: event.id,
        ch,
        kind: event.kind,
        created_at: event.created_at,
        recv_ms: now(),
        sub: subId.startsWith('live-') ? 'live' : 'fill',
        ...(own ? { own: true } : {}),
        ...(event.kind === 7 ? { target: (event.tags || []).filter((tag) => tag?.[0] === 'e').at(-1)?.[1] || null, emoji: event.content } : {}),
      })
    }
    if (event.kind === 7) {
      if (own) onOwn(event, ch)
      return
    }
    if (!CONTENT.has(event.kind) || tagValue(event, 'h') !== ch) return
    if (own) return onOwn(event, ch)
    if (seen.has(event.id)) return
    remember(seen, event.id)
    if (mode === 'subscribe') {
      try {
        if (isClaimed(event.id)) return
      } catch {
        return
      }
    }
    verifyQueue.push({ event, ch, backfilled: subId.startsWith('fill') })
    task(pumpVerify(), 'verify')
  }

  const onSubClosed = (link, subId, message) => {
    const conn = links.get(link)
    if (!conn || conn.retired || conn.link.ended) return
    if (subId === 'members') {
      if (conn === current) later(timing.fillRetryMs[0], () => conn === current && subscribeMembers(conn))
      return
    }
    if (!subId.startsWith('live-')) return
    const ch = subId.slice('live-'.length)
    conn.live.delete(ch)
    conn.filled.delete(ch)
    log(`closed ${short(ch)} ${message}`)
    if (/^restricted: (channel access revoked|not a channel member)/.test(message)) return dropChannel(ch, message)
    const retry = /^rate-limited:.*retry in (\d+)s/.exec(message)
    const wait = retry ? Number(retry[1]) * 1000 * (1 + Math.random() * 0.2) : timing.fillRetryMs[0]
    markLive()
    later(wait, () => conn === current && channels.has(ch) && subscribeChannel(conn, ch))
  }

  const onHeartbeat = (link, sentAtMs) => {
    const conn = links.get(link)
    if (!conn || conn !== current) return
    const at = Math.floor(sentAtMs / 1000)
    st.live_until = Math.max(st.live_until, at)
    for (const ch of conn.filled) if (conn.live.has(ch)) setCovered(ch, at)
    const who = id()
    if (who && !who.problem && `${who.agent}|${wsUrlOf(who.relay)}` !== conn.idKey) {
      log('身份或 relay 变了，重连')
      conn.link.shutdown(1000, 'identity changed')
      return
    }
    setStatus({ last_live_at: at }, { persist: now() - lastSaveAt >= timing.saveEveryMs })
  }

  // ------------------------------------------------------------- connection

  const nextBackoff = () => {
    const base = Math.min(timing.backoffCapMs, timing.backoffBaseMs * 2 ** attempt)
    attempt += 1
    return base * (0.8 + Math.random() * 0.4)
  }
  const schedule = (ms) => {
    cancel(reconnectTimer)
    reconnectTimer = later(ms, () => connect())
  }
  const maybeInvalidate = (assertion) => {
    if (!assertion || now() - lastInvalidateAt < timing.invalidateGapMs) return
    lastInvalidateAt = now()
    assertions.invalidate(assertion.assertion)
    log('作废手上的断言，下次重铸')
  }
  const maybeRefresh = () => {
    if (now() - lastRefreshAt < timing.refreshGapMs) return
    lastRefreshAt = now()
    task(assertions.refreshInfo(), 'refreshInfo')
  }
  // What a NIP-11 probe says about failing handshakes: a key (one log line per
  // key per outage) and a verdict on the assertion.
  const probeVerdict = (probe) => {
    if (probe.status === null) return { key: 'offline', text: '像是断网；断言不动' }
    if (!probe.info) return { key: `http ${probe.status} ${probe.server}${probe.unavailable ? ' nip-fi-unavailable' : ''}`, text: 'HTTP 有回应但不是 NIP-11，不是断网；断言不动' }
    if (probe.info.requires_nip_fi === true) return { key: 'required', text: '社区要求 NIP-FI，可能是断言被拒' }
    return { key: 'not-required', text: '社区不要求 NIP-FI，不是断言的事；断言不动' }
  }

  // Handshakes failing may be a refused assertion only where the relay's NIP-11
  // says NIP-FI is required (its requires_nip_fi covers the rollout cohort);
  // elsewhere the relay just records one. Anything else answering (Cloudflare,
  // a draining relay, NIP-FI unavailable) or nothing at all is not the
  // assertion's doing either: dropping a good one would only make the CLI wait
  // for a mint that cannot help.
  const onHandshakeFailures = async (attemptInfo) => {
    if (probing) return
    probing = true
    const outage = readyCount
    let probe
    try {
      probe = await opts.probeInfo(wsUrlOf(id().relay).replace(/^ws(s?):/, 'http$1:'))
    } catch (error) {
      probe = { status: null, server: null, info: null, line: `请求失败：${error?.message || error}` }
    } finally {
      probing = false
    }
    if (stopped || outage !== readyCount) return
    const verdict = probeVerdict(probe)
    if (verdict.key !== probeKey) {
      probeKey = verdict.key
      log(`连续握手失败，NIP-11：${probe.line}；${verdict.text}`)
    }
    if (verdict.key !== 'required') return
    if (attemptInfo.assertion) return maybeInvalidate(attemptInfo.assertion)
    if (attemptInfo.required !== true) {
      forceAssertion = true
      maybeRefresh()
    }
  }
  const minRemaining = (lifetime) => Math.min(1800, lifetime / 2)

  // Ahead of the deadline by 300 s, or a quarter of the connection's span when
  // that is shorter, and never sooner than a minute from now.
  const scheduleRotation = (conn) => {
    if (!conn.assertion || conn.required !== true) return
    const connectedAt = Math.floor(conn.connectedAt / 1000)
    conn.plannedEnd = Math.min(conn.assertion.expiresAt, connectedAt + lifetime())
    const ahead = Math.min(timing.rotateAheadSeconds, Math.floor((conn.plannedEnd - connectedAt) / 4))
    const at = Math.max(nowS() + timing.minRotateGapSeconds, conn.plannedEnd - ahead)
    conn.rotateTimer = later((at - nowS()) * 1000, () => rotate(conn))
    setStatus({ next_rotation_at: at })
  }

  const rotate = (conn) => {
    if (conn !== current || pending) return
    log('rotate：到期前换连接')
    task(connect({ rotation: true }), 'rotate')
  }

  // How a link ended. A link that never authenticated is marked, so the
  // report tells failed attempts from drops of a connection that was up.
  const describe = (info) => {
    if (info.authRejected) return `auth rejected ${info.authRejected}`
    if (info.heartbeat) return 'heartbeat'
    const how = `${info.code}${info.reason ? ` ${info.reason}` : ''}`
    if (!info.opened) return `${how}（握手没成）`
    return info.authed ? how : `${how}（没认证上）`
  }

  const onLinkEnd = (link, info, attemptInfo) => {
    const conn = links.get(link)
    links.delete(link)
    if (pending?.link === link) pending = null
    if (stopped || conn?.retired) return
    if (conn) cancel(conn.rotateTimer)
    const wasCurrent = Boolean(conn) && conn === current
    if (!info.opened) handshakeFailures += 1
    if (attemptInfo.rotation && !wasCurrent) {
      if (current) {
        log(`rotate 失败：${describe(info)}，旧连接继续用`)
        current.rotateTimer = later(timing.rotateRetryMs, () => rotate(current))
        setStatus({ next_rotation_at: nowS() + Math.ceil(timing.rotateRetryMs / 1000) })
        return
      }
      log(`rotate 失败：${describe(info)}，旧连接也已断开`)
    }
    if (wasCurrent) {
      current = null
      cancel(stableTimer)
      outageFrom = outageFrom ?? (st.live_until || nowS())
      st.reconnects.push(nowS())
    }
    log(`lost ${describe(info)}`)
    setStatus({ state: 'down', down_since: st.status.state === 'down' ? st.status.down_since : nowS(), last_end: { code: info.code, reason: info.reason, at: nowS(), heartbeat: info.heartbeat } })

    if (info.authRejected) {
      setStatus({ auth_rejected: info.authRejected })
      return schedule(/^(restricted|blocked):/.test(info.authRejected) ? timing.policyBackoffMs : nextBackoff())
    }
    if (info.code === 1008) {
      if (info.reason === 'community authentication upgraded') {
        forceAssertion = true
        lastRefreshAt = now()
        task(assertions.refreshInfo(), 'refreshInfo')
        return schedule(0)
      }
      if (info.reason === 'authorization denied') {
        // A connection that lasted counts as its deadline; one ended at once
        // is a refusal, and two in a row back off.
        if (info.authed && info.durationMs >= timing.denialMinLifeMs) {
          denialStreak = 1
          const lived = Math.floor(info.durationMs / 1000)
          // Learned only from an assertion minted just before connecting: with
          // an older one the deadline may have been its age, not the
          // connection's lifetime.
          const fresh = attemptInfo.assertion && attemptInfo.assertion.issuedAt >= Math.floor((conn?.connectedAt ?? 0) / 1000) - 300
          if (conn?.plannedEnd && conn.plannedEnd - nowS() > 60 && fresh) {
            st.lifetime_l = Math.max(timing.minLifetimeSeconds, lived)
            st.lifetime_l_at = nowS()
            log(`relay 比计划早断开，实际 ${lived}s，L 改为 ${st.lifetime_l}s（一天后忘掉）`)
            save()
          }
          if (attemptInfo.assertion && attemptInfo.assertion.expiresAt - nowS() > timing.rotateAheadSeconds) maybeInvalidate(attemptInfo.assertion)
          return schedule(0)
        }
        denialStreak += 1
        if (denialStreak >= 2) {
          setStatus({ policy_failure: `1008 ${info.reason}` })
          return schedule(timing.policyBackoffMs)
        }
        return schedule(0)
      }
      setStatus({ policy_failure: `1008 ${info.reason}` })
      return schedule(timing.policyBackoffMs)
    }
    if (!info.opened && handshakeFailures >= 2) task(onHandshakeFailures(attemptInfo), 'handshake')
    if ((info.code === 1012 || info.code === 1001) && attempt === 0) {
      attempt = 1
      return schedule(Math.random() * timing.restartJitterMs)
    }
    schedule(nextBackoff())
  }

  const onReady = async (link, attemptInfo) => {
    const conn = { link, ...attemptInfo, connectedAt: now(), live: new Set(), filled: new Set(), fillTries: new Map(), rotateTimer: null, plannedEnd: null }
    links.set(link, conn)
    handshakeFailures = 0
    probeKey = null
    readyCount += 1
    forceAssertion = false
    if (attemptInfo.assertion) setStatus({ auth_rejected: null, policy_failure: null }, { persist: false })
    if (attemptInfo.rotation) {
      task(subscribeMembers(conn), 'members')
      await Promise.all([...channels.keys()].map((ch) => subscribeLive(conn, ch)))
      // It died while subscribing: its own end already kept the old one (or
      // scheduled a reconnect). Taking it over now would leave no live link.
      if (stopped || conn.link.ended || !links.has(link)) return
      const old = current
      current = conn
      // A reconnect queued when the old one died is this connection now.
      cancel(reconnectTimer)
      if (old && old !== conn) {
        old.retired = true
        cancel(old.rotateTimer)
        old.link.shutdown(1000, 'rotate')
      }
      log(`rotate 完成，${conn.live.size} 个频道`)
      markLive()
      for (const ch of conn.live) task(backfill(conn, ch, startFor(ch) ?? nowS() - OVERLAP_SECONDS), 'fill')
      // Channels that arrived during the swap were subscribed on the old link.
      for (const ch of channels.keys()) if (!conn.live.has(ch)) task(subscribeChannel(conn, ch, startFor(ch) ?? nowS() - OVERLAP_SECONDS), 'subscribe')
      scheduleRotation(conn)
      return
    }
    // A link that is already current (a rotation that won a race with this
    // reconnect) is superseded, not left running beside this one.
    if (current && current !== conn) {
      current.retired = true
      cancel(current.rotateTimer)
      current.link.shutdown(1000, 'superseded')
    }
    current = conn
    log(`authenticated${attemptInfo.assertion ? '（带断言）' : ''}，${channels.size} 个频道`)
    setStatus({ state: 'connecting', connected_at: nowS(), auth_rejected: null, policy_failure: null })
    stableTimer = later(timing.stableMs, () => {
      attempt = 0
      denialStreak = 0
    })
    task(refreshSelf(), 'self')
    task(subscribeMembers(conn), 'members')
    for (const ch of [...channels.keys()]) task(subscribeChannel(conn, ch), 'subscribe')
    markLive()
    scheduleRotation(conn)
    task(relist(), 'relist')
  }

  const connect = async ({ rotation = false } = {}) => {
    if (stopped || (!rotation && (pending || current))) return
    const who = id()
    if (!who || who.problem) {
      log(`身份不可用：${who?.problem || '未知'}`)
      setStatus({ state: 'down', reason: 'identity' })
      return schedule(timing.policyBackoffMs)
    }
    const wsUrl = wsUrlOf(who.relay)
    pending = { link: null }
    const required = await Promise.resolve(assertions.required()).catch(() => null)
    let assertion = null
    if (required === true || forceAssertion) {
      assertion = await Promise.resolve(
        assertions.assertionFor({ minRemaining, waitMs: required === true ? undefined : timing.forcedAssertionWaitMs }),
      ).catch(() => null)
      if (!assertion && required === true) {
        pending = null
        log('社区要求 NIP-FI，但拿不到断言，稍后再试')
        if (rotation && current) {
          current.rotateTimer = later(timing.rotateRetryMs, () => rotate(current))
          return
        }
        setStatus({ state: 'down', reason: 'no-assertion' })
        return schedule(nextBackoff())
      }
    } else {
      assertion = assertions.current() || null
    }
    if (stopped) return
    const attemptInfo = { assertion, required, rotation, idKey: `${who.agent}|${wsUrl}` }
    let authTag = null
    try {
      authTag = JSON.parse(who.attestation)
    } catch {
      authTag = null
    }
    const link = openLink({
      ...timing.link,
      url: wsUrl,
      relayTag: wsUrl,
      privateKey: who.privateKey,
      authTag,
      headers: assertion ? { 'Nostr-Federated-Identity': `Bearer ${assertion.assertion}` } : {},
      log: (line) => log(`link: ${line}`),
      onEvent: (subId, event) => onFrameEvent(link, subId, event),
      onClosed: (subId, message) => onSubClosed(link, subId, message),
      onHeartbeat: (sentAt) => onHeartbeat(link, sentAt),
      onEnd: (info) => onLinkEnd(link, info, attemptInfo),
    })
    pending = { link }
    try {
      await link.ready
    } catch {
      return
    }
    if (pending?.link === link) pending = null
    if (stopped) return link.shutdown()
    await onReady(link, attemptInfo)
  }

  // The time since it was last seen healthy (a restart, a stop, the breaker)
  // is a gap like any outage: on record until every channel is backfilled. The
  // very first run replays nothing, so its gap runs from now until every
  // channel is live.
  outageFrom = st.live_until > 0 ? st.live_until : nowS()
  // Started from the cached channel list; the CLI's answer adjusts it.
  setStatus({ state: 'connecting', started_at: nowS(), auth_rejected: null, policy_failure: null, partial_since: null })
  log(`started（${mode}），缓存里 ${channels.size} 个频道`)
  task(connect(), 'connect')
  const relistTimer = setInterval(() => {
    if (!stopped && current) task(relist(), 'relist')
  }, timing.relistMs)

  return {
    // For the receipts' typing: on the live connection, or not at all.
    sendEvent: async (event) => {
      const conn = current
      if (!conn || conn.link.ended || conn.link.state !== 'ready') return { ok: false, offline: true }
      return conn.link.publish(event)
    },
    channels: () => channels,
    status: () => ({ ...st.status }),
    stop: () => {
      stopped = true
      clearInterval(relistTimer)
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
      for (const conn of links.values()) {
        conn.retired = true
        conn.link.shutdown(1000, 'stop')
      }
      pending?.link?.shutdown(1000, 'stop')
      setStatus({ state: 'stopped' })
    },
  }
}
