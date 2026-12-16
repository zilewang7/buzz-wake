import { STRINGS } from './strings.js'
import { ago, sentences, span, t } from './format.js'
import { describeStatus, statusOf } from './snapshot.js'

// The page's plain-language verdicts, worked out from one profile of the
// snapshot.

const RANK = { ok: 0, warn: 1, bad: 2 }
// Codes the CLI rates bad; older snapshots don't rate them.
const BAD_CODES = new Set(['provider-down', 'sidecar-down', 'subscription-auth-rejected', 'subscription-crash-breaker', 'subscription-load-failed', 'fa-login'])

// One profile's level: its health when the CLI rates it, else its status.
export const levelOf = (profile) => {
  if (!profile || profile.error) return null
  const level = profile.health?.level ?? statusOf(profile).tone
  return level in RANK ? level : null
}

// The worst level across the snapshot; null when every agent is fine or unread.
export const worstLevel = (snapshot) => {
  let worst = null
  for (const profile of snapshot?.profiles ?? []) {
    const level = levelOf(profile)
    if (level && level !== 'ok' && (!worst || RANK[level] > RANK[worst])) worst = level
  }
  return worst
}

// What needs attention, worst first: health.items, or an older CLI's
// warnings, which have no action.
export const problemsOf = (profile) => {
  const items = Array.isArray(profile?.health?.items)
    ? profile.health.items
    : (profile?.warnings ?? []).map((warning) => ({ code: warning.code, level: BAD_CODES.has(warning.code) ? 'bad' : 'warn', params: warning.params ?? {}, action: null }))
  return [...items].sort((a, b) => (RANK[b.level] ?? 0) - (RANK[a.level] ?? 0))
}

// "~/projects/x · main": the folder, and its branch when it has one.
export const sessionTitle = (session) => (session.branch ? `${session.cwd || '~'} · ${session.branch}` : session.cwd || '~')

// The folder and branch only, for places one line must hold.
export const sessionShortTitle = (session) => {
  const folder = String(session.cwd || '~').split('/').filter(Boolean).pop() || '~'
  return session.branch ? `${folder} · ${session.branch}` : folder
}

const clip = (text, length) => (text.length > length ? `${text.slice(0, length - 1).trimEnd()}…` : text)

// What it is doing, when it was last used, what waits for it and what you
// last asked it.
export const sessionDetail = (lang, session, now, { prompt = 60 } = {}) => {
  const parts = [
    session.working_since
      ? t(lang, 'sess.working', { time: span(lang, now - session.working_since) })
      : t(lang, session.state === 'live' ? 'sess.open' : 'sess.closed', { ago: ago(lang, now - (session.last_active_at || now)) }),
  ]
  if (session.label) parts.push(t(lang, 'sess.label', { label: session.label }))
  if (session.pending > 0) parts.push(t(lang, 'st.pending', { n: session.pending }))
  if (session.last_prompt) parts.push(t(lang, 'sess.prompt', { text: clip(session.last_prompt, prompt) }))
  return parts.join(' · ')
}

// The session working longest, from the full list when the CLI gives one.
const workingSession = (profile) => {
  let found = null
  for (const session of profile.session_list ?? [])
    if (session.working_since && (!found || session.working_since < found.working_since)) found = session
  return found
}

// The status bar: the worst problem and its fix, else what the agent is doing.
export const verdictOf = (lang, read, profile, now) => {
  const [problem] = problemsOf(profile)
  if (problem)
    return { tone: problem.level, title: t(lang, `warn.${problem.code}`, problem.params), detail: t(lang, `problem.${problem.code}`, problem.params), action: problem.action ?? null }
  const status = describeStatus(lang, read, profile.agent, now)
  const working = workingSession(profile)
  if (working) return { ...status, detail: t(lang, 'verdict.working', { session: sessionTitle(working) }), action: null }
  return { ...status, action: null }
}

// Receiving mentions: a verdict, then the last day's outages and what the
// catch-up recovered.
export const receivingOf = (lang, profile) => {
  const status = statusOf(profile)
  const sub = profile.subscription
  const title = {
    down: 'recv.down',
    broken: 'status.broken',
    connecting: 'status.connecting',
    partial: 'status.partial',
    'online-acp': 'recv.acp',
  }[status.code] ?? 'recv.ok'
  const facts = []
  if (status.code === 'down') facts.push(t(lang, 'recv.down.detail'))
  else if (status.code !== 'online-acp' && sub) facts.push(t(lang, 'recv.live', { live: sub.live, members: sub.members }))
  const outages = sub?.outages_24h
  if (outages) facts.push(outages.count > 0 ? t(lang, 'recv.outages', { count: outages.count, longest: span(lang, outages.longest_s) }) : t(lang, 'recv.outages.none'))
  else if (sub) facts.push(`${t(lang, 'st.reconnects', { n: sub.reconnects_24h })}${t(lang, 'sep')}`)
  if (profile.backfill?.recovered_24h > 0) facts.push(t(lang, 'recv.recovered', { n: profile.backfill.recovered_24h }))
  return { tone: status.tone === 'unknown' ? 'warn' : status.tone, title: t(lang, title), detail: sentences(lang, facts) }
}

// NIP-FA: how long the authorization and the sign-in last, or what's wrong.
export const faOf = (lang, profile, now) => {
  const fa = profile.fa
  if (!fa || !(fa.grant || fa.requires_nip_fi || fa.needs_login)) return null
  if (fa.needs_login) return { tone: 'bad', detail: t(lang, 'fa.needsLogin') }
  if (!fa.grant) return { tone: 'warn', detail: t(lang, 'fa.none') }
  if (fa.grant_expires_at && fa.grant_expires_at <= now) return { tone: 'bad', detail: t(lang, 'fa.expired') }
  const grant = fa.grant_expires_at ? span(lang, fa.grant_expires_at - now) : '—'
  const detail = fa.session_expires_at
    ? t(lang, 'fa.ok', { grant, session: span(lang, Math.max(0, fa.session_expires_at - now)) })
    : t(lang, 'fa.ok.noSession', { grant })
  return { tone: fa.expiring ? 'warn' : 'ok', detail }
}

// An act error in words: the op's own wording first, then the code's.
export const errorText = (lang, op, error) => {
  const params = { message: '', ...error.params }
  for (const key of [`acterr.${op}.${error.code}`, `acterr.${error.code}`])
    if (key in STRINGS.en) return t(lang, key, params).trim()
  return t(lang, 'acterr.unknown', { code: error.code })
}

// What a finished act did, in words.
export const doneText = (lang, op, result, now) => {
  if (op === 'services.restart') return t(lang, result.running === false ? 'done.services.restart.stopped' : 'done.services.restart')
  if (op === 'fa.login') return t(lang, 'done.fa.login', { time: result.grant_expires_at ? span(lang, result.grant_expires_at - now) : '—' })
  if (op === 'sessions.forget_gone') return t(lang, 'done.sessions.forget_gone', { removed: result.removed ?? 0, skipped: result.skipped ?? 0 })
  if (op === 'doctor.run') return t(lang, 'done.doctor.run', { ok: 0, warn: 0, fail: 0, ...result.counts })
  return t(lang, 'done.generic')
}

// A task's line under its button: the step it's on, or how it ended.
export const taskText = (lang, task, now) => {
  if (!task) return ''
  if (task.running) {
    const key = `step.${task.op}.${task.step}`
    return key in STRINGS.en ? t(lang, key) : t(lang, 'step.running')
  }
  if (!task.outcome) return ''
  return task.outcome.ok ? doneText(lang, task.op, task.outcome.result, now) : errorText(lang, task.op, task.outcome.error)
}
