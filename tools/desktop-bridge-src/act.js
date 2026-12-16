// `buzzwake desktop act`, the one way the plugin changes buzz-wake:
// one JSON request on stdin, then JSON lines on stdout, the last one
// always the result.

export const ACT_PROCESS = 'act'

// Whether this buzzwake has act. Without it the plugin only shows.
export const canAct = (snapshot) => snapshot?.act === 1

// Splits stdout into lines: the host's chunks don't follow line boundaries.
export const createLineFramer = (onLine) => {
  let rest = ''
  return {
    push(chunk) {
      const lines = (rest + chunk).split('\n')
      rest = lines.pop()
      for (const line of lines) if (line.trim()) onLine(line)
    },
    end() {
      if (rest.trim()) onLine(rest)
      rest = ''
    },
  }
}

// One output line as a message, or null for anything else.
export const parseActLine = (line) => {
  try {
    const message = JSON.parse(line)
    return message && typeof message === 'object' && typeof message.type === 'string' ? message : null
  } catch {
    return null
  }
}

const actFailure = (code, params = {}) => ({ ok: false, error: { code, params } })
const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

// What a run came to: { ok: true, result } or { ok: false, error: { code, params } }.
// The result line decides; without one, the exit code or the cancel does.
export const actOutcome = ({ spawnError = null, result = null, exit = null, cancelled = false }) => {
  if (spawnError !== null) return actFailure('cannot-start', { message: spawnError })
  if (result?.ok === false)
    return actFailure(typeof result.error?.code === 'string' ? result.error.code : 'failed', isRecord(result.error?.params) ? result.error.params : {})
  if (result?.ok === true) return exit === 0 ? { ok: true, result } : actFailure('bad-exit', { exit })
  if (cancelled) return actFailure('cancelled')
  if (exit === 2) return actFailure('invalid')
  return actFailure('no-result', { exit })
}

// Runs one request through ctx.host.spawn. `done` settles with the outcome
// and never rejects; `cancel` kills the process, which writes nothing more.
export const startAct = (spawn, request, { onProgress = () => {}, onCheck = () => {} } = {}) => {
  let proc = null
  let cancelled = false
  let result = null
  const framer = createLineFramer((line) => {
    const message = parseActLine(line)
    if (message?.type === 'progress') onProgress(message)
    else if (message?.type === 'check') onCheck(message)
    else if (message?.type === 'result') result = message
  })
  const done = (async () => {
    try {
      proc = await spawn(ACT_PROCESS, { onStdout: (text) => framer.push(text) })
    } catch (error) {
      return actOutcome({ spawnError: error?.message || String(error) })
    }
    if (cancelled) void proc.kill()
    else
      try {
        await proc.write(JSON.stringify(request))
        await proc.end()
      } catch {
        // It ended before reading everything; its output and exit say why.
      }
    const exit = await proc.exited
    framer.end()
    return actOutcome({ result, exit, cancelled })
  })()
  return {
    done,
    cancel() {
      if (cancelled) return
      cancelled = true
      if (proc) void proc.kill()
    },
  }
}

// ------------------------------------------------ requests

const actRequest = (slug, op, params = {}) => ({ act: 1, profile: slug, op, ...params })

// "HH:MM-HH:MM" or null, from routes.json's ["HH:MM", "HH:MM"] or that text.
export const quietHoursText = (value) => {
  if (Array.isArray(value) && value.length === 2) return `${value[0]}-${value[1]}`
  return typeof value === 'string' && /^\d{2}:\d{2}-\d{2}:\d{2}$/.test(value) ? value : null
}

export const ruleRequest = (slug, base, rule) =>
  actRequest(slug, 'routing.rule.put', { base, channel: rule.channel, to: rule.to, resume: rule.resume ?? null, from: rule.from ?? null })
export const ruleDeleteRequest = (slug, base, channel) => actRequest(slug, 'routing.rule.delete', { base, channel })
export const defaultRequest = (slug, base, selector) => actRequest(slug, 'routing.default.put', { base, selector })
// `change` holds only the fields to set: mode, terminal, quiet_hours.
export const resumeRequest = (slug, base, change) => actRequest(slug, 'routing.resume.put', { base, ...change })
export const accessRequest = (slug, base, { respond_to, peers }) =>
  actRequest(slug, 'access.put', {
    base,
    respond_to,
    peers: peers.map(({ pubkey, name }) => ({ pubkey, name: typeof name === 'string' && name ? name.slice(0, 64) : null })),
  })
// An action from health.items or a checkup line, for this profile.
export const actionRequest = (slug, action) => actRequest(slug, action.op, Object.fromEntries(Object.entries(action).filter(([key]) => key !== 'op')))

const ruleFor = (profile, channel) => profile.routing.rules.find((rule) => rule.channel === channel)

// For each kind of change: the request that puts back what `profile` held
// before it, written against the revision the change produced.
const UNDO = {
  'routing.rule.put': (profile, change, base) => {
    const before = ruleFor(profile, change.channel)
    return before ? ruleRequest(profile.slug, base, before) : ruleDeleteRequest(profile.slug, base, change.channel)
  },
  'routing.rule.delete': (profile, change, base) => {
    const before = ruleFor(profile, change.channel)
    return before ? ruleRequest(profile.slug, base, before) : null
  },
  'routing.default.put': (profile, change, base) => defaultRequest(profile.slug, base, profile.routing.default),
  'routing.resume.put': (profile, change, base) => {
    const before = profile.routing.resume_defaults
    const old = { mode: before.mode, terminal: before.terminal, quiet_hours: quietHoursText(before.quiet_hours) }
    return resumeRequest(profile.slug, base, Object.fromEntries(Object.keys(old).filter((key) => key in change).map((key) => [key, old[key]])))
  },
  // A respond_to never set reads as what the gate does now.
  'access.put': (profile, change, base) =>
    accessRequest(profile.slug, base, { respond_to: profile.access.respond_to ?? profile.access.effective, peers: profile.access.peers }),
}

// The undo for `change`, made from `profile` as it was before; null when
// there is nothing to undo.
export const undoRequest = (change, profile, result) => {
  if (!result?.changed || typeof result.revision !== 'string') return null
  return UNDO[change.op]?.(profile, change, result.revision) ?? null
}
