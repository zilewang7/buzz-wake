// What `buzzwake desktop snapshot` prints for the Buzz Desktop plugin in
// tools/desktop-bridge: for each profile on this machine, its agent, how
// messages reach it, which sessions they wake, and anything that needs a fix.
//
// Read from local files only: no network, no buzz CLI. Never prints a secret
// (keys, tokens, env values other than the relay URL and the owner's pubkey)
// or message text. The plugin shows only what is here.

import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ownerFromAuthTag, respondMode, peerKeys } from './author-gate.mjs'
import { loadConfig } from './config.mjs'
import { readGrant, grantExpiry, readStatus } from './fi-store.mjs'
import { gitBranch } from './git-branch.mjs'
import { intakeMode, loadInstall, readEnvFile, toWebsocketUrl } from './install-info.mjs'
import { fileRevision } from './json-file.mjs'
import { lastPrompts } from './last-prompt.mjs'
import { paths } from './paths.mjs'
import { ACT_VERSION } from './act/protocol.mjs'
import { pollFailing } from './mention-poll.mjs'
import { listProfiles } from './profiles.mjs'
import { providerPid } from './provider-service.mjs'
import { resolveSelector } from './router.mjs'
import { allSessions, countPending, transcriptPath } from './sessions.mjs'
import { accessOf, memberChannelsOf, routingOf } from './snapshot-config.mjs'
import { readSubscribeState } from './subscribe-state.mjs'
import { providerOutdated } from './cmd/doctor.mjs'
import { serviceRunning } from './cmd/service.mjs'
import { readJson } from './util.mjs'

export const SNAPSHOT_VERSION = 1
const HEX64 = /^[0-9a-f]{64}$/
const DAY_SECONDS = 86400
// A queued message older than this is stuck rather than on its way.
const STUCK_PENDING_SECONDS = 600
// A grant this close to lapsing, with its last renewal failed, needs a login.
const GRANT_WARN_SECONDS = 2 * DAY_SECONDS
// The manager lists live sessions and closed ones used this recently, this many at most.
const LIST_DAYS = 30
const LIST_MAX = 50
// Other profiles are read by a child process: their files sit behind their own
// BUZZWAKE_HOME, which this process fixed at startup.
const CHILD_TIMEOUT_MS = 1500

const home = homedir()
const tilde = (path) => (typeof path === 'string' && path.startsWith(home) ? `~${path.slice(home.length)}` : path || null)

const mtimeSeconds = (file) => {
  try {
    return Math.floor(statSync(file).mtimeMs / 1000)
  } catch {
    return null
  }
}

const readNumber = (file) => {
  try {
    return Number(readFileSync(file, 'utf8')) || null
  } catch {
    return null
  }
}

