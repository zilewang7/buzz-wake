// Which channels the subscription follows: every
// channel we are a member of and every DM, minus archived ones — what buzz-acp
// subscribes to. Read through the buzz CLI, like the poll does, but
// asynchronously: this runs inside the provider, which must never block.

import { execFile } from 'node:child_process'

const CLI_TIMEOUT_MS = 15_000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export const runBuzzJson = (buzz, env, args) =>
  new Promise((resolve) => {
    execFile(buzz, ['--format', 'json', ...args], { encoding: 'utf8', env, timeout: CLI_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        const detail = String(stderr || '').trim().replace(/\s+/g, ' ').slice(0, 160)
        resolve({ ok: false, message: `exit ${error.killed ? 'timeout' : error.code}${detail ? ` ${detail}` : ''}` })
        return
      }
      try {
        resolve({ ok: true, data: JSON.parse(stdout) })
      } catch {
        resolve({ ok: false, message: 'unparseable output' })
      }
    })
  })

// A lister that remembers channel types: they never change, and a CLI older
// than 1.0 does not print them in `channels list`, so each unknown one costs a
// search. { ok, channels: [{ id, name, type }] } or { ok: false, message }.
export const channelLister = ({ run }) => {
  const types = new Map()
  const lookUpType = async (id, name) => {
    if (!name) return null
    const found = await run(['channels', 'search', '--query', name, '--exact', '--include-archived'])
    if (!found.ok || !Array.isArray(found.data)) return null
    const match = found.data.find((channel) => String(channel?.channel_id || '').toLowerCase() === id)
    return typeof match?.channel_type === 'string' ? match.channel_type.toLowerCase() : null
  }
  return async () => {
    const list = await run(['channels', 'list', '--member'])
    if (!list.ok || !Array.isArray(list.data)) return { ok: false, message: `channels list ${list.message || '没返回列表'}` }
    const dms = await run(['dms', 'list', '--limit', '200'])
    if (!dms.ok || !Array.isArray(dms.data)) return { ok: false, message: `dms list ${dms.message || '没返回列表'}` }
    const byId = new Map()
    for (const channel of list.data) {
      const id = String(channel?.channel_id || '').toLowerCase()
      if (!UUID.test(id) || channel.archived === true) continue
      if (typeof channel.channel_type === 'string') types.set(id, channel.channel_type.toLowerCase())
      byId.set(id, { id, name: String(channel.name || ''), type: types.get(id) || null })
    }
    for (const dm of dms.data) {
      const id = String(dm?.dm_id || '').toLowerCase()
      if (!UUID.test(id)) continue
      types.set(id, 'dm')
      byId.set(id, { id, name: byId.get(id)?.name || '', type: 'dm' })
    }
    for (const channel of byId.values()) {
      if (channel.type) continue
      const type = await lookUpType(channel.id, channel.name)
      if (type) {
        types.set(channel.id, type)
        channel.type = type
      }
    }
    return { ok: true, channels: [...byId.values()] }
  }
}
