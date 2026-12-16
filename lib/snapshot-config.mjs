// The Desktop manager's view of one profile's configuration:
// the routing rules as stored, with who each would wake right now; the
// author gate; and the channels the agent is in. Who wakes, and which rule hides
// another, is the router's own answer, never a copy of its logic.

import { RESUME_MODES } from './config.mjs'
import { respondMode } from './author-gate.mjs'
import { shadows, targetsFor } from './router.mjs'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const HEX64 = /^[0-9a-f]{64}$/
const RESPOND_TO = ['owner-only', 'allowlist', 'anyone']

const plainObject = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {})

// subscribe.json's known[], then the channels the backfill listed (mention-poll.json).
export const memberChannelsOf = (known, pollChannels) => {
  const byId = new Map()
  for (const channel of known) {
    const id = String(channel?.id || '').toLowerCase()
    if (id) byId.set(id, { id, name: channel.name || null, type: channel.type || null })
  }
  const types = plainObject(pollChannels?.types)
  for (const [raw, name] of Object.entries(plainObject(pollChannels?.names))) {
    const id = raw.toLowerCase()
    const seen = byId.get(id)
    byId.set(id, { id, name: seen?.name || name || null, type: seen?.type || types[id] || null })
  }
  return [...byId.values()]
}

const sessionIds = (answer) => answer.targets.map((target) => target.session.session_id)

// As `routing.resume.put` takes it: "HH:MM-HH:MM", or null.
const quietHoursText = (value) => (Array.isArray(value) && value.length === 2 ? `${value[0]}-${value[1]}` : null)

// The channel a rule names: a uuid as is, a name when it is one the agent is in.
const channelOf = (raw, channels) => {
  if (raw === '*') return null
  const id = raw.trim().toLowerCase()
  if (UUID.test(id)) return channels.find((channel) => channel.id === id) || { id, name: null }
  return channels.find((channel) => channel.name && channel.name.toLowerCase() === id) || null
}

const ruleView = (config, sessions, channels) => (rule, index) => {
  // The raw value, so a write can name the rule exactly as the file does.
  const channel = typeof rule.channel === 'string' && rule.channel ? rule.channel : '*'
  const known = channelOf(channel, channels)
  const to = (Array.isArray(rule.to) ? rule.to : []).filter((selector) => typeof selector === 'string')
  return {
    index,
    channel,
    channel_id: known?.id || null,
    channel_name: known?.name || null,
    from: typeof rule.from === 'string' ? rule.from : null,
    to,
    resume: RESUME_MODES.includes(rule.resume?.mode) ? rule.resume.mode : null,
    shadowed: config.rules.slice(0, index).some((earlier) => earlier && typeof earlier === 'object' && shadows(earlier, rule)),
    picks: sessionIds(targetsFor(config, { ...rule, to }, sessions)),
  }
}

// config: loadConfig(); sessions: allSessions(); revision: routes.json's.
export const routingOf = (config, sessions, channels, revision) => {
  const defaults = config.resume_defaults
  return {
    revision,
    rules: config.rules
      .map((rule, index) => (rule && typeof rule === 'object' ? ruleView(config, sessions, channels)(rule, index) : null))
      .filter(Boolean),
    default: config.default || 'newest',
    default_picks: sessionIds(targetsFor(config, null, sessions)),
    resume_defaults: {
      mode: defaults.mode,
      terminal: defaults.terminal,
      cooldown_seconds: defaults.cooldown_seconds,
      max_windows_per_hour: defaults.max_windows_per_hour,
      quiet_hours: quietHoursText(defaults.quiet_hours),
      skip_when_locked: defaults.skip_when_locked !== false,
    },
  }
}

// What install.json says about who may wake the agent, and what the gate does
// with it (an allowlist with nobody on it lets only the owner through).
export const accessOf = (install, revision) => ({
  revision,
  respond_to: RESPOND_TO.includes(install.respond_to) ? install.respond_to : null,
  effective: respondMode(install),
  peers: (Array.isArray(install.peers) ? install.peers : [])
    .filter((peer) => HEX64.test(String(peer?.pubkey || '').toLowerCase()))
    .map((peer) => ({ pubkey: peer.pubkey.toLowerCase(), name: typeof peer.name === 'string' && peer.name ? peer.name : null })),
})
