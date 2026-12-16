import { short, t } from './format.js'
import { sessionDetail, sessionTitle } from './health.js'

// The routing editor's data: rows in file order, words for what each row
// wakes, and the session picker's choices. Which session a row wakes right
// now always comes from buzz-wake (`picks`); nothing here routes.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// Closed sessions in the picker before "older".
const CLOSED_IN_PICKER = 5

export const sessionSelector = (session) => `session:${session.id}`

const sessionById = (profile, id) => (profile.session_list ?? []).find((session) => session.id === id) ?? null

const folderOf = (session) => String(session.cwd || '~').split('/').filter(Boolean).pop() || '~'
const clipBranch = (branch) => (branch.length > 24 ? `${branch.slice(0, 23)}…` : branch)

// A session's name in one line, as short as still tells it apart: the folder;
// the branch when other sessions share the folder; the id when they share
// both. The host's button never truncates, so the text has to stay short.
export const sessionName = (profile, session) => {
  const folder = folderOf(session)
  const siblings = (profile.session_list ?? []).filter((other) => other.id !== session.id && folderOf(other) === folder)
  if (siblings.length === 0) return folder
  if (session.branch && !siblings.some((other) => other.branch === session.branch)) return `${folder} · ${clipBranch(session.branch)}`
  return `${folder} · ${short(session.id)}`
}

// The rows: the file's rules in order, then other channels (the default).
export const routingRows = (profile) => [
  ...profile.routing.rules.map((rule) => ({ key: `rule:${rule.index}`, kind: rule.channel === '*' ? 'all' : 'rule', rule })),
  { key: 'default', kind: 'default', rule: { to: [profile.routing.default], picks: profile.routing.default_picks ?? [], resume: null, shadowed: false } },
]

export const channelName = (lang, rule) =>
  rule.channel_name || (UUID.test(rule.channel) ? t(lang, 'route.channel.unknown', { id: short(rule.channel) }) : rule.channel)

// One selector in words: what it wakes, never its syntax.
export const selectorText = (lang, profile, selector, picks = []) => {
  if (selector === 'newest') return t(lang, 'target.newest')
  if (selector === 'all') return t(lang, 'target.all')
  if (selector === 'none') return t(lang, 'target.none')
  const [kind, ...rest] = selector.split(':')
  const value = rest.join(':')
  if (kind === 'session') {
    const session = sessionById(profile, value)
    if (session) return sessionName(profile, session)
    return picks.includes(value) ? t(lang, 'target.session', { id: short(value) }) : t(lang, 'target.gone')
  }
  if (kind === 'label') return t(lang, 'target.label', { label: value })
  if (kind === 'cwd') return t(lang, 'target.cwd', { cwd: value })
  return selector
}

// What a row wakes, for its picker; "most recently used" says which one that is now.
export const targetText = (lang, profile, to, picks = []) => {
  if (to.length === 1 && to[0] === 'newest') {
    const now = sessionById(profile, picks[0])
    return now ? t(lang, 'target.newest.now', { session: sessionName(profile, now) }) : t(lang, 'target.newest')
  }
  return to.map((selector) => selectorText(lang, profile, selector, picks)).join(' + ')
}

// The session "most recently used" wakes now, as buzz-wake picked it.
const newestNow = (profile) => {
  const routing = profile.routing
  const picks = routing.default === 'newest' ? routing.default_picks : routing.rules.find((rule) => rule.to.length === 1 && rule.to[0] === 'newest')?.picks
  return sessionById(profile, picks?.[0])
}

// The picker's choices: automatic, open sessions, the latest closed ones and
// the older closed ones. Labels are unique, as the menu's typeahead needs.
export const pickerChoices = (lang, profile, now) => {
  const sessions = profile.session_list ?? []
  const counts = new Map()
  for (const session of sessions) counts.set(sessionTitle(session), (counts.get(sessionTitle(session)) ?? 0) + 1)
  const choice = (session) => ({
    selector: sessionSelector(session),
    label: counts.get(sessionTitle(session)) > 1 ? `${sessionTitle(session)} · ${short(session.id)}` : sessionTitle(session),
    description: sessionDetail(lang, session, now, { prompt: 48 }),
  })
  const current = newestNow(profile)
  const closed = sessions.filter((session) => session.state !== 'live')
  return {
    auto: [{ selector: 'newest', label: t(lang, 'target.newest'), description: current ? t(lang, 'target.now', { session: sessionTitle(current) }) : t(lang, 'target.newest.detail') }],
    open: sessions.filter((session) => session.state === 'live').map(choice),
    closed: closed.slice(0, CLOSED_IN_PICKER).map(choice),
    older: closed.slice(CLOSED_IN_PICKER).map(choice),
  }
}

// Channels the agent is in that have no row of their own yet.
export const channelsToAdd = (profile) => {
  const taken = new Set(profile.routing.rules.flatMap((rule) => [rule.channel, rule.channel_id]).filter(Boolean))
  return (profile.member_channels ?? []).filter((channel) => !taken.has(channel.id))
}
