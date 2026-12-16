import { ARCHIVE_UNDO_WINDOW_S, RUNTIME } from './constants.js'
import { hostOf, nowSeconds, t } from './format.js'
import { currentLang } from './host.js'

// The Delete safety net: Desktop's Delete archives the agent, then asks us.

// When each agent was last seen not archived. Desktop's Delete reads the
// archive state just before it archives, so a fresh "not archived" right
// before an archive means that Delete made it.
export const createArchiveMemory = () => {
  const clear = new Map()
  return {
    note(pubkey, state, at) {
      if (state === 'not-archived') clear.set(pubkey, at)
    },
    lastClear: (pubkey) => clear.get(pubkey) ?? null,
  }
}

// 'undo' the archive Delete just made, 'keep' one that was there before, or
// 'none' to do.
export const undoDecision = ({ state, lastClear, now, sameCommunity }) => {
  if (!sameCommunity || state !== 'archived') return 'none'
  return lastClear !== null && now - lastClear <= ARCHIVE_UNDO_WINDOW_S ? 'undo' : 'keep'
}

// Desktop shows this after "<name> was hidden in this community, but couldn't
// be shut down: " and adds ". It may still be running…", so it says "it" and
// ends without a full stop.
export const removeMessage = (lang, outcome, error = '') => {
  const middle = { undone: 'remote.remove.undone', kept: 'remote.remove.kept', failed: 'remote.remove.failed' }[outcome]
  const parts = [t(lang, 'remote.remove.base'), ...(middle ? [t(lang, middle, { error })] : []), t(lang, 'remote.remove.tail')]
  return parts.join(t(lang, 'sep'))
}

const ourAgentsIn = (context) => (context.agents.snapshot?.().agents ?? []).filter((agent) => agent.type === RUNTIME)

// Watches the community's archive state for Delete's archive (see remove).
export const watchArchives = (context, memory) => {
  let bound = null
  let stopArchives = () => {}
  const note = () => {
    const archives = bound?.archives
    if (!archives?.state) return
    const at = nowSeconds()
    for (const agent of ourAgentsIn(context)) memory.note(agent.pubkey, archives.state(agent.pubkey), at)
  }
  const rebind = () => {
    const session = context.relay.snapshot().session ?? null
    if (session === bound) return
    stopArchives()
    stopArchives = () => {}
    bound = session
    if (session?.archives?.subscribe) stopArchives = session.archives.subscribe(note)
    note()
  }
  const stopRelay = context.relay.subscribe(rebind)
  rebind()
  return () => {
    stopRelay()
    stopArchives()
  }
}

// The hosted type's remove. Desktop has already archived the agent when it
// calls this. Undo that archive if it was this Delete's, then refuse:
// buzz-wake runs it.
export const createRemove = (context, memory) => async ({ pubkey, community, signal }) => {
  const words = currentLang()
  const relay = context.relay.snapshot()
  const archives = relay.session?.archives
  let outcome = 'none'
  let detail = ''
  if (archives?.supported) {
    try {
      await archives.refresh?.()
    } catch {}
    const decision = undoDecision({
      state: archives.state(pubkey),
      lastClear: memory.lastClear(pubkey),
      now: nowSeconds(),
      sameCommunity: hostOf(relay.origin) === hostOf(community),
    })
    if (decision === 'keep') outcome = 'kept'
    if (decision === 'undo') {
      try {
        await archives.request('unarchive', pubkey, signal)
        outcome = 'undone'
      } catch (error) {
        outcome = 'failed'
        detail = error?.message || String(error)
      }
    }
  }
  throw new Error(removeMessage(words, outcome, detail))
}
