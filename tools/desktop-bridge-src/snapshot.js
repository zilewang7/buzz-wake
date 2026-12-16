import { HEX64, HIDDEN_POLL_MS, POLL_MS } from './constants.js'
import { hostOf, nowSeconds, span, t } from './format.js'

// buzz-wake's state, read from `buzzwake desktop snapshot`.

export const parseSnapshot = (text) => {
  if (typeof text !== 'string' || !text.trim()) return null
  try {
    const data = JSON.parse(text)
    if (!data || data.version !== 1) return null
    if (!Array.isArray(data.profiles) && typeof data.error !== 'string') return null
    return { ...data, profiles: Array.isArray(data.profiles) ? data.profiles : [] }
  } catch {
    return null
  }
}

// The agents buzz-wake runs on this machine, as write targets.
export const targetsOf = (snapshot) =>
  (snapshot?.profiles || [])
    .filter((profile) => profile && !profile.error && HEX64.test(profile.agent || ''))
    .map((profile) => ({
      agent: profile.agent,
      owner: HEX64.test(profile.owner || '') ? profile.owner : null,
      host: hostOf(profile.relay),
      slug: profile.slug,
    }))

export const profileFor = (snapshot, pubkey) => (snapshot?.profiles || []).find((profile) => profile?.agent === pubkey) || null

const allTargets = (profile) => [...(profile.channels || []).flatMap((channel) => channel.to || []), ...(profile.default_route?.to || [])]

// The session working longest, if any.
export const workingOf = (profile) => {
  let found = null
  for (const target of allTargets(profile))
    if (target.working_since && (!found || target.working_since < found.working_since)) found = target
  return found
}

// One verdict for the agent: a tone, a code for its words and their values.
export const statusOf = (profile) => {
  if (!profile || profile.error) return { tone: 'unknown', code: 'unknown' }
  const delivering = profile.intake === 'subscribe' ? profile.provider?.running : profile.sidecar?.running
  if (!delivering) return { tone: 'bad', code: 'down' }
  const sub = profile.subscription
  if (profile.intake === 'subscribe' && sub) {
    if (sub.problem) return { tone: 'warn', code: 'broken' }
    if (sub.stale || sub.state !== 'live') return { tone: 'warn', code: 'connecting' }
    if (sub.live < sub.members) return { tone: 'warn', code: 'partial', params: { live: sub.live, members: sub.members } }
  }
  const working = workingOf(profile)
  if (working) return { tone: 'ok', code: 'working', target: working }
  if (profile.intake !== 'subscribe') return { tone: 'ok', code: 'online-acp' }
  return { tone: 'ok', code: 'online', params: { live: sub?.live ?? 0, members: sub?.members ?? 0 } }
}

// Status words for an agent, given what the last read found.
export const describeStatus = (lang, read, pubkey, now) => {
  if (!read.snapshot || read.snapshot.error) return { tone: 'unknown', title: t(lang, 'status.unknown'), detail: t(lang, 'status.unknown.detail') }
  const profile = profileFor(read.snapshot, pubkey)
  if (!profile) return { tone: 'unknown', title: t(lang, 'status.elsewhere'), detail: t(lang, 'status.elsewhere.detail') }
  const status = statusOf(profile)
  if (status.code === 'working') {
    const since = status.target.working_since
    return {
      tone: status.tone,
      title: t(lang, 'status.working', { time: span(lang, now - since) }),
      detail: t(lang, 'status.working.detail', { session: status.target.session, cwd: status.target.cwd || '~' }),
    }
  }
  return { tone: status.tone, title: t(lang, `status.${status.code}`), detail: t(lang, `status.${status.code}.detail`, status.params) }
}

// Re-reads the snapshot while anything watches it, at most one read at a time.
// A failed read keeps the last good one, so the page says how old it is.
export const createSnapshotStore = (run, { interval = POLL_MS, hiddenInterval = HIDDEN_POLL_MS, visible = () => true, now = nowSeconds } = {}) => {
  let state = { snapshot: undefined, at: 0, failedAt: 0, loading: false }
  const listeners = new Set()
  let timer = null
  let inflight = null
  const set = (next) => {
    state = { ...state, ...next }
    for (const listener of listeners) listener()
  }
  const refresh = () => {
    if (inflight) return inflight
    set({ loading: true })
    inflight = (async () => {
      let text = null
      try {
        text = await run()
      } catch {
        text = null
      }
      const snapshot = parseSnapshot(text)
      if (snapshot) set({ snapshot, at: now(), failedAt: 0, loading: false })
      else set({ snapshot: state.snapshot ?? null, failedAt: now(), loading: false })
      inflight = null
    })()
    return inflight
  }
  // Every tick while visible; while hidden, once the last try is
  // `hiddenInterval` old.
  const tick = () => {
    if (visible() || now() - Math.max(state.at, state.failedAt) >= hiddenInterval / 1000) void refresh()
  }
  return {
    get: () => state,
    refresh,
    subscribe(listener) {
      listeners.add(listener)
      if (listeners.size === 1) {
        if (!state.at || now() - state.at > interval / 1000) void refresh()
        timer = setInterval(tick, interval)
      }
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0 && timer) {
          clearInterval(timer)
          timer = null
        }
      }
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = null
      listeners.clear()
    },
  }
}