// The relay as a wss:// URL without a trailing slash; null when unusable.
export const relayOf = (raw) => {
  const url = toWebsocketUrl(String(raw || '').trim())
  if (!/^wss?:\/\//.test(url)) return null
  return url.replace(/\/+$/, '')
}

const commitOf = (root) => {
  if (!root) return null
  const result = spawnSync('git', ['-C', root, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8', timeout: 1000 })
  const commit = result.status === 0 ? result.stdout.trim() : ''
  return /^[0-9a-f]{4,40}$/.test(commit) ? commit : null
}

// When the session's current turn started, or null while it waits for a prompt.
// The UserPromptSubmit hook touches turn-active; Stop writes the idle time.
export const workingSince = (session, { turnActive, idleMs }) => {
  if (session.state !== 'live' || !turnActive) return null
  if (idleMs && idleMs >= turnActive * 1000) return null
  return turnActive
}

// When the oldest message still queued for the session arrived there.
const oldestPending = (sessionId) => {
  const dir = paths.sessionPending(sessionId)
  let names = []
  try {
    names = readdirSync(dir).filter((name) => name.endsWith('.json'))
  } catch {
    return null
  }
  const times = names.map((name) => mtimeSeconds(join(dir, name))).filter(Boolean)
  return times.length > 0 ? Math.min(...times) : null
}

const workingSinceOf = (session) =>
  workingSince(session, { turnActive: mtimeSeconds(paths.sessionTurnActive(session.session_id)), idleMs: readNumber(join(paths.receiptsIdle, session.session_id)) })

const describeTarget = (session) => ({
  session: session.session_id.slice(0, 8),
  label: session.label || null,
  cwd: tilde(session.cwd),
  state: session.state,
  working_since: workingSinceOf(session),
  pending: countPending(session.session_id),
  oldest_pending_at: oldestPending(session.session_id),
})

const transcriptOf = (session) => session.transcript || transcriptPath(session.cwd, session.session_id)

// Every session the manager's pickers and list show, newest first: allSessions()
// is already sorted by lastActiveAt, the order newest picks from.
const sessionListOf = (sessions, now) => {
  const listed = sessions
    .filter((session) => session.state === 'live' || (session.state === 'dormant' && session.last_active_at >= now - LIST_DAYS * DAY_SECONDS))
    .slice(0, LIST_MAX)
  const prompts = lastPrompts(listed.map(transcriptOf), paths.lastPromptCache)
  return listed.map((session) => ({
    id: session.session_id,
    cwd: tilde(session.cwd),
    branch: gitBranch(session.cwd),
    state: session.state,
    last_active_at: session.last_active_at,
    working_since: workingSinceOf(session),
    pending: session.pending,
    oldest_pending_at: oldestPending(session.session_id),
    label: session.label || null,
    last_prompt: prompts.get(transcriptOf(session)) ?? null,
  }))
}

const receiptsIn24h = (now) => {
  const state = readJson(paths.receiptsState, null) || {}
  const events = Object.values(state.events || {})
  const since = (now - DAY_SECONDS) * 1000
  return {
    added: events.filter((event) => event?.reacted_at >= since).length,
    removed: events.filter((event) => event?.removed_at >= since).length,
    failed: events.filter((event) => event?.failed_at >= since).length,
  }
}

// Connection outages closed in the last day. Truncated backfills (a channel
// that had more than a fill could page through) are not outages.
const outagesIn24h = (outages, now) => {
  const recent = outages.filter((window) => window && !window.truncated && Number(window.to) >= now - DAY_SECONDS)
  return { count: recent.length, longest_s: Math.max(0, ...recent.map((window) => Number(window.to) - Number(window.from) || 0)) }
}

const subscriptionOf = ({ status, outages }, pid, now) => {
  if (!status || !status.state) return null
  const problem = status.auth_rejected
    ? 'auth-rejected'
    : status.state === 'disabled'
      ? status.reason === 'load'
        ? 'load-failed'
        : 'crash-breaker'
      : status.policy_failure
        ? 'policy'
        : null
  return {
    state: status.state,
    live: Number(status.live_channels) || 0,
    members: Number(status.member_channels) || 0,
    last_live_at: Number(status.last_live_at) || null,
    reconnects_24h: Number(status.reconnects_24h) || 0,
    retry_at: Number(status.retry_at) || null,
    // Written by an earlier provider process, so possibly out of date.
    stale: Boolean(pid) && status.pid !== pid,
    problem,
    outages_24h: outagesIn24h(outages, now),
  }
}

const backfillOf = (state, now) => {
  const error = state.last_error && typeof state.last_error === 'object' ? state.last_error : null
  const recovered = Array.isArray(state.recovered) ? state.recovered : []
  return {
    last_ok_at: Number(state.last_ok_at) || null,
    error_at: error ? Number(error.at) || null : null,
    failing: pollFailing({ last_error: error, last_ok_at: state.last_ok_at, failures: state.failures }, now),
    recovered_24h: recovered.filter((entry) => entry?.delivered === true && entry.at >= now - DAY_SECONDS).length,
  }
}

const faOf = (now) => {
  const grant = readGrant()
  const status = readStatus()
  return {
    grant: Boolean(grant),
    grant_expires_at: grant ? grantExpiry(grant) : null,
    session_expires_at: Number.isInteger(grant?.session_expires_at) ? grant.session_expires_at : null,
    requires_nip_fi: status.requires_nip_fi === true ? true : status.requires_nip_fi === false ? false : null,
    needs_login: Boolean(status.needs_login),
    last_mint_at: Number(status.last_mint_at) || null,
    mint_failed: Boolean(status.last_mint_error),
    last_renew_at: Number(status.last_renew_at) || null,
    renew_failed: Boolean(status.last_renew_error),
    expiring: Boolean(grant) && grantExpiry(grant) !== null && grantExpiry(grant) - now < GRANT_WARN_SECONDS,
  }
}

// Each rule's channel, who it wakes now and what happens when they are closed.
const channelsOf = (config, sessions, names) =>
  config.rules
    .filter((rule) => rule && typeof rule.channel === 'string' && rule.channel !== '*')
    .map((rule) => {
      const selectors = (Array.isArray(rule.to) ? rule.to : []).filter((selector) => typeof selector === 'string')
      const id = rule.channel.trim().toLowerCase()
      return {
        id,
        name: names[id] || null,
        selectors: selectors.map((selector) => (selector.startsWith('session:') ? `session:${selector.slice(8, 16)}` : selector)),
        from: typeof rule.from === 'string' ? rule.from.slice(0, 8) : null,
        resume: rule.resume?.mode || config.resume_defaults.mode,
        to: selectors.flatMap((selector) => resolveSelector(selector, sessions)).map(describeTarget),
      }
    })

const warningsOf = (profile, now) => {
  const warnings = []
  const add = (code, fix, params = {}) => warnings.push({ code, fix, params })
  const subscribing = profile.intake !== 'acp'
  if (subscribing && !profile.provider.running) add('provider-down', 'buzzwake restart')
  if (profile.intake !== 'subscribe' && !profile.sidecar.running) add('sidecar-down', 'buzzwake restart')
  const problem = profile.subscription?.problem
  if (subscribing && profile.provider.running && problem) add(`subscription-${problem}`, 'buzzwake logs --subscriber')
  if (subscribing && profile.provider.outdated) add('provider-outdated', 'buzzwake restart')
  if (profile.fa.needs_login) add('fa-login', 'buzzwake fi login')
  else if (profile.fa.requires_nip_fi && profile.fa.expiring && profile.fa.renew_failed) add('fa-expiring', 'buzzwake fi login')
  for (const channel of profile.channels)
    for (const selector of channel.selectors)
      if (selector.startsWith('label:') && channel.to.length === 0)
        add('label-unclaimed', `buzzwake bind --label ${selector.slice(6)}`, { label: selector.slice(6), channel: channel.name || channel.id.slice(0, 8) })
  const stuck = profile.targets.filter((target) => target.oldest_pending_at && now - target.oldest_pending_at > STUCK_PENDING_SECONDS)
  if (stuck.length > 0) add('pending-stuck', 'buzzwake sessions', { count: stuck.reduce((sum, target) => sum + target.pending, 0) })
  if (profile.backfill.failing) add('backfill-failing', 'buzzwake logs --router')
  return warnings
}

// How bad each warning is, and the act request that fixes it: the
// manager draws a button for an action, a sentence for null.
const HEALTH = {
  'provider-down': ['bad', { op: 'services.restart' }],
  'provider-outdated': ['warn', { op: 'services.restart' }],
  'sidecar-down': ['bad', { op: 'services.restart' }],
  'subscription-auth-rejected': ['bad', { op: 'services.restart' }],
  'subscription-crash-breaker': ['bad', { op: 'services.restart' }],
  'subscription-load-failed': ['bad', { op: 'services.restart' }],
  'subscription-policy': ['warn', null],
  'fa-login': ['bad', { op: 'fa.login' }],
  'fa-expiring': ['warn', { op: 'fa.login' }],
  'label-unclaimed': ['warn', null],
  'pending-stuck': ['warn', null],
  'backfill-failing': ['warn', null],
}

const healthOf = (warnings) => {
  const items = warnings.map(({ code, params }) => {
    const [level, action] = HEALTH[code] || ['warn', null]
    return { code, level, params, action }
  })
  const level = items.some((item) => item.level === 'bad') ? 'bad' : items.length > 0 ? 'warn' : 'ok'
  return { level, items }
}

// The current profile, read in this process.
export const snapshotProfile = ({ now = Math.floor(Date.now() / 1000) } = {}) => {
  const install = loadInstall()
  const env = readEnvFile(paths.env)
  const agent = HEX64.test(String(install.pubkey_hint || '')) ? install.pubkey_hint : null
  const intake = intakeMode(install)
  const pid = providerPid()
  const sidecar = serviceRunning()
  const config = loadConfig()
  const sessions = allSessions()
  const poll = readJson(paths.mentionPollState, null) || {}
  const subscribeState = readSubscribeState()
  const names = poll.channels?.names || {}
  const channels = channelsOf(config, sessions, names)
  const memberChannels = memberChannelsOf(subscribeState.known, poll.channels)
  const fallback = config.default || 'newest'
  const fallbackTargets = resolveSelector(fallback, sessions).map(describeTarget)
  const counts = { live: 0, dormant: 0, gone: 0 }
  for (const session of sessions) if (session.state in counts) counts[session.state] += 1
  const targets = [...channels.flatMap((channel) => channel.to), ...fallbackTargets]
  const profile = {
    slug: null,
    agent,
    owner: ownerFromAuthTag(env.BUZZ_AUTH_TAG, agent),
    relay: relayOf(env.BUZZ_RELAY_URL),
    intake,
    intake_since: install.intake_since || null,
    respond_to: respondMode(install),
    peers: peerKeys(install).length,
    provider: { running: Boolean(pid), outdated: Boolean(pid) && providerOutdated(install) },
    sidecar: { running: Boolean(sidecar.pid) },
    subscription: intake === 'acp' ? null : subscriptionOf(subscribeState, pid, now),
    backfill: backfillOf(poll, now),
    receipts_24h: intake === 'subscribe' ? receiptsIn24h(now) : null,
    fa: faOf(now),
    channels,
    default_route: { selector: fallback, to: fallbackTargets },
    sessions: counts,
    resume: {
      mode: config.resume_defaults.mode,
      quiet_hours: config.resume_defaults.quiet_hours || null,
    },
    commit: commitOf(install.root),
    session_list: sessionListOf(sessions, now),
    routing: routingOf(config, sessions, memberChannels, fileRevision(paths.routes)),
    access: accessOf(install, fileRevision(paths.install)),
    member_channels: memberChannels,
  }
  profile.targets = targets
  profile.warnings = warningsOf(profile, now)
  profile.health = healthOf(profile.warnings)
  delete profile.targets
  return profile
}

// Another profile, read by a child with that profile's BUZZWAKE_HOME.
const childProfile = (profile, cli) => {
  const result = spawnSync(process.execPath, [cli, 'desktop', 'snapshot', '--current'], {
    encoding: 'utf8',
    timeout: CHILD_TIMEOUT_MS,
    env: { ...process.env, BUZZWAKE_HOME: profile.home },
  })
  try {
    const parsed = JSON.parse(result.stdout)
    return parsed.profiles?.[0] || { error: 'unreadable' }
  } catch {
    return { error: result.error?.code === 'ETIMEDOUT' ? 'timeout' : 'unreadable' }
  }
}

// Every profile on this machine, the current one first.
export const buildSnapshot = ({ cli = fileURLToPath(new URL('./cli.mjs', import.meta.url)), current = false, now = Math.floor(Date.now() / 1000) } = {}) => {
  const read = (slug, run) => {
    try {
      return { ...run(), slug }
    } catch (error) {
      return { slug, error: String(error?.message || error).slice(0, 200) }
    }
  }
  const profiles = current
    ? [read('current', () => snapshotProfile({ now }))]
    : listProfiles()
        .sort((a, b) => Number(b.current) - Number(a.current))
        .map((profile) => read(profile.slug, () => (profile.current ? snapshotProfile({ now }) : childProfile(profile, cli))))
  // act: this CLI has `desktop act` and speaks this version of it.
  return { version: SNAPSHOT_VERSION, act: ACT_VERSION, at: now, profiles }
}
