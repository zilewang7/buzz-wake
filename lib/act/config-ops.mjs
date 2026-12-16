// The configuration writes of `buzzwake desktop act`:
// routing rules, the fallback, resume defaults and the author gate. Each
// is a pure change of the stored file, applied by updateJsonFile under the
// file's lock against the revision the page last read.

import { existsSync } from 'node:fs'
import { storedRules, updateRoutes } from '../config.mjs'
import { intakeMode, updateInstall } from '../install-info.mjs'
import { paths } from '../paths.mjs'
import { markBound } from '../sessions.mjs'
import { restartSidecar } from '../cmd/service.mjs'
import { failure } from './protocol.mjs'

const plainObject = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {})

// A rule's channel as the file has it, "*" when it names none; null for an entry
// that is not a rule at all.
const channelOf = (rule) => (rule && typeof rule === 'object' ? (typeof rule.channel === 'string' && rule.channel) || '*' : null)

// to, resume's mode and from replaced; every other key kept where it was.
const retarget = (rule, { to, resume, from }) => {
  const { mode, ...otherResume } = plainObject(rule.resume)
  const nextResume = resume ? { ...otherResume, mode: resume } : otherResume
  const next = { ...rule, to, from, resume: nextResume }
  if (!from) delete next.from
  if (Object.keys(nextResume).length === 0) delete next.resume
  return next
}

// The first rule with this channel is replaced in place. A new one goes before
// the first "*" rule, which would otherwise take its events first.
export const putRule = (stored, request) => {
  const rules = storedRules(stored)
  const at = rules.findIndex((rule) => channelOf(rule) === request.channel)
  if (at !== -1) return { ...stored, rules: rules.map((rule, index) => (index === at ? retarget(rule, request) : rule)) }
  const fresh = retarget({ channel: request.channel }, request)
  const star = rules.findIndex((rule) => channelOf(rule) === '*')
  return { ...stored, rules: star === -1 ? [...rules, fresh] : [...rules.slice(0, star), fresh, ...rules.slice(star)] }
}

// Every rule for the channel, so a second run finds nothing left to remove.
export const deleteRule = (stored, { channel }) => {
  const rules = storedRules(stored)
  const kept = rules.filter((rule) => channelOf(rule) !== channel)
  return kept.length === rules.length ? undefined : { ...stored, rules: kept }
}

export const putDefault = (stored, { selector }) => ({ ...stored, default: selector })

// Only the fields the request names; quiet hours stored as resume-policy does.
export const putResume = (stored, { mode, terminal, quiet_hours: quietHours }) => {
  const changes = {
    ...(mode === undefined ? {} : { mode }),
    ...(terminal === undefined ? {} : { terminal }),
    ...(quietHours === undefined ? {} : { quiet_hours: quietHours === null ? null : quietHours.split('-') }),
  }
  if (Object.keys(changes).length === 0) return undefined
  return { ...stored, resume_defaults: { ...plainObject(stored.resume_defaults), ...changes } }
}

export const putAccess = (install, { respond_to: respondTo, peers }) => ({ ...install, respond_to: respondTo, peers })

const answer = (written, extra = {}) =>
  written.ok
    ? { ok: true, changed: written.changed, revision: written.revision, ...extra }
    : failure(written.code, written.code === 'conflict' ? { revision: written.revision } : {})

const sessionsIn = (selectors) => selectors.filter((selector) => selector.startsWith('session:')).map((selector) => selector.slice(8))

// A session: target must name a session that exists. Once written, the session
// gets the record bind leaves for the same selector.
const withSessions = (selectors, write) => {
  const missing = sessionsIn(selectors).find((id) => !existsSync(paths.sessionMeta(id)))
  if (missing) return failure('not-found', { session: missing })
  const written = write()
  if (written.ok) for (const id of sessionsIn(selectors)) markBound(id, { bindKind: 'session' })
  return answer(written)
}

const routes = (change, base) => updateRoutes(change, { base })

// The sidecar (intake acp or shadow) reads the gate only when it starts; the
// subscription rereads install.json for every batch.
const applyAccess = async (written, { progress }) => {
  if (!written.ok || !written.changed || intakeMode(written.value) === 'subscribe') return answer(written, { restarted: false })
  await progress('restarting-sidecar')
  return answer(written, { restarted: restartSidecar().ok })
}

export const configOps = {
  'routing.rule.put': (request) => withSessions(request.to, () => routes((stored) => putRule(stored, request), request.base)),
  'routing.rule.delete': (request) => answer(routes((stored) => deleteRule(stored, request), request.base)),
  'routing.default.put': (request) => withSessions([request.selector], () => routes((stored) => putDefault(stored, request), request.base)),
  'routing.resume.put': (request) => answer(routes((stored) => putResume(stored, request), request.base)),
  'access.put': (request, io) => applyAccess(updateInstall((install) => putAccess(install, request), { base: request.base }), io),
}
