import { existsSync, statSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { readJson, existsExact } from './util.mjs'

// Two unrelated apps share /Applications/Buzz.app:
//   0.5.x  github.com/block/buzz      xyz.block.buzz.app      Contents/MacOS has the GUI
//                                                              (buzz-desktop) plus buzz,
//                                                              buzz-acp, git-credential-nostr
//   1.0+   github.com/block/buzz-app  xyz.block.buzz.desktop  Contents/MacOS has only the GUI
//                                                              (Buzz); buzz lives in
//                                                              Contents/Resources/bin
// 1.0 ships neither buzz-acp nor git-credential-nostr, and never reads the 0.5.x
// agent registry except as a source to import from.
// Tests point BUZZWAKE_BUZZ_APP at a fake bundle to play either generation.
export const APP = process.env.BUZZWAKE_BUZZ_APP || '/Applications/Buzz.app'
export const LEGACY_BUNDLE_ID = 'xyz.block.buzz.app'
export const V1_BUNDLE_ID = 'xyz.block.buzz.desktop'

// GUI executables of either generation. APFS is case-insensitive by default, so
// Contents/MacOS/buzz — where 0.5.x kept its CLI — resolves to 1.0's GUI. Running
// that as a CLI starts a second Buzz instance, whose only job is to bring the
// running window to the front and exit 0 with nothing on stdout.
export const APP_EXECUTABLES = [join(APP, 'Contents', 'MacOS', 'Buzz'), join(APP, 'Contents', 'MacOS', 'buzz-desktop')]

const plistValue = (key) => {
  const result = spawnSync('/usr/bin/plutil', ['-extract', key, 'raw', '-o', '-', join(APP, 'Contents', 'Info.plist')], {
    encoding: 'utf8',
  })
  return result.status === 0 ? result.stdout.trim() : null
}

let cached = null

// { generation: 'v1' | 'legacy' | null, bundleId, version }
export const buzzApp = () => {
  if (cached) return cached
  if (!existsSync(join(APP, 'Contents', 'Info.plist'))) {
    cached = { generation: null, bundleId: null, version: null }
    return cached
  }
  const bundleId = plistValue('CFBundleIdentifier')
  const generation = bundleId === V1_BUNDLE_ID ? 'v1' : bundleId === LEGACY_BUNDLE_ID ? 'legacy' : null
  cached = { generation, bundleId, version: plistValue('CFBundleShortVersionString') }
  return cached
}

const sameFile = (a, b) => {
  try {
    const left = statSync(a)
    const right = statSync(b)
    return left.ino === right.ino && left.dev === right.dev
  } catch {
    return false
  }
}

// Only an exact-name entry is a GUI: on 0.5.x, Contents/MacOS/Buzz "exists" too —
// case-insensitively it is the CLI, buzz.
export const isAppExecutable = (file) =>
  Boolean(file) && APP_EXECUTABLES.some((gui) => existsExact(gui) && sameFile(file, gui))

// 1.0 keeps the agents it runs here; the keys stay in the OS credential store.
const V1_AGENTS_DIR = join(homedir(), 'Library', 'Application Support', V1_BUNDLE_ID, 'agents')
export const V1_IDENTITIES = join(V1_AGENTS_DIR, 'identities.json')
const V1_MEMBERSHIPS = join(V1_AGENTS_DIR, 'memberships.json')
const ENVELOPE_VERSIONS = [2, 3, 4]

// undefined: no file. null: a file that is not JSON.
const readStore = (file) => (existsSync(file) ? readJson(file, null) : undefined)

// Every row 1.0 keeps, read the way 1.0.2's AppAgents::read does
// (crates/agent-controller/src/app_agent.rs). By default identities.json is a
// plain array and the rows `join` added sit in memberships.json beside it, where
// a row also in the array is a stale copy. A {version: 2|3|4, agents} envelope
// holds every row itself, and a memberships.json left beside it is stale.
// null when the store is in neither shape.
const v1Rows = () => {
  const saved = readStore(V1_IDENTITIES)
  if (saved !== undefined && !Array.isArray(saved))
    return ENVELOPE_VERSIONS.includes(saved?.version) && Array.isArray(saved.agents) ? saved.agents : null
  const joined = readStore(V1_MEMBERSHIPS)
  if (joined !== undefined && !Array.isArray(joined)) return null
  const plain = saved || []
  const fresh = (joined || []).filter(
    (row) => !plain.some((other) => other?.pubkey === row?.pubkey && other?.relay === row?.relay),
  )
  return [...plain, ...fresh]
}

// { row, readable }: row is the 1.0 row that makes this app run `pubkey`, or null.
// A row being deleted, or one `join` saved without its key, is not run by any copy
// of the app. readable false means the store could not be read, which must not
// pass for "not hosted".
export const v1Hosting = (pubkey) => {
  const rows = v1Rows()
  if (rows === null) return { row: null, readable: false }
  const row = rows.find(
    (candidate) => candidate?.pubkey === pubkey && !candidate.deleted && !candidate.deleting && !candidate.joining,
  )
  return { row: row || null, readable: true }
}
