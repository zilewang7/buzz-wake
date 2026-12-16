// Every act a view starts, by key, so its progress and result outlive the
// view, and one key never runs twice at once.
// A task: { op, running, step, checks, outcome }.
export const createTasks = (run) => {
  let state = {}
  const cancels = new Map()
  const listeners = new Set()
  const set = (key, change) => {
    state = { ...state, [key]: { ...state[key], ...change } }
    for (const listener of listeners) listener()
  }
  return {
    get: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    // Resolves with the outcome once `after` (such as a re-read) has run too;
    // null when the key is already running.
    start(key, request, { after } = {}) {
      if (state[key]?.running) return Promise.resolve(null)
      set(key, { op: request.op, running: true, step: null, checks: [], outcome: null })
      const handle = run(request, {
        onProgress: (line) => set(key, { step: line.step }),
        onCheck: (line) => set(key, { checks: [...state[key].checks, line] }),
      })
      cancels.set(key, handle.cancel)
      return handle.done.then(async (outcome) => {
        try {
          await after?.(outcome)
        } catch {
          // A failed re-read leaves the last snapshot; the outcome stands.
        }
        cancels.delete(key)
        set(key, { running: false, step: null, outcome })
        return outcome
      })
    },
    cancel: (key) => cancels.get(key)?.(),
  }
}

export const taskKey = (profile, what) => `${profile.slug}:${what}`
