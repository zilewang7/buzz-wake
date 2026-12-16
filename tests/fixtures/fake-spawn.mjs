// A stand-in for Desktop's ctx.host.spawn running `buzzwake desktop act`.
// `script(request)` says what the process does with each request:
//   { lines: [object | string], exit: number | null, chunk: n, hold: true }
// Lines go out once stdin closes, cut into `chunk`-character pieces that
// ignore line boundaries. With `hold`, it then waits until killed.
// `reject` makes the spawn itself fail, as an undeclared process does.

export const createFakeSpawn = (script = () => ({ lines: [{ type: 'result', ok: true, changed: true }], exit: 0 })) => {
  const runs = []
  const spawn = async (id, { onStdout } = {}) => {
    const run = { id, input: '', closed: false, killed: false, request: null }
    runs.push(run)
    const plan = script(null, run)
    if (plan?.reject) throw new Error(plan.reject)
    let finish
    const exited = new Promise((resolve) => (finish = resolve))
    const play = () => {
      run.request = JSON.parse(run.input)
      const { lines = [], exit = 0, chunk = 0, hold = false } = script(run.request, run)
      const text = lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n') + (lines.length > 0 ? '\n' : '')
      const size = chunk || text.length || 1
      for (let at = 0; at < text.length; at += size) onStdout?.(text.slice(at, at + size))
      if (!hold) finish(exit)
    }
    return {
      write: async (data) => {
        run.input += data
      },
      end: async (data = '') => {
        run.input += data
        run.closed = true
        setTimeout(play, 0)
      },
      kill: async () => {
        run.killed = true
        finish(null)
      },
      exited,
    }
  }
  return { spawn, runs }
}
