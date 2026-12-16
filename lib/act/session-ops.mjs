// The session cleanups of `buzzwake desktop act`.
// Queued messages are never dropped unless the request says so.

import { existsSync } from 'node:fs'
import { paths } from '../paths.mjs'
import { countPending, forgetGoneSessions, forgetSession, readMeta, sessionState } from '../sessions.mjs'
import { failure } from './protocol.mjs'

const forgetGone = () => {
  const { removed, skipped } = forgetGoneSessions()
  return { ok: true, changed: removed.length > 0, removed: removed.length, skipped: skipped.length }
}

const forgetOne = ({ session, discard_pending: discardPending }) => {
  if (!existsSync(paths.sessionDir(session))) return failure('not-found', { session })
  const meta = readMeta(session)
  if (meta && sessionState(meta) === 'live') return failure('live', { session })
  const pending = countPending(session)
  if (pending > 0 && !discardPending) return failure('has-pending', { pending })
  forgetSession(session)
  return { ok: true, changed: true }
}

export const sessionOps = {
  'sessions.forget_gone': forgetGone,
  'session.forget': forgetOne,
}
