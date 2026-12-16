// Sign the owner in to Builderlab in the browser and enroll this agent: `buzzwake
// fi login`, and `fa.login` in the Desktop manager. Nothing is written until the
// issuer has answered, so a run killed while it waits for the browser leaves
// no trace.

import { spawn } from 'node:child_process'
import { ADAPTER, AdapterError, boundIdentity, enroll, exchangeLogin, startLogin } from './builderlab.mjs'
import { assertionRelayOf } from './provider.mjs'
import { saveSession, updateStatus, writeGrant } from './fi-store.mjs'
import { nowSeconds } from './util.mjs'

// BUZZWAKE_OPEN_BIN lets tests sign in without a browser.
const OPEN = process.env.BUZZWAKE_OPEN_BIN || '/usr/bin/open'

export const openInBrowser = (url) => spawn(OPEN, [url], { stdio: 'ignore', detached: true }).unref()

// identity: agentIdentity() without a problem. open(url) shows the sign-in page.
// onStep(step, { url }) hears opening-browser, waiting-browser and issuing-grant.
// → { expiresIn, enrolledAt, kept, sessionExpiresAt }. Throws AdapterError; its
// code is 'timeout' when the browser never came back, 'owner-mismatch' when the
// account is bound to someone else.
export const loginAndEnroll = async ({ identity, open, onStep = () => {} }) => {
  const started = await startLogin()
  onStep('opening-browser', { url: started.url })
  open(started.url)
  onStep('waiting-browser', {})
  const code = await started.code()
  onStep('issuing-grant', {})
  const { session, expiresAt, offset } = await exchangeLogin({ code, handoffSecret: started.handoffSecret })
  if (offset !== null && Math.abs(offset) > 60) throw new AdapterError('clock-skew', `本机时钟和 Builderlab 差 ${offset} 秒，NIP-98 证明会被拒；先校时再登录`)
  const bound = await boundIdentity({ session })
  if (bound !== identity.owner)
    throw new AdapterError('owner-mismatch', `这个 Builderlab 账号绑定的是 ${bound || '（没绑定）'}，不是这个 agent 的 owner ${identity.owner}。没办授权`)
  const kept = saveSession(identity.agent, session)
  const grant = await enroll({ session, privateKey: identity.privateKey, agent: identity.agent, owner: identity.owner, attestation: identity.attestation })
  const enrolledAt = nowSeconds()
  writeGrant({
    version: 1,
    adapter: ADAPTER,
    relay: assertionRelayOf(identity.relay),
    owner: identity.owner,
    agent: identity.agent,
    issuer: grant.issuer,
    token: grant.token,
    expires_in: grant.expiresIn,
    enrolled_at: enrolledAt,
    session_expires_at: kept ? expiresAt : null,
  })
  updateStatus({ needs_login: false, last_renew_at: enrolledAt, last_renew_error: null })
  return { expiresIn: grant.expiresIn, enrolledAt, kept, sessionExpiresAt: expiresAt }
}
