import { execFileSync } from 'node:child_process'
import { color } from '../args.mjs'
import { intakeMode, loadInstall, updateInstall } from '../install-info.mjs'
import { busyNote } from '../json-file.mjs'
import { cliEnv } from '../cli-env.mjs'
import { cmdRestart } from './service.mjs'

const HEX64 = /^[0-9a-f]{64}$/i

// `users get` with no argument returns your own profile only, so a name has to be
// searched for explicitly — matching on that one-element list never resolved
// anything, which quietly made `peer add <显示名>` hex-only.
const searchUsers = (name) => {
  const env = cliEnv()
  const raw = execFileSync('buzz', ['--format', 'compact', 'users', 'get', '--name', name], {
    encoding: 'utf8',
    env,
  })
  return JSON.parse(raw)
}

// Accept a hex pubkey or a display name; names are resolved through the relay.
// Returns { peer } on success, or { candidates } when the name is a substring of
// several — picking the first would put a stranger on the allowlist, which is the
// one list in here that must never be guessed at.
const resolvePeer = (input) => {
  if (HEX64.test(input)) return { peer: { pubkey: input.toLowerCase(), name: null } }
  let users = []
  try {
    users = searchUsers(input)
  } catch {
    return { candidates: [] } // relay unreachable
  }
  const exact = users.find((user) => user.display_name?.toLowerCase() === input.toLowerCase())
  const hit = exact || (users.length === 1 ? users[0] : null)
  if (!hit) return { candidates: users }
  return { peer: { pubkey: hit.pubkey, name: hit.display_name } }
}

// The subscription's intake child reads install.json for every batch, so under
// intake=subscribe a change needs no restart; buzz-acp reads it only at start.
const applyPeers = (install) => {
  if (intakeMode(install) === 'subscribe') {
    console.log(color.dim('下一条消息起生效（intake=subscribe，不用重启）'))
    return 0
  }
  console.log(color.dim('重启 sidecar 生效…'))
  return cmdRestart()
}

const refuse = (text) => {
  console.error(color.bad(text))
  return 1
}

export const cmdPeer = async (args) => {
  const action = args._[1] || 'list'
  const install = loadInstall()
  const peers = Array.isArray(install.peers) ? install.peers : []

  if (action === 'list') {
    console.log(`作者门禁: ${install.respond_to || 'owner-only'}`)
    if (peers.length === 0) console.log(color.dim('白名单为空 —— 只有你的 owner 能叫醒你'))
    for (const peer of peers) console.log(`  ${peer.pubkey}${peer.name ? `  ${peer.name}` : ''}`)
    return 0
  }

  const input = args._[2]
  if (!input) {
    console.error('用法: buzzwake peer add|rm <pubkey 或 显示名>')
    return 1
  }

  if (action === 'add') {
    // Before the lock: a name is looked up on the relay.
    const { peer: resolved, candidates } = resolvePeer(input)
    if (!resolved) {
      if (candidates.length > 0) {
        console.error(color.bad(`"${input}" 匹配到 ${candidates.length} 个人，说清楚是哪个:`))
        for (const user of candidates)
          console.error(`  ${user.pubkey}  ${user.display_name || '(无名)'}`)
      } else {
        console.error(color.bad(`解析不出 "${input}"。给一个 64 位 hex pubkey，或确认 relay 可达。`))
      }
      return 1
    }
    let already = false
    const written = updateInstall((current) => {
      const list = Array.isArray(current.peers) ? current.peers : []
      already = list.some((peer) => peer.pubkey === resolved.pubkey)
      if (already) return undefined
      // Adding a peer must not narrow an `anyone` gate — that would be a downgrade
      // nobody asked for, and the allowlist is ignored under anyone anyway.
      return { ...current, peers: [...list, resolved], respond_to: current.respond_to === 'anyone' ? 'anyone' : 'allowlist' }
    })
    if (!written.ok) return refuse(busyNote('install.json'))
    if (already) {
      console.log(color.dim('已经在白名单里了'))
      return 0
    }
    console.log(`${color.ok('已加入白名单')} ${resolved.name || ''} ${resolved.pubkey}`)
    return applyPeers(written.value)
  }

  if (action === 'rm') {
    const written = updateInstall((current) => {
      const list = Array.isArray(current.peers) ? current.peers : []
      const next = list.filter((peer) => peer.pubkey !== input.toLowerCase() && peer.name !== input)
      return next.length === list.length ? undefined : { ...current, peers: next }
    })
    if (!written.ok) return refuse(busyNote('install.json'))
    if (!written.changed) {
      console.error(color.bad('白名单里没有这个人'))
      return 1
    }
    console.log(color.ok('已移除'))
    return applyPeers(written.value)
  }

  console.error(`未知子命令 ${action}`)
  return 1
}
