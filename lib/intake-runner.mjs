// The provider's side of the intake child: queue
// what the subscription hands over, run one child per batch, and make sure a
// child that dies or hangs loses nothing — what it claimed but never finished
// is unclaimed, retried once, then left to the poll.
//
// The child runs in a process group of its own: launchd kills the job's group
// when the provider exits, and a child killed between claim and delivery would
// leave a claim nobody takes back. Detached, it finishes its batch instead.

import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { isClaimed, unclaim } from './claim.mjs'

const CLI = fileURLToPath(new URL('./cli.mjs', import.meta.url))
const short = (hex) => String(hex || '').slice(0, 8)

// opts: node, env, log, timeoutMs(n), cli (tests), onBatch(result)
export const createIntakeRunner = ({ node = process.execPath, env, log = () => {}, timeoutMs = (count) => 60_000 + 12_000 * count, cli = CLI, onBatch = () => {} }) => {
  const queue = []
  let scheduled = false
  let running = false
  let stopped = false
  let failures = 0

  const runChild = (batch) =>
    new Promise((resolve) => {
      const done = new Map()
      const claimed = new Set()
      let buffered = ''
      let stderr = ''
      let settled = false
      const child = spawn(node, [cli, 'internal-intake'], { stdio: ['pipe', 'pipe', 'pipe'], env: typeof env === 'function' ? env() : env, detached: true })
      const finish = (code, signal) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve({ code, signal, done, claimed, stderr: stderr.slice(-400) })
      }
      const timer = setTimeout(() => {
        log(`intake 子进程超时（${batch.length} 条），杀掉`)
        // The whole group: a hung gate lookup or osascript goes with it.
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {
          child.kill('SIGKILL')
        }
      }, timeoutMs(batch.length))
      child.on('error', (error) => {
        stderr += String(error?.message || error)
        finish(null, 'spawn-error')
      })
      // A child that exits early makes the write fail with EPIPE; unheard, that
      // error would crash the provider.
      child.stdin.on('error', () => {})
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk) => {
        buffered += chunk
        const lines = buffered.split('\n')
        buffered = lines.pop()
        for (const line of lines) {
          try {
            const record = JSON.parse(line)
            if (typeof record?.id !== 'string') continue
            if (record.claimed === true) claimed.add(record.id)
            else done.set(record.id, record.outcome)
          } catch {
            // not ours
          }
        }
      })
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk) => {
        stderr = (stderr + chunk).slice(-2000)
      })
      child.on('close', finish)
      child.stdin.end(JSON.stringify(batch))
    })

  // What a dead child claimed but never finished is taken back, so the retry,
  // or the poll, can still deliver it. Only its own claims: one the poll made
  // meanwhile is the poll's delivery, and taking it back would deliver twice.
  const release = (items, claimed) => {
    for (const item of items) {
      if (!claimed.has(item.raw.id)) continue
      try {
        if (isClaimed(item.raw.id)) unclaim(item.raw.id)
      } catch (error) {
        log(`撤销认领 ${short(item.raw?.id)} 失败：${error?.message || error}`)
      }
    }
  }

  const runBatch = async (batch) => {
    for (let attempt = 1; attempt <= 2 && batch.length > 0; attempt += 1) {
      const result = await runChild(batch)
      const unfinished = batch.filter((item) => !result.done.has(item.raw.id))
      if (result.code === 0 && unfinished.length === 0) {
        onBatch({ ok: true, count: batch.length, outcomes: [...result.done.values()] })
        return
      }
      failures += 1
      log(`intake 子进程失败（exit ${result.code ?? result.signal}，${unfinished.length}/${batch.length} 条没做完）${result.stderr ? `：${result.stderr.replace(/\s+/g, ' ').slice(0, 200)}` : ''}`)
      release(unfinished, result.claimed)
      batch = unfinished
    }
    if (batch.length > 0) {
      // The poll's gate knows no siblings and no workflow owners: what it
      // refuses of these is lost, so say each one.
      log(`intake 放弃 ${batch.map((item) => short(item.raw.id)).join(' ')}，交给补拉（补拉不认 sibling 和 workflow 归属，这类消息会被它拒掉）`)
      onBatch({ ok: false, count: batch.length, given_up: batch.map((item) => item.raw.id) })
    }
  }

  const pump = async () => {
    if (running || stopped || queue.length === 0) return
    running = true
    try {
      while (queue.length > 0 && !stopped) await runBatch(queue.splice(0))
    } catch (error) {
      log(`intake 调度出错：${error?.stack || error}`)
    } finally {
      running = false
    }
  }

  return {
    // Events arriving in the same tick — a backfill page — go as one batch.
    push: (item) => {
      queue.push(item)
      if (scheduled) return
      scheduled = true
      setImmediate(() => {
        scheduled = false
        void pump()
      })
    },
    failures: () => failures,
    idle: () => !running && queue.length === 0,
    stop: () => {
      stopped = true
    },
  }
}
