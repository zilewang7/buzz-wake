// `buzzwake desktop act`: the Desktop plugin's write channel.
// One JSON request on stdin; JSON lines on
// stdout, the last always a result; exit 0 done, 1 failed, 2 invalid request.
// Never prints a key, a token, an env value or message text.

import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { listProfiles } from '../profiles.mjs'
import { MAX_REQUEST_BYTES, failure, parseRequest } from './protocol.mjs'
import { configOps } from './config-ops.mjs'
import { sessionOps } from './session-ops.mjs'

const CLI = fileURLToPath(new URL('../cli.mjs', import.meta.url))

// Resolves once the line is handed to the pipe, so a following exit loses nothing.
const emit = (line) => new Promise((resolve) => process.stdout.write(`${JSON.stringify(line)}\n`, resolve))
const progress = (step, params = {}) => emit({ type: 'progress', step, params })

// Loaded only for the ops that need them: doctor and the login code are large.
const opFor = async (op) => {
  if (Object.hasOwn(configOps, op)) return configOps[op]
  if (Object.hasOwn(sessionOps, op)) return sessionOps[op]
  return (await import('./service-ops.mjs')).serviceOps[op]
}

// The request text, or null past the size limit: the rest is drained, not kept.
const readRequest = async () => {
  const chunks = []
  let size = 0
  for await (const chunk of process.stdin) {
    size += chunk.length
    if (size <= MAX_REQUEST_BYTES) chunks.push(chunk)
  }
  return size <= MAX_REQUEST_BYTES ? Buffer.concat(chunks).toString('utf8') : null
}

const finish = async (outcome) => {
  await emit({ type: 'result', ...outcome })
  return outcome.ok ? 0 : 1
}

// Another profile's files sit behind its own BUZZWAKE_HOME, fixed when a process
// starts: a child with that home runs the request. Its lines pass through; if
// it dies without a result, this process says so.
const delegate = (profile, input) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, 'desktop', 'act'], {
      env: { ...process.env, BUZZWAKE_HOME: profile.home },
      stdio: ['pipe', 'pipe', 'inherit'],
    })
    const forward = (signal) => child.kill(signal)
    process.on('SIGTERM', forward)
    process.on('SIGINT', forward)
    let tail = ''
    child.stdout.on('data', (chunk) => {
      process.stdout.write(chunk)
      tail = `${tail}${chunk}`.split('\n').slice(-2).join('\n')
    })
    child.on('close', async (code) => {
      const sawResult = tail.trim().split('\n').pop().includes('"type":"result"')
      if (sawResult) resolve(code ?? 1)
      else resolve(await finish(failure('failed', { message: `profile ${profile.slug} 的进程没给出结果就退出了` })))
    })
    child.stdin.end(input)
  })

export const runAct = async () => {
  const input = await readRequest()
  const parsed = input === null ? { error: failure('invalid', { field: null, reason: 'too-large' }).error } : parseRequest(input)
  if (parsed.error) {
    await finish({ ok: false, error: parsed.error })
    return 2
  }
  const { request } = parsed
  const profile = listProfiles().find((candidate) => candidate.slug === request.profile)
  if (!profile) {
    await finish(failure('invalid', { field: 'profile', reason: 'unknown' }))
    return 2
  }
  if (!profile.current) return delegate(profile, input)
  const run = await opFor(request.op)
  try {
    return await finish(await run(request, { emit, progress }))
  } catch (error) {
    // A bug of ours, not an answer: its message is our own text.
    return finish(failure('failed', { message: `buzz-wake 出错：${String(error?.message || error).slice(0, 200)}` }))
  }
}
