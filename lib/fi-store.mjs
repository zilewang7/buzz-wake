// Where this profile's NIP-FA state lives:
//   fi-grant.json  the agent's grant, 0600
//   fi-status.json what the provider last saw (no secrets), for doctor and alerts
//   Keychain       the owner's Builderlab session, for renewing the grant
// The private key stays in the env file; nothing here touches it.

import { execFile, spawnSync } from 'node:child_process'
import { chmodSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { paths } from './paths.mjs'
import { readJson, writeAtomic, writeJsonAtomic } from './util.mjs'

export const GRANT_FILE = join(paths.home, 'fi-grant.json')
export const STATUS_FILE = join(paths.home, 'fi-status.json')
export const KEYCHAIN_SERVICE = 'buzz-wake builderlab session'

// The stored grant, or null when there is none worth using.
export const readGrant = (file = GRANT_FILE) => {
  const grant = readJson(file, null)
  return grant && typeof grant.token === 'string' && grant.token && typeof grant.issuer === 'string' && grant.issuer ? grant : null
}

export const writeGrant = (grant, file = GRANT_FILE) => {
  writeAtomic(file, `${JSON.stringify(grant, null, 2)}\n`, 0o600)
  chmodSync(file, 0o600)
}

export const removeGrant = (file = GRANT_FILE) => rmSync(file, { force: true })

// When the grant lapses, in unix seconds; null when the issuer gave no lifetime.
export const grantExpiry = (grant) =>
  Number.isInteger(grant?.expires_in) && Number.isInteger(grant?.enrolled_at) ? grant.enrolled_at + grant.expires_in : null

export const readStatus = (file = STATUS_FILE) => readJson(file, {}) || {}

// 0600: the error texts in it are scrubbed, but they come from the issuer.
export const updateStatus = (patch, file = STATUS_FILE) => writeJsonAtomic(file, { ...readStatus(file), ...patch }, 0o600)

// BUZZWAKE_SECURITY_BIN lets tests stand in for the login Keychain.
const SECURITY = process.env.BUZZWAKE_SECURITY_BIN || '/usr/bin/security'
const security = (args, input) => spawnSync(SECURITY, args, { input, encoding: 'utf8', timeout: 10_000 })

// `security -i` takes the command on stdin, so the session never reaches a
// command line, which ps shows to every process of the user. Its parser reads
// "…" quoting; a session with a quote or a backslash is refused, not escaped,
// and so is one that would push the line past its 4095-byte limit.
export const saveSession = (account, session, run = security) => {
  if (session.length > 3900 || !/^[\x21-\x7e]+$/.test(session) || /["\\]/.test(session) || !/^[0-9a-f]{64}$/.test(account)) return false
  return run(['-i'], `add-generic-password -U -a "${account}" -s "${KEYCHAIN_SERVICE}" -w "${session}"\n`).status === 0
}

// The stored session, or null.
export const loadSession = (account, run = security) => {
  const result = run(['find-generic-password', '-a', account, '-s', KEYCHAIN_SERVICE, '-w'])
  const session = result.status === 0 ? String(result.stdout || '').replace(/\n$/, '') : ''
  return session || null
}

// loadSession without blocking: the provider serves other requests meanwhile.
export const loadSessionAsync = (account) =>
  new Promise((resolve) => {
    execFile(SECURITY, ['find-generic-password', '-a', account, '-s', KEYCHAIN_SERVICE, '-w'], { encoding: 'utf8', timeout: 10_000 }, (error, stdout) => {
      const session = error ? '' : String(stdout || '').replace(/\n$/, '')
      resolve(session || null)
    })
  })

// Whether a session is stored, without reading it.
export const hasSession = (account, run = security) => run(['find-generic-password', '-a', account, '-s', KEYCHAIN_SERVICE]).status === 0

export const removeSession = (account, run = security) => run(['delete-generic-password', '-a', account, '-s', KEYCHAIN_SERVICE]).status === 0
