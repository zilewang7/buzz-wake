import { basename, join } from 'node:path'
import { homedir } from 'node:os'
import { paths, WAKE_HOME } from './paths.mjs'
import { readJson, readText, existsExact } from './util.mjs'
import { updateJsonFile } from './json-file.mjs'
import { APP, isAppExecutable } from './buzz-app.mjs'

export { existsExact }

// A profile IS a WAKE_HOME directory — there is no registry. Its basename derives
// the slug, and the slug derives the launchd label, so two homes can never share
// a plist path (which is how installing a second identity used to evict the first).
// ~/.buzz-wake maps to "default" on purpose: existing machines keep the byte-for-byte
// label xyz.buzz.wake, so no job needs rebuilding.
export const profileSlug = (home = WAKE_HOME) => {
  const base = basename(home).replace(/^\./, '').replace(/^buzz-wake-?/, '')
  const slug = base.replace(/[^a-zA-Z0-9-]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase()
  return slug || 'default'
}

export const launchdLabel = (home = WAKE_HOME) => {
  const slug = profileSlug(home)
  return slug === 'default' ? 'xyz.buzz.wake' : `xyz.buzz.wake.${slug}`
}

export const LAUNCHD_LABEL = launchdLabel()

// 0.5.x kept buzz, buzz-acp and git-credential-nostr here; 1.0 keeps buzz in
// Resources/bin and ships no buzz-acp or git-credential-nostr at all.
export const BUZZ_APP_BIN = join(APP, 'Contents', 'MacOS')
export const BUZZ_APP_RESOURCES_BIN = join(APP, 'Contents', 'Resources', 'bin')

// Where scripts/fetch-legacy-binaries.sh unpacks buzz-acp and
// git-credential-nostr from the last release that shipped them. Outside
// Buzz.app on purpose: an update replaces the bundle, and adding files to it
// breaks its signature. Shared by every profile, since the binaries carry no
// identity.
export const LEGACY_VERSION = '0.5.30'
export const VENDOR_DIR = join(homedir(), '.buzz-wake', 'vendor', `buzz-desktop-${LEGACY_VERSION}`)

// Buzz Desktop 1.0 ships no buzz-acp, so "install Desktop and re-run" is a dead end.
export const FETCH_HINT = 'scripts/fetch-legacy-binaries.sh 取回 buzz-acp，再重跑 ./install.sh'

export const loadInstall = () => readJson(paths.install, {}) || {}

// The only writer of install.json: change(install) returns it changed. Options
// as updateJsonFile.
export const updateInstall = (change, options) => updateJsonFile(paths.install, change, { ...options, object: true })

// How realtime messages arrive: acp — buzz-acp under
// launchd, the default; shadow — that, plus the provider's own subscription
// recording what it sees without delivering; subscribe — the provider's
// subscription alone, with receipts.
export const INTAKE_MODES = ['acp', 'shadow', 'subscribe']
export const intakeMode = (install = loadInstall()) => (INTAKE_MODES.includes(install.intake) ? install.intake : 'acp')

// The vendored copy goes last so a buzz-acp built from source or put on PATH by
// hand wins over the frozen 0.5.30 one.
export const findBinary = (name, extraCandidates = []) => {
  const candidates = [
    ...extraCandidates,
    join(BUZZ_APP_RESOURCES_BIN, name),
    join(BUZZ_APP_BIN, name),
    `${process.env.HOME}/.local/bin/${name}`,
    `${process.env.HOME}/.cargo/bin/${name}`,
    `/opt/homebrew/bin/${name}`,
    `/usr/local/bin/${name}`,
    join(VENDOR_DIR, name),
  ]
  return candidates.find((candidate) => existsExact(candidate) && !isAppExecutable(candidate)) || null
}

// install.json records the CLI once, at install time, and every 0.5.x install
// recorded Contents/MacOS/buzz — which 1.0 turned into its GUI. Look it up again
// rather than launch Buzz, and steal its window focus, once per call.
export const resolveBuzzCli = (recorded) =>
  existsExact(recorded) && !isAppExecutable(recorded) ? recorded : findBinary('buzz')

// buzz-acp speaks WebSocket only; the CLI happily takes https.
export const toWebsocketUrl = (url) => {
  if (!url) return url
  if (url.startsWith('https://')) return `wss://${url.slice('https://'.length)}`
  if (url.startsWith('http://')) return `ws://${url.slice('http://'.length)}`
  return url
}

// Mirror of the shell's own unquoting rules for the two forms we ever write.
const unquote = (raw) => {
  if (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2)
    return raw.slice(1, -1).replaceAll(`'\\''`, "'")
  if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) return raw.slice(1, -1)
  return raw
}

export const readEnvFile = (file = paths.env) => {
  const text = readText(file, '')
  const values = {}
  for (const line of text.split('\n')) {
    const match = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)$/)
    if (!match) continue
    values[match[1]] = unquote(match[2].trim())
  }
  return values
}
