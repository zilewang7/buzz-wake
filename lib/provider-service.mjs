// The credential provider's launchd job, one per profile, beside the sidecar's.
// Label: the sidecar's plus ".provider".

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { homedir, userInfo } from 'node:os'
import { LAUNCHD_LABEL } from './install-info.mjs'
import { paths, WAKE_HOME } from './paths.mjs'
import { ensureDir, writeAtomic } from './util.mjs'

export const PROVIDER_LABEL = `${LAUNCHD_LABEL}.provider`

// Whether this buzz CLI knows the credential provider: Buzz Desktop 0.5.29 and
// later do (crates/buzz-cli/src/desktop_provider.rs). An older one ignores
// BUZZ_CREDENTIAL_PROVIDER, and with the key taken away for the provider it
// would have no identity at all.
export const cliSupportsProvider = (binary) => {
  try {
    return readFileSync(binary).includes('BUZZ_CREDENTIAL_PROVIDER')
  } catch {
    return false
  }
}
export const providerPlistPath = join(homedir(), 'Library', 'LaunchAgents', `${PROVIDER_LABEL}.plist`)
const domain = () => `gui/${userInfo().uid}`
const target = () => `${domain()}/${PROVIDER_LABEL}`
const launchctl = (args) => spawnSync('/bin/launchctl', args, { encoding: 'utf8' })

export const providerLoaded = () => launchctl(['print', target()]).status === 0

// bootout returns before the job is gone; bootstrapping at once fails with EIO
// (the same race lib/cmd/service.mjs waits out for the sidecar).
const waitUnloaded = () => {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    if (!providerLoaded()) return
    spawnSync('/bin/sleep', ['0.1'])
  }
}

// Writes the plist and (re)starts the job. { ok, message }.
export const installProvider = ({ node, root }) => {
  ensureDir(join(homedir(), 'Library', 'LaunchAgents'))
  ensureDir(paths.logsDir)
  const log = join(paths.logsDir, 'provider.log')
  writeAtomic(
    providerPlistPath,
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${PROVIDER_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${node}</string>
    <string>${join(root, 'lib', 'cli.mjs')}</string>
    <string>provider</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${log}</string>
  <key>StandardErrorPath</key><string>${log}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>BUZZWAKE_HOME</key><string>${WAKE_HOME}</string>
  </dict>
</dict>
</plist>
`,
  )
  launchctl(['bootout', target()])
  waitUnloaded()
  const result = launchctl(['bootstrap', domain(), providerPlistPath])
  return result.status === 0 ? { ok: true } : { ok: false, message: String(result.stderr || '').trim() }
}

// The running job's pid, or null.
export const providerPid = () => {
  const result = launchctl(['print', target()])
  if (result.status !== 0) return null
  const pid = result.stdout.match(/\bpid = (\d+)/)?.[1]
  return pid ? Number.parseInt(pid, 10) : null
}

// buzzwake start/stop/restart under intake=subscribe, where the provider is the
// realtime intake: stop keeps the plist, so start brings the same job back.
export const stopProvider = () => {
  launchctl(['bootout', target()])
  waitUnloaded()
}

export const startProvider = () => {
  if (!existsSync(providerPlistPath)) return { ok: false, message: `没有 ${providerPlistPath}（buzzwake fi enable）` }
  launchctl(['bootout', target()])
  waitUnloaded()
  const result = launchctl(['bootstrap', domain(), providerPlistPath])
  return result.status === 0 ? { ok: true } : { ok: false, message: String(result.stderr || '').trim() }
}

export const restartProvider = () => (launchctl(['kickstart', '-k', target()]).status === 0 ? { ok: true } : startProvider())

// Stops the job and removes its plist; the CLI goes back to the key.
export const removeProvider = () => {
  launchctl(['bootout', target()])
  waitUnloaded()
  rmSync(providerPlistPath, { force: true })
  rmSync(paths.providerEnv, { force: true })
}
