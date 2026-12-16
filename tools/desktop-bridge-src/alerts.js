import { HEX64 } from './constants.js'
import { t } from './format.js'
import { problemsOf } from './health.js'
import { pageTarget } from './page-route.js'

// System notifications for problems that last: one per problem and agent
// once it has lasted 2 minutes, and again only after it cleared and came back.

export const ALERT_CATEGORY = 'problems'
export const ALERT_AFTER_S = 120

// Bad problems, and mentions stuck in a queue, are worth a notification.
const alerts = (problem) => problem.level === 'bad' || problem.code === 'pending-stuck'

// One step of every agent's problems. `seen` maps "agent:code" to
// { since, notified }; returns the next map and the problems to notify now.
// A problem gone from an agent read this time is over; an agent not read
// this time keeps what it had.
export const stepProblems = (seen, profiles, now) => {
  const next = {}
  const due = []
  const read = new Set()
  for (const profile of profiles) {
    if (!profile || profile.error || !HEX64.test(profile.agent ?? '')) continue
    read.add(profile.agent)
    for (const problem of problemsOf(profile).filter(alerts)) {
      const key = `${profile.agent}:${problem.code}`
      const entry = seen[key] ?? { since: now, notified: false }
      const ripe = !entry.notified && now - entry.since >= ALERT_AFTER_S
      next[key] = ripe ? { ...entry, notified: true } : entry
      if (ripe) due.push({ profile, code: problem.code, params: problem.params ?? {}, since: entry.since })
    }
  }
  for (const [key, entry] of Object.entries(seen)) if (!read.has(key.split(':')[0])) next[key] = entry
  return { seen: next, due }
}

// The notification for one problem; clicking it opens the page on that agent.
export const alertOf = (lang, name, { profile, code, params, since }) => ({
  sourceKey: `${profile.agent}:${code}:${since}`,
  target: pageTarget(profile.agent),
  title: t(lang, 'notify.title', { name, problem: t(lang, `warn.${code}`, params) }),
  body: t(lang, 'notify.body', { detail: t(lang, `problem.${code}`, params) }),
})

// Feeds each snapshot read through the steps and submits what is due.
export const createAlerts = ({ submit, lang, nameOf }) => {
  let seen = {}
  return (snapshot, now) => {
    if (!Array.isArray(snapshot?.profiles)) return
    const step = stepProblems(seen, snapshot.profiles, now)
    seen = step.seen
    for (const problem of step.due) void Promise.resolve(submit(alertOf(lang(), nameOf(problem.profile), problem))).catch(() => {})
  }
}
