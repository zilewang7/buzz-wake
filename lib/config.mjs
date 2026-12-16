import { paths } from './paths.mjs'
import { readJson } from './util.mjs'
import { updateJsonFile } from './json-file.mjs'

export const RESUME_MODES = ['off', 'notify', 'ask', 'auto']
export const DEFAULT_TARGETS = ['newest', 'none']

export const DEFAULT_RESUME = {
  // auto is safe as a default because a session reached through the global
  // fallback never opens a window (see deliver.mjs) — only channels you
  // explicitly bound can, and binding is a deliberate act. notify would be
  // strictly weaker than ask: neither opens a window, but notify doesn't even
  // tell you which session to resume.
  mode: 'auto',
  terminal: 'warp',
  cooldown_seconds: 600,
  max_windows_per_hour: 3,
  quiet_hours: null,
  skip_when_locked: true,
  command_template: 'claude -r {{session_id}} "$(cat {{prompt_file}})"',
  continue_template: 'claude -c "$(cat {{prompt_file}})"',
}

// kind 9 = channel message, 45001/45003 = forum post/comment.
// kind 7 (reactions) is deliberately absent: a 👀 should never wake a session.
// Reactions on our own messages arrive by a separate read-only poll instead,
// and never wake anything (lib/acks.mjs).
export const DEFAULT_KINDS = [9, 45001, 45003]

// Its own key rather than adding 7 to kinds: older spools re-read kinds on
// every prompt and their gate would pass a reaction as "a reply to me".
export const DEFAULT_REACTIONS = { enabled: true }

export const DEFAULT_CONFIG = {
  version: 1,
  default: 'newest',
  notify_desktop: true,
  kinds: [...DEFAULT_KINDS],
  reactions: { ...DEFAULT_REACTIONS },
  resume_defaults: { ...DEFAULT_RESUME },
  rules: [],
}

// routes.json as the router reads it: the stored file with defaults filled in.
export const configFrom = (stored) => {
  if (!stored) return { ...DEFAULT_CONFIG, reactions: { ...DEFAULT_REACTIONS }, resume_defaults: { ...DEFAULT_RESUME } }
  const reactions = stored.reactions && typeof stored.reactions === 'object' ? stored.reactions : {}
  return {
    ...DEFAULT_CONFIG,
    ...stored,
    kinds: Array.isArray(stored.kinds) ? stored.kinds : [...DEFAULT_KINDS],
    reactions: { ...DEFAULT_REACTIONS, ...reactions },
    resume_defaults: { ...DEFAULT_RESUME, ...(stored.resume_defaults || {}) },
    rules: Array.isArray(stored.rules) ? stored.rules : [],
  }
}

export const loadConfig = () => configFrom(readJson(paths.routes, null))

// The only writer of routes.json. change(stored) gets the file as stored, without
// defaults, and returns it changed; defaults stay out of the file so they can
// still change underneath it. Options as updateJsonFile.
export const updateRoutes = (change, options) => updateJsonFile(paths.routes, change, { ...options, object: true })

export const resumePolicyFor = (config, rule) => ({
  ...config.resume_defaults,
  ...(rule?.resume || {}),
})

// A rule is identified by channel+from so `bind` can update in place instead
// of stacking duplicates every time it runs.
export const ruleKey = (rule) => `${rule.channel || '*'}|${rule.from || '*'}`

export const upsertRule = (rules, rule) => {
  const key = ruleKey(rule)
  const index = rules.findIndex((existing) => ruleKey(existing) === key)
  return index === -1 ? [...rules, rule] : rules.map((existing, at) => (at === index ? rule : existing))
}

export const removeTargetFromRules = (rules, target) =>
  rules
    .map((rule) => ({ ...rule, to: (rule.to || []).filter((entry) => entry !== target) }))
    .filter((rule) => rule.to.length > 0)

// The rules array of a stored routes.json, [] when it has none.
export const storedRules = (stored) => (Array.isArray(stored.rules) ? stored.rules : [])
