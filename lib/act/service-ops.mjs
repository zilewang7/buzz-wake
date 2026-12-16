// The long operations of `buzzwake desktop act`:
// restarting the services, signing in to Builderlab again, and a full
// doctor run. Each reuses what the terminal commands do, reports its steps as
// progress lines, and puts only buzz-wake's own words in a failure.

import { AdapterError } from '../builderlab.mjs'
import { providerEnv } from '../cli-env.mjs'
import { loginAndEnroll, openInBrowser } from '../fa-login.mjs'
import { intakeMode, loadInstall, readEnvFile } from '../install-info.mjs'
import { paths } from '../paths.mjs'
import { agentIdentity } from '../provider.mjs'
import { providerPid, restartProvider } from '../provider-service.mjs'
import { readSubscribeState } from '../subscribe-state.mjs'
import { doctorChecks } from '../cmd/doctor.mjs'
import { restartSidecar, serviceRunning } from '../cmd/service.mjs'
import { failure } from './protocol.mjs'

export const RESTART_TIMEOUT_MS = 20_000
const POLL_MS = 250

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// What restartServices needs from launchd and the disk, swapped out by tests.
export const serviceDeps = () => {
  const subscribed = intakeMode() === 'subscribe'
  return {
    subscribed,
    restart: subscribed ? restartProvider : restartSidecar,
    // The new process's provider.env, not the one the old process left behind.
    providerUp: () => {
      const pid = providerPid()
      return Boolean(pid) && readEnvFile(paths.providerEnv).BUZZWAKE_PROVIDER_PID === String(pid) && Boolean(providerEnv())
    },
    subscription: () => ({ pid: providerPid(), status: readSubscribeState().status }),
    sidecarUp: () => Boolean(serviceRunning().pid),
    sleep,
    now: () => Date.now(),
  }
}

// The subscription of the running provider: live, given up, or not there yet (null).
const subscriptionVerdict = ({ pid, status }) => {
  if (!pid || status.pid !== pid) return null
  if (status.state === 'live') return 'live'
  if (status.state === 'disabled') return 'disabled'
  return status.auth_rejected ? 'rejected' : null
}

const STOPPED = {
  disabled: '订阅加载失败或已熔断，看 buzzwake logs --subscriber',
  rejected: 'relay 拒绝了订阅的 AUTH，看 buzzwake fi status',
}

// Under intake=subscribe: kickstart the provider, wait for its provider.env,
// then for its subscription to go live. Otherwise the sidecar, until it runs.
// All within timeoutMs. progress(step) is awaited.
export const restartServices = async (progress, deps, timeoutMs = RESTART_TIMEOUT_MS) => {
  const deadline = deps.now() + timeoutMs
  const until = async (check) => {
    for (;;) {
      const found = check()
      if (found || deps.now() >= deadline) return found || null
      await deps.sleep(POLL_MS)
    }
  }
  await progress('restarting')
  if (!deps.restart().ok) return failure('failed', { message: deps.subscribed ? 'provider 没能重启，看 buzzwake doctor' : 'sidecar 没能重启，看 buzzwake doctor' })
  if (!deps.subscribed) return (await until(deps.sidecarUp)) ? { ok: true, changed: true, running: true } : failure('timeout', { step: 'restarting' })
  await progress('waiting-provider')
  if (!(await until(deps.providerUp))) return failure('timeout', { step: 'waiting-provider' })
  await progress('waiting-subscription')
  const verdict = await until(() => subscriptionVerdict(deps.subscription()))
  if (!verdict) return failure('timeout', { step: 'waiting-subscription' })
  if (verdict !== 'live') return failure('failed', { message: STOPPED[verdict] })
  return { ok: true, changed: true, running: true }
}

// Adapter error codes the page can act on, and what to tell the user otherwise.
const LOGIN_FAILED = {
  'clock-skew': '本机时钟和 Builderlab 对不上，校时后再登录',
  'login-refused': 'Builderlab 拒绝了这次登录',
  network: '连不上 Builderlab',
}

const faLogin = async (request, { progress }) => {
  const identity = agentIdentity()
  if (identity.problem) return failure('failed', { message: identity.problem })
  try {
    const done = await loginAndEnroll({ identity, open: openInBrowser, onStep: (step) => progress(step) })
    return { ok: true, changed: true, grant_expires_at: done.expiresIn ? done.enrolledAt + done.expiresIn : null }
  } catch (error) {
    if (!(error instanceof AdapterError)) throw error
    if (error.code === 'timeout' || error.code === 'owner-mismatch') return failure(error.code)
    return failure('failed', { reason: error.code, message: LOGIN_FAILED[error.code] || '登录或办授权没成功，看 buzzwake fi status' })
  }
}

// doctor's fix, when it is a command the manager can run itself.
const FIX_ACTIONS = [
  [/^buzzwake (re)?start\b/, { op: 'services.restart' }],
  [/^buzzwake fi login\b/, { op: 'fa.login' }],
  [/^buzzwake forget --gone\b/, { op: 'sessions.forget_gone' }],
]

export const fixAction = (result) => {
  if (result.status === 'ok' || typeof result.fix !== 'string') return null
  const commands = result.fix.split('；').map((part) => part.trim())
  return FIX_ACTIONS.find(([command]) => commands.some((part) => command.test(part)))?.[1] || null
}

// Each check as it finishes; a failing check is a finding, not a failed run.
const doctorRun = async (request, { progress, emit }) => {
  await progress('checking')
  const counts = { ok: 0, warn: 0, fail: 0 }
  for (const run of doctorChecks(loadInstall())) {
    for (const result of [run()].flat()) {
      counts[result.status] += 1
      await emit({ type: 'check', name: result.name, status: result.status, detail: result.detail, action: fixAction(result) })
    }
  }
  return { ok: true, counts }
}

export const serviceOps = {
  'services.restart': (request, { progress }) => restartServices(progress, serviceDeps()),
  'fa.login': faLogin,
  'doctor.run': doctorRun,
}
