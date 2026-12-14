// How buzz-wake runs the buzz CLI: through this
// profile's credential provider when it is up, so the CLI gets NIP-FI evidence
// and never the key; with the key from the env file when it is not, which works
// for as long as the community does not require NIP-FI.

import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { paths } from './paths.mjs'
import { readEnvFile } from './install-info.mjs'

const PROVIDER_ENV = paths.providerEnv

const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// Whether something accepts connections on this loopback port. A pid alone can
// lie: a provider that died without cleaning up leaves its pid to be reused.
const listening = (port) => spawnSync('/bin/bash', ['-c', 'exec 3<>"/dev/tcp/127.0.0.1/$1"', 'probe', String(port)], { timeout: 2000 }).status === 0

// The provider's BUZZ_CREDENTIAL_PROVIDER value when it is alive and listening, else null.
export const providerEnv = (file = PROVIDER_ENV) => {
  const values = readEnvFile(file)
  const pid = Number.parseInt(values.BUZZWAKE_PROVIDER_PID, 10)
  const port = Number.parseInt(values.BUZZWAKE_PROVIDER_PORT, 10)
  if (!values.BUZZ_CREDENTIAL_PROVIDER || !(pid > 0) || !(port > 0) || !alive(pid)) return null
  return listening(port) ? values.BUZZ_CREDENTIAL_PROVIDER : null
}

// The environment for a buzz CLI child. The CLI takes an explicit key over any
// provider, so provider mode must drop the key, the session placeholder included.
export const cliEnv = (file = PROVIDER_ENV) => {
  const env = { ...process.env, ...readEnvFile() }
  const provider = providerEnv(file)
  if (!provider) {
    delete env.BUZZ_CREDENTIAL_PROVIDER
    return env
  }
  delete env.BUZZ_PRIVATE_KEY
  env.BUZZ_CREDENTIAL_PROVIDER = provider
  return env
}

// One call to the provider: { result } or { error, message }.
export const callProvider = async (method, params = [], file = PROVIDER_ENV) => {
  const provider = providerEnv(file)
  if (!provider) return { error: 'not-running', message: 'provider 没在跑' }
  try {
    const { url, token } = JSON.parse(provider)
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'Buzz-Credential-Provider': '1' },
      body: JSON.stringify({ id: randomUUID(), method, params }),
      signal: AbortSignal.timeout(30_000),
    })
    const json = await response.json()
    return json.error ? { error: json.error, message: json.message || '' } : { result: json.result }
  } catch (error) {
    return { error: 'unreachable', message: String(error?.message || error) }
  }
}
