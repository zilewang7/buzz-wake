import { closeSync, openSync, readdirSync, readFileSync, statSync, utimesSync, writeSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { color } from '../args.mjs'
import { readEnvFile } from '../install-info.mjs'
import { KEY_PLACEHOLDER } from '../session-identity.mjs'

// `buzzwake scrub`: overwrite every copy of this profile's private key under
// ~/.claude. Before lib/session-identity.mjs, the SessionStart hook put the key
// into every session's environment, which Claude Code stores under
// session-env/ and writes into every command line — so one `ps` in any session
// copied it into that session's transcript.
//
// Only counts are ever printed, never the key.

// Files written this recently may belong to a session that is writing them now;
// they are listed and left for the next run.
const RECENT_MS = 10 * 60 * 1000
const MAX_BYTES = 512 * 1024 * 1024
const MARK = '[REDACTED-BUZZ-PRIVATE-KEY]'

export const claudeDir = () => join(homedir(), '.claude')

// As long as the key, so every other byte keeps its offset. In a session-env
// file it leaves an invalid key behind, which the CLI refuses rather than falling
// back to Buzz Desktop's identity.
const replacementFor = (key) => Buffer.from(`${MARK}${'*'.repeat(key.length)}`.slice(0, key.length))

const offsetsOf = (buffer, needle) => {
  const found = []
  for (let at = buffer.indexOf(needle); at !== -1; at = buffer.indexOf(needle, at + needle.length)) found.push(at)
  return found
}

// [{ file, offsets, stat }] for every regular file under root holding the key.
export const findKeyFiles = (root, key) => {
  const needle = Buffer.from(key)
  const hits = []
  const walk = (dir) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const file = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules') walk(file)
        continue
      }
      if (!entry.isFile()) continue
      try {
        const stat = statSync(file)
        if (stat.size < needle.length || stat.size > MAX_BYTES) continue
        const offsets = offsetsOf(readFileSync(file), needle)
        if (offsets.length > 0) hits.push({ file, offsets, stat })
      } catch {
        // vanished or unreadable
      }
    }
  }
  walk(root)
  return hits
}

// Writes over the key where it stands: no truncation and no new inode, so a
// process appending to the file meanwhile loses nothing. The old times go back
// on, or every transcript touched would jump to the top of `claude -r`.
const redact = ({ file, offsets, stat }, replacement) => {
  const fd = openSync(file, 'r+')
  try {
    for (const offset of offsets) writeSync(fd, replacement, 0, replacement.length, offset)
  } finally {
    closeSync(fd)
  }
  utimesSync(file, stat.atime, stat.mtime)
}

const areaOf = (root, file) => {
  const parts = relative(root, file).split(sep)
  if (parts.length === 1) return '~/.claude 下的文件'
  return parts[0] === 'projects' ? 'projects（会话 transcript）' : parts[0]
}

export const cmdScrub = (args) => {
  const key = readEnvFile().BUZZ_PRIVATE_KEY
  if (!key || key === KEY_PLACEHOLDER || key.length < 32) {
    console.error(color.bad('env 文件里没有私钥，不知道要找什么'))
    return 1
  }
  const dryRun = args['dry-run'] === true
  const root = claudeDir()
  const now = Date.now()
  const replacement = replacementFor(key)
  const areas = new Map()
  const skipped = []
  const failed = []
  for (const hit of findKeyFiles(root, key)) {
    if (now - hit.stat.mtimeMs < RECENT_MS) {
      skipped.push(hit)
      continue
    }
    if (!dryRun) {
      try {
        redact(hit, replacement)
      } catch (error) {
        failed.push({ hit, why: error?.code || error?.message || String(error) })
        continue
      }
    }
    const area = areaOf(root, hit.file)
    const row = areas.get(area) || { files: 0, places: 0 }
    row.files += 1
    row.places += hit.offsets.length
    areas.set(area, row)
  }

  console.log(`在 ${root} 里找这个 profile 的私钥（只数次数，不打印）`)
  if (areas.size === 0 && skipped.length === 0 && failed.length === 0) {
    console.log(color.ok('  一处都没有'))
    return 0
  }
  for (const [area, row] of areas)
    console.log(`  ${area.padEnd(28)} ${String(row.files).padStart(4)} 个文件 ${String(row.places).padStart(5)} 处  ${dryRun ? color.dim('（--dry-run，没改）') : color.ok('已覆盖')}`)
  if (skipped.length > 0) {
    console.log(color.warn(`  跳过 ${skipped.length} 个 10 分钟内写过的文件（可能是正在用的会话），过后再跑一次:`))
    for (const { file } of skipped) console.log(color.dim(`    ${relative(root, file)}`))
  }
  for (const { hit, why } of failed) console.log(color.bad(`  没改成 ${relative(root, hit.file)}: ${why}`))
  if (!dryRun && areas.size > 0) {
    // Claude Code reads session-env when a session starts, not on every call.
    console.log(color.dim('  正在运行的会话，内存里还是旧环境：compact、resume 或重开之后，命令行里才不再有私钥。'))
  }
  return failed.length > 0 ? 1 : 0
}
