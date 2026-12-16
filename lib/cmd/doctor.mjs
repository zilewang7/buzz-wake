import { existsSync, readdirSync, statSync } from 'node:fs'
import { execFileSync, spawnSync } from 'node:child_process'
import { join, dirname, resolve } from 'node:path'
import { color } from '../args.mjs'
import { paths, claudeSettings } from '../paths.mjs'
import { readJson, readText, nowSeconds } from '../util.mjs'
import { POLL_SECONDS, readAckState } from '../acks.mjs'
import { MENTION_POLL_SECONDS, pollFailing, readPollState } from '../mention-poll.mjs'
import { linkState, readLogTail } from '../sidecar-log.mjs'
import { DOWN_AFTER_SECONDS } from '../health.mjs'
import { loadConfig } from '../config.mjs'
import { resolveSelector } from '../router.mjs'
import {
  loadInstall,
  readEnvFile,
  toWebsocketUrl,
  profileSlug,
  LAUNCHD_LABEL,
  existsExact,
  findBinary,
  FETCH_HINT,
  intakeMode,
} from '../install-info.mjs'
import { listProfiles, plistHome } from '../profiles.mjs'
import { allSessions, readMeta, sessionState, watcherArmed } from '../sessions.mjs'
import { serviceRunning, plistPath, readSidecarExecTarget } from './service.mjs'
import { terminalAvailable } from '../terminals.mjs'
import { describe, registryExists, findAgent } from '../desktop.mjs'
import { buzzApp, isAppExecutable, v1Hosting, V1_IDENTITIES } from '../buzz-app.mjs'
import { sessionKeyState, wrapperPaths, wrapperTarget, gitHelperKey, globalGitHelpers } from '../session-identity.mjs'
import { claudeDir, findKeyFiles } from './scrub.mjs'
import { agentIdentity } from '../provider.mjs'
import { grantExpiry, hasSession, readGrant, readStatus } from '../fi-store.mjs'
import { providerEnv } from '../cli-env.mjs'
import { providerPid } from '../provider-service.mjs'
import { readSubscribeState } from '../subscribe-state.mjs'

const ok = (name, detail) => ({ name, status: 'ok', detail })
const warn = (name, detail, fix) => ({ name, status: 'warn', detail, fix })
const fail = (name, detail, fix) => ({ name, status: 'fail', detail, fix })

// Every other line below is about *this* profile, so say which one that is before
// saying anything else — on a two-identity machine a green doctor is meaningless
// until you know whose doctor it is.
const checkProfile = () => {
  const home = resolve(paths.home)
  const others = listProfiles().filter((profile) => !profile.current)
  const detail = `${profileSlug()}  ${home} → ${LAUNCHD_LABEL}${others.length > 0 ? `（另有 ${others.length} 个 profile）` : ''}`
  // Two dirs with the same basename derive the same label, and the second install
  // overwrote the first one's plist without a word.
  const owner = plistHome(LAUNCHD_LABEL)
  if (owner && resolve(owner) !== home)
    return warn(
      'profile',
      `${detail}；但这个 label 的 plist 指向 ${owner} —— label 撞车了`,
      '把其中一个 profile 换成不同的目录名再重装；buzzwake profiles 看是谁占着',
    )
  return ok('profile', detail)
}

const checkBinaries = (install) => {
  // existsSync answers for case-insensitive APFS: Contents/MacOS/buzz, which every
  // 0.5.x install recorded, "exists" on 1.0 because the GUI binary Buzz does.
  if (isAppExecutable(install.buzz))
    return fail(
      '二进制',
      `install.json 的 buzz 指向 Buzz 主程序（${install.buzz}），每次调用都会把 Buzz 窗口拉到前台`,
      `把 install.json 的 buzz 改成 ${findBinary('buzz') || '/Applications/Buzz.app/Contents/Resources/bin/buzz'}，或重跑 ./install.sh`,
    )
  // intake=subscribe receives through the provider: no buzz-acp needed.
  const subscribed = intakeMode(install) === 'subscribe'
  const missing = (subscribed ? ['buzz'] : ['buzz_acp', 'buzz']).filter((key) => !existsExact(install[key]))
  if (missing.length > 0)
    return fail('二进制', `缺少 ${missing.join(', ')}`, missing.includes('buzz_acp') ? FETCH_HINT : '重跑 ./install.sh')
  return ok('二进制', subscribed ? `buzz ${install.buzz}（intake=subscribe，不需要 buzz-acp）` : `buzz-acp ${install.buzz_acp}`)
}

const checkNode = (install) => {
  if (!install.node || !existsSync(install.node))
    return fail('node', '未记录或路径失效', '重跑 ./install.sh')
  if (install.node.includes('fnm_multishells'))
    return fail(
      'node',
      'node 指向 fnm multishell 路径，终端一关就失效',
      '重跑 ./install.sh 让它解析成稳定路径',
    )
  return ok('node', install.node)
}

const checkEnv = () => {
  if (!existsSync(paths.env)) return fail('环境变量', `缺少 ${paths.env}`, '重跑 ./install.sh')
  const values = readEnvFile()
  const missing = ['BUZZ_PRIVATE_KEY', 'BUZZ_RELAY_URL'].filter((key) => !values[key])
  if (missing.length > 0) return fail('环境变量', `缺少 ${missing.join(', ')}`, '编辑 ~/.buzz-wake/env')
  const mode = statSync(paths.env).mode & 0o777
  if (mode !== 0o600)
    return warn('环境变量', `权限是 ${mode.toString(8)}，私钥应当只有自己可读`, 'chmod 600 ~/.buzz-wake/env')
  const relay = values.BUZZ_RELAY_URL
  if (toWebsocketUrl(relay) !== relay && !relay.startsWith('ws'))
    return ok('环境变量', `relay ${relay}（连 relay 时自动转成 ${toWebsocketUrl(relay)}）`)
  return ok('环境变量', `relay ${relay}`)
}

// Read-only NIP-11 GET. curl keeps doctor synchronous; any failure reads as null.
const readRelayInfo = (relay) => {
  const url = relay.replace(/^ws(s?):\/\//, 'http$1://')
  try {
    const raw = execFileSync('/usr/bin/curl', ['-sS', '-m', '5', '-H', 'Accept: application/nostr+json', url], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const info = JSON.parse(raw)
    return info && typeof info === 'object' && !Array.isArray(info) ? info : null
  } catch {
    return null
  }
}

// This profile's NIP-FA state. `blocking`: why it
// cannot get assertions now. `risks`: why renewal will fail before long, while
// the grant still serves.
const nipFaState = (identity, now = nowSeconds()) => {
  const grant = readGrant()
  const lapse = grantExpiry(grant)
  const state = readStatus()
  const blocking = []
  const risks = []
  if (!providerEnv()) blocking.push('provider 没在跑')
  if (!grant) blocking.push('没有授权')
  else if (grant.agent !== identity.agent || grant.owner !== identity.owner) blocking.push('授权不是这个 agent 的')
  else if (lapse !== null && lapse <= now) blocking.push('授权已过期')
  const left = Number.isInteger(grant?.session_expires_at) ? grant.session_expires_at - now : null
  if (!hasSession(identity.agent)) risks.push('Keychain 里没有 Builderlab 会话，授权到期前没法自动续办')
  else if (left !== null && left <= 3 * 86_400)
    risks.push(left <= 0 ? 'Builderlab 会话已过期，授权没法再自动续办' : `Builderlab 会话 ${Math.ceil(left / 86_400)} 天内过期`)
  if (state.needs_login) risks.push('上次自动续办失败')
  return { blocking, risks }
}

// Once a community requires NIP-FI, every WebSocket upgrade and relay HTTP call
// needs an owner-granted assertion. buzz-acp cannot carry one (block/buzz#9737),
// so the sidecar stops; the poll and replies keep working only through the
// credential provider. Communities are switched on in batches, unannounced.
const checkNip = (install) => {
  const relay = readEnvFile().BUZZ_RELAY_URL
  const info = relay ? readRelayInfo(relay) : null
  const required = info?.requires_nip_fi === true
  const identity = agentIdentity()
  const { blocking, risks } = identity.problem ? { blocking: [identity.problem], risks: [] } : nipFaState(identity)
  const fix = identity.problem
    ? '先修好 env 里的私钥和 BUZZ_AUTH_TAG（重跑 ./install.sh）'
    : blocking.length === 1 && blocking[0] === 'provider 没在跑'
      ? 'buzzwake fi enable'
      : 'buzzwake fi login'
  const later = info ? '（社区还没强制，暂不影响使用）' : '（读不到 NIP-11，不知道社区是否强制）'
  let fa
  if (blocking.length > 0) fa = required ? fail('NIP-FA', blocking.join('；'), fix) : warn('NIP-FA', `${blocking.join('；')}${later}`, fix)
  else if (risks.length > 0) fa = warn('NIP-FA', `授权还能用；${risks.join('；')}`, 'buzzwake fi login')
  else fa = ok('NIP-FA', '授权、Keychain 会话和 provider 都在；社区强制 NIP-FI 时补拉和回帖照常')
  let fi
  if (!relay) fi = warn('NIP-FI', '没有 relay 地址，没法判断', '先修好「环境变量」')
  else if (!info) fi = warn('NIP-FI', '读不到 relay 的 NIP-11，没法判断', '稍后再跑一次 buzzwake doctor')
  else if (!required) fi = ok('NIP-FI', 'relay 未强制（requires_nip_fi 不为 true）')
  else if (blocking.length === 0)
    fi =
      intakeMode(install) === 'subscribe'
        ? ok('NIP-FI', 'relay 要求 NIP-FI：订阅、补拉和回帖都经 provider 带断言，照常工作')
        : warn('NIP-FI', 'relay 要求 NIP-FI：实时推送（buzz-acp）停了，补拉照常（约 3 分钟一轮），回帖经 provider 带断言', '切到自研订阅恢复秒级推送：buzzwake intake subscribe（见 README「自研订阅」）')
  else fi = fail('NIP-FI', 'relay 要求 NIP-FI：收消息、补拉、回帖都会被 401 拒绝', '先修好「NIP-FA」一项')
  return [fi, fa]
}

// lib/session-identity.mjs: a session's `buzz` reads the key through a wrapper,
// and the key itself stays out of every session's environment.
const checkSessionIdentity = () => {
  const NAME = '会话身份'
  const values = readEnvFile()
  if (!values.BUZZ_PRIVATE_KEY) return warn(NAME, '没有私钥，会话里的 buzz 没有身份可用', '重跑 ./install.sh')
  const target = wrapperTarget(wrapperPaths.buzz)
  if (!target) return warn(NAME, `还没生成 ${wrapperPaths.buzz}`, '开一个新会话（SessionStart 会生成），或重跑 ./install.sh')
  if (!existsExact(target)) return fail(NAME, `buzz 包装要运行的 ${target} 不在了`, '开一个新会话或重跑 ./install.sh，会按现在的位置重新生成')
  const problems = []
  // Only meaningful inside Claude Code; a terminal may export the key on purpose.
  if (process.env.CLAUDECODE === '1' && sessionKeyState() === 'real')
    problems.push(['这个会话开始于修复之前，环境里还有私钥', 'compact 或重开会话后就没了'])
  const leftover = findKeyFiles(join(claudeDir(), 'session-env'), values.BUZZ_PRIVATE_KEY).length
  if (leftover > 0) problems.push([`${leftover} 个会话 env 文件里还有私钥`, 'buzzwake scrub'])
  const key = gitHelperKey(values.BUZZ_RELAY_URL)
  const helpers = key ? globalGitHelpers(key) : []
  const viaWrapper = helpers.includes(wrapperPaths.gitHelper)
  if (!viaWrapper && helpers.some((value) => value.endsWith('/git-credential-nostr')))
    problems.push(['git 还在用原始凭证助手，命令里要带 NOSTR_PRIVATE_KEY', '重跑 ./install.sh，同意改指包装'])
  if (problems.length > 0)
    return warn(NAME, problems.map(([detail]) => detail).join('；'), problems.map(([, fix]) => fix).join('；'))
  const here = process.env.CLAUDECODE === '1' ? '；本会话环境里没有私钥' : ''
  return ok(NAME, `buzz 经包装读私钥${viaWrapper ? '，git 凭证助手也是' : ''}${here}`)
}

// The image a running sidecar was started from. An app update can delete it out
// from under the process, which keeps working until it exits.
const runningImage = (pid) =>
  (spawnSync('/bin/ps', ['-o', 'comm=', '-p', String(pid)], { encoding: 'utf8' }).stdout || '').trim()

const minutes = (seconds) => `${Math.max(1, Math.round(seconds / 60))} 分钟`

// Judged by the last line that speaks about the connection, not by errors since
// the startup "connected to relay": buzz-acp drops and re-establishes its
// connection many times a day on its own, and counting every one as an error
// read a healthy sidecar as broken. A healthy one may also be silent for hours.
const linkProblem = (link, pid) => {
  const now = nowSeconds()
  if (link.state === 'up') return null
  if (link.state === 'unknown')
    return warn('sidecar', `运行中 (pid ${pid})，但日志末尾 2MB 里没有连接状态`, 'buzzwake logs 看最后几行')
  if (link.state === 'exited') return fail('sidecar', `进程在退出：${link.line.slice(0, 90)}`, 'buzzwake logs 看原因')
  const age = link.since === null ? null : now - link.since
  // A crash loop: each process gives up after half a minute and launchd starts
  // the next, so the latest one always looks freshly started.
  if (link.starts > 1 && age !== null && age >= DOWN_AFTER_SECONDS)
    return fail(
      'sidecar',
      `${minutes(age)}没连上 relay，其间进程重启了 ${link.starts} 次（最后：${link.line.slice(0, 80)}）`,
      'buzzwake logs 看原因；多半是网络或 relay 那边的问题。期间消息由补拉送达，会晚几分钟',
    )
  if (link.state === 'starting') {
    if (age !== null && age < DOWN_AFTER_SECONDS) return warn('sidecar', `刚启动 ${age}s，还没连上 relay`, '等几秒再跑 doctor')
    return fail('sidecar', '启动后一直没连上 relay', 'buzzwake logs 看原因')
  }
  if (age !== null && age < DOWN_AFTER_SECONDS)
    return warn('sidecar', `运行中 (pid ${pid})，${age}s 前断线，正在自动重连`, '一般一两分钟内自己恢复；漏掉的消息由补拉补上')
  return fail(
    'sidecar',
    `运行中 (pid ${pid})，但断线${age === null ? '' : ` ${minutes(age)}`}还没重连上（最后：${link.line.slice(0, 80)}）`,
    'buzzwake logs 看原因；403 多半是 relay 那边的问题。期间消息由补拉送达，会晚几分钟',
  )
}

const checkService = (install) => {
  if (intakeMode(install) === 'subscribe') {
    if (serviceRunning().loaded || existsSync(plistPath))
      return warn('sidecar', 'intake=subscribe，但 buzz-acp 的 sidecar 还在：两边会同时收消息（按 id 去重，不会重复投递）', '再跑一次 buzzwake intake subscribe 卸掉它，或 buzzwake intake acp 回退')
    return ok('sidecar', '已卸下（intake=subscribe，由 provider 里的订阅接收）')
  }
  if (!existsSync(plistPath)) return fail('sidecar', '未安装 launchd 服务', './install.sh')
  const { loaded, pid } = serviceRunning()
  // What the next start will exec — checked before "not loaded", whose fix is a
  // start. A missing target makes launchd re-run bash every 10s forever, and
  // bash's "No such file" matches none of the log patterns below — so without
  // this line a dead sidecar read "运行中 (pid null)，连接正常".
  const target = readSidecarExecTarget()
  if (target && !existsExact(target))
    return fail(
      'sidecar',
      `run-sidecar.sh 要执行的 ${target} 不存在 —— ${pid ? '当前进程一退出就再也起不来' : '起不来了'}`,
      FETCH_HINT,
    )
  if (!loaded) return fail('sidecar', 'launchd 未加载', 'buzzwake start')
  if (!pid) return fail('sidecar', 'launchd 已加载，但进程没在跑（多半在反复启动失败）', 'buzzwake logs 看最后几行')
  const log = join(paths.logsDir, 'sidecar.log')
  if (!existsSync(log)) return warn('sidecar', `已加载 (pid ${pid}) 但还没有日志`, '等几秒或 buzzwake logs')
  const problem = linkProblem(linkState(readLogTail(log) || []), pid)
  if (problem) return problem
  // Connection health outranks both notes below: either one returning first hid a
  // dropped connection behind "不急可以不管".
  if (target && install.buzz_acp && target !== install.buzz_acp)
    return warn(
      'sidecar',
      `运行中 (pid ${pid})，连接正常；但 run-sidecar.sh 执行 ${target}，install.json 记的是 ${install.buzz_acp}`,
      './install.sh',
    )
  const image = runningImage(pid)
  if (image.startsWith('/') && !existsExact(image))
    return warn(
      'sidecar',
      `运行中 (pid ${pid})，连接正常；但跑的是已被删除的 ${image}（升级前载入的旧进程）${target ? `，下次启动改用 ${target}` : ''}`,
      '不急可以不管；想换掉就 buzzwake restart（约 3 秒空窗）',
    )
  return ok('sidecar', `运行中 (pid ${pid})，连接正常`)
}

const HOOK_MARK = 'buzz-wake'

const checkHooks = () => {
  const settings = readJson(claudeSettings, null)
  if (!settings) return fail('hook', `读不到 ${claudeSettings}`, './install.sh')
  const hooks = settings.hooks || {}
  const flat = JSON.stringify(hooks)
  if (!flat.includes(HOOK_MARK)) return fail('hook', '未安装到 settings.json', './install.sh')

  const stopEntries = (hooks.Stop || []).flatMap((group) => group.hooks || [])
  const wake = stopEntries.find((entry) => String(entry.command || '').includes('buzz-wake.sh'))
  if (!wake) return fail('hook', 'Stop 上没有 buzz-wake.sh', './install.sh')
  if (wake.asyncRewake !== true)
    return fail('hook', 'buzz-wake.sh 缺少 asyncRewake: true，唤不醒 Claude', './install.sh')

  // These two arrived after the first release, so an install that predates them
  // looks entirely healthy while every message arriving mid-turn waits it out.
  const has = (event, file) =>
    (hooks[event] || []).flatMap((group) => group.hooks || [])
      .some((entry) => String(entry.command || '').includes(file))
  const missing = [
    has('PostToolUse', 'buzz-drain.sh') ? null : 'PostToolUse/buzz-drain.sh（turn 中不投递）',
    has('UserPromptSubmit', 'buzz-turn.sh') ? null : 'UserPromptSubmit/buzz-turn.sh（watcher 会打断 turn）',
  ].filter(Boolean)
  if (missing.length > 0) return warn('hook', `缺少 ${missing.join('、')}`, './install.sh')

  const foreignStop = stopEntries.filter((entry) => !String(entry.command || '').includes(HOOK_MARK))
  return ok('hook', `已装（含 turn 中投递）；同层保留了 ${foreignStop.length} 个其他 Stop hook`)
}

// install.json's respond_to is what the next restart will use; the argv of the
// running sidecar is what is gating right now. Same lesson as checkIntake below —
// reporting the config makes an edit that never reached the process read green.
const runningGate = () => {
  const { pid } = serviceRunning()
  if (!pid) return null
  const args = spawnSync('/bin/ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).stdout || ''
  return args.match(/--respond-to (owner-only|allowlist|anyone|nobody)/)?.[1] || null
}

const gateDetail = (mode, install) =>
  mode === 'anyone'
    ? 'anyone —— 频道里任何人 @ 你或回复你都能唤醒'
    : `${mode}${install.peers?.length ? `，白名单 ${install.peers.length} 人` : ''}`

// In both mode two gates exist. The sidecar's decides who can wake you; the
// Desktop registry's is what Desktop publishes as your access policy, and other
// people's @ pickers list you only if that policy admits them. Reporting the
// sidecar alone read green (anyone) while the published policy was a one-name
// allowlist and teammates could not find the agent to @ it.
const GATE_RANK = { nobody: 0, 'owner-only': 1, allowlist: 2, anyone: 3 }

const desktopGate = (install) => {
  if ((install.mode || 'standalone') !== 'both') return null
  // 1.0 publishes no access policy from the 0.5.x registry and has none to set.
  if (buzzApp().generation === 'v1') return null
  const agent = describe(install.pubkey_hint, join(install.root || '', 'agent', 'spool-agent.mjs')).agent
  if (!agent?.respond_to) return null
  const count = agent.respond_to === 'allowlist' ? `(${agent.respond_to_allowlist_count})` : ''
  return { mode: agent.respond_to, label: `${agent.respond_to}${count}` }
}

const checkAuthorGate = (install) => {
  // Desktop builds buzz-acp's argv itself, so install.json says nothing about the
  // gate in that mode — its own registry does.
  if ((install.mode || 'standalone') === 'desktop') {
    if (buzzApp().generation === 'v1')
      return warn('作者门禁', 'desktop 模式在 Buzz 1.0 下没有接收端，门禁无从生效', '重跑 ./install.sh（1.0 下只有 standalone）')
    const spool = join(install.root || '', 'agent', 'spool-agent.mjs')
    const gate = describe(install.pubkey_hint, spool).agent?.respond_to
    if (!gate) return ok('作者门禁', '由 Buzz Desktop 决定（注册表里没有这个身份的 agent）')
    if (gate === 'owner-only')
      return fail(
        '作者门禁',
        'Desktop 侧 respond_to = owner-only，同事 agent 的 mention 会被静默丢弃',
        'Buzz Desktop 里把这个 agent 的 who can send interactions 改宽',
      )
    return ok('作者门禁', `${gate}（Desktop 注册表）`)
  }

  const configured = install.respond_to || 'owner-only'
  // Under subscribe each batch reads install.json: configured is what runs.
  const subscribed = intakeMode(install) === 'subscribe'
  const running = subscribed ? null : runningGate()
  if (running && running !== configured)
    return warn(
      '作者门禁',
      `install.json 写的是 ${configured}，跑着的 sidecar 是 ${running}`,
      'buzzwake restart；重启后还是这条，说明 run-sidecar.sh 是旧的 → ./install.sh',
    )
  const mode = running || configured
  if (mode === 'owner-only')
    return fail(
      '作者门禁',
      'respond-to = owner-only，同事 agent 的 mention 会被静默丢弃',
      'buzzwake peer add <同事pubkey>',
    )
  if (mode === 'allowlist' && (!install.peers || install.peers.length === 0))
    return warn('作者门禁', 'allowlist 模式但白名单为空（只有 owner 能叫醒你）', 'buzzwake peer add <pubkey>')
  const desktop = desktopGate(install)
  if (desktop && (GATE_RANK[desktop.mode] ?? 0) < (GATE_RANK[mode] ?? 0))
    return warn(
      '作者门禁',
      `${subscribed ? '订阅' : 'sidecar'} 是 ${mode}，但 Desktop 侧是 ${desktop.label}：别人的 @ 列表按 Desktop 这一侧列出你，名单外的人 @ 不到你（带 --mention 照样能叫醒）`,
      'Buzz Desktop 里改这个 agent 的访问设置（频道成员栏 ⋮ → Manage agent access…），或把同事加进名单',
    )
  const detail = gateDetail(mode, install)
  return ok('作者门禁', desktop ? `${detail}；Desktop 侧 ${desktop.label}` : detail)
}

// The intake widening lives in the generated run-sidecar.sh, so a git pull that
// skips ./install.sh leaves the relay still filtering on #p: mentions keep
// working and reply-to never fires, with nothing in any log to say so. Read the
// running process rather than install.json — config and effective value are two
// different things, and that gap has cost us an afternoon before.
const checkIntake = (install) => {
  // Desktop mode has no run-sidecar.sh at all: Buzz Desktop builds buzz-acp's
  // argv itself, and its agent registry exposes no field for it (acp_command is
  // the bare binary name). So the REQ keeps its #p filter no matter what we ship
  // here, and reply-to wake cannot work. Skipping the check silently — which is
  // what this did at first — hands desktop users an all-green doctor for a
  // feature that never fires, i.e. exactly the failure this feature exists to kill.
  if ((install.mode || 'standalone') === 'desktop') {
    if (buzzApp().generation === 'v1')
      return warn('订阅范围', 'desktop 模式在 Buzz 1.0 下没有接收端，谁也唤醒不了你', '重跑 ./install.sh（1.0 下只有 standalone）')
    return warn(
      '订阅范围',
      'desktop 模式的订阅参数由 Buzz Desktop 决定，去不掉 #p —— 只有 @ 你能唤醒，别人回复你不会',
      '改用 both 模式（加装 launchd sidecar，Desktop 侧不动）：./install.sh',
    )
  }

  if (intakeMode(install) === 'subscribe') {
    const status = readSubscribeState().status
    const scope = `${install.subscribe || 'mentions'} —— 本地判定（@ 你 或 回复你）`
    if (status.state === 'live' && status.live_channels === status.member_channels) return ok('订阅范围', `${scope}；订阅了全部 ${status.member_channels} 个成员频道`)
    return warn('订阅范围', `${scope}；订阅了 ${status.live_channels ?? 0}/${status.member_channels ?? 0} 个成员频道`, '看「订阅」那一行；buzzwake logs --subscriber')
  }
  const { pid } = serviceRunning()
  if (!pid) return warn('订阅范围', 'sidecar 没在跑，无法核对生效值', 'buzzwake start')
  const args = spawnSync('/bin/ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).stdout || ''
  if (!args.includes('--no-mention-filter'))
    return warn(
      '订阅范围',
      '生效参数缺 --no-mention-filter —— relay 仍按 #p 过滤，别人回复你不会唤醒',
      './install.sh',
    )
  return ok('订阅范围', `${install.subscribe || 'mentions'} —— 本地判定（@ 你 或 回复你）`)
}

const checkCurrentSession = () => {
  const sessionId = process.env.CLAUDE_CODE_SESSION_ID
  if (!sessionId) return warn('当前 session', '不在 Claude Code 会话里，跳过', null)
  const meta = readMeta(sessionId)
  // SessionStart hook only fires for new sessions; bind backfills the registration.
  if (!meta) return fail('当前 session', '未注册（本会话早于安装）', 'buzzwake bind --channel <名字>')
  const config = loadConfig()
  // Ask the router rather than matching selector strings. "Bound" has to mean
  // "some rule actually resolves to this session" — a hardcoded list of
  // session:/cwd:/label: read a to:["newest"] rule as unbound the moment newest
  // became bind's default, and then told you to run the bind you just ran.
  const sessions = allSessions()
  const boundBy = config.rules.find((rule) =>
    (rule.to || []).some((selector) =>
      resolveSelector(selector, sessions).some((s) => s.session_id === sessionId),
    ),
  )
  if (!boundBy && config.default === 'none')
    return fail('当前 session', '没有绑定任何频道，且兜底是 none —— 消息会被丢弃', 'buzzwake bind --channel <名字>')
  if (!boundBy)
    return warn('当前 session', `已注册，未显式绑定（靠兜底 ${config.default}）`, 'buzzwake bind --channel <名字>')
  return ok('当前 session', `已注册并已绑定（${boundBy.to.join(',')} ← ${boundBy.channel || '*'}）`)
}

const checkBacklog = () => {
  const stuck = allSessions().filter((session) => session.pending > 10)
  if (stuck.length === 0) return ok('待投递队列', '无积压')
  return warn(
    '待投递队列',
    `${stuck.map((s) => `${s.session_id.slice(0, 8)}:${s.pending}`).join(' ')} 有积压，watcher 可能没在跑`,
    '重开对应 session，或 buzzwake resume <id>',
  )
}

// The watcher is what makes an idle window reachable at all, and it dies quietly:
// its window expires, or its process is gone, and nothing says so. Everything
// downstream still looks healthy — the rule resolves, the router queues, the log
// is green — while the message waits for the human to type. Name it here.
const checkWatchers = () => {
  const deaf = allSessions().filter((s) => s.state === 'live' && !watcherArmed(s.session_id))
  if (deaf.length === 0) return ok('唤醒监听', '所有活会话都在监听')
  return warn(
    '唤醒监听',
    `${deaf.map((s) => s.session_id.slice(0, 8)).join(', ')} 没有 watcher —— 空闲时收不到，要等它下次跑工具`,
    '在那个窗口里说句话，一轮结束就会重新上岗',
  )
}

// Reactions on our messages come from a poll that only watchers and new sessions
// start (lib/acks.mjs), so "nobody is polling" is the failure to name: every
// watcher can still be running code from before the poll existed.
const checkReactions = (install) => {
  if (!loadConfig().reactions.enabled) return ok('表情回应', '已关闭（routes.json reactions.enabled=false）')
  if (!install.pubkey_hint)
    return warn('表情回应', 'install.json 没有 pubkey_hint，认不出哪些是我的消息，回应会全部丢掉', './install.sh')
  const state = readAckState()
  const error = state.last_error ? `；最近错误：${state.last_error.message}` : ''
  // Only an armed watcher keeps polling. A session woken a moment ago, or one
  // whose watcher expired, has none until its next Stop — that is a pause, not
  // a fault.
  const live = allSessions().filter((s) => s.state === 'live')
  const watched = live.some((s) => watcherArmed(s.session_id))
  const pause = live.length === 0 ? '（没有开着的 session 时不拉取）' : watched ? '' : '（当前没有 watcher，下次 Stop 后恢复）'
  if (!state.last_done_at) {
    if (!watched) return ok('表情回应', `还没拉取过${pause}`)
    return warn('表情回应', '还没拉取过 —— 由 watcher 和新开的 session 触发', '开一个新 session，或等下一条消息让 watcher 换代')
  }
  if (state.channel_count === 0 && state.last_error)
    return warn('表情回应', `没有拉到任何频道${error}`, 'buzzwake logs --router')
  if (state.channel_count === 0)
    return warn('表情回应', '没有显式绑定的频道，回应无处可送', 'buzzwake bind --channel <名字>')
  const age = nowSeconds() - state.last_done_at
  if (watched && age > POLL_SECONDS * 3)
    return warn('表情回应', `${age}s 没拉取了，watcher 可能都还是旧代码${error}`, '开一个新 session，或等下一条消息让 watcher 换代')
  const count = state.channel_count === null ? '' : `${state.channel_count} 个频道，`
  const detail = `${count}${age}s 前拉取${pause}`
  if (state.last_error) return warn('表情回应', `${detail}${error}`, 'buzzwake logs --router')
  return ok('表情回应', detail)
}

// The poll is the backstop for whatever the sidecar misses, and the one
// end-to-end check there is: every message it had to deliver is one the
// sidecar did not deliver in time.
const checkMentionPoll = (install) => {
  if (!install.pubkey_hint)
    return warn('补拉', 'install.json 没有 pubkey_hint，认不出自己发的消息，补拉不会运行', './install.sh')
  const state = readPollState()
  const now = nowSeconds()
  const live = allSessions().filter((s) => s.state === 'live')
  const watched = live.some((s) => watcherArmed(s.session_id))
  const error = state.last_error ? `；最近错误：${state.last_error.message}` : ''
  if (!state.last_done_at) {
    if (!watched) return ok('补拉', '还没跑过（由 watcher、新会话和 sidecar 触发）')
    return warn('补拉', '还没跑过 —— 由 watcher、新会话和 sidecar 触发', '开一个新 session，或等下一次 Stop')
  }
  const age = now - state.last_done_at
  const lastDay = state.recovered.filter((entry) => entry?.at >= now - 86400)
  const forYou = lastDay.filter((entry) => entry.delivered).length
  const recovered = lastDay.length > 0 ? `；24 小时内补收 ${lastDay.length} 条（${forYou} 条是给你的）` : ''
  const count = state.channel_count === null ? '' : `${state.channel_count} 个频道，`
  const detail = `${count}${age}s 前拉取${recovered}${error}`
  if (pollFailing(state, now)) return warn('补拉', detail, 'buzzwake logs --router')
  // Under subscribe the provider triggers it every 30 s, watchers or not.
  const subscribed = intakeMode(install) === 'subscribe'
  if (subscribed && age > MENTION_POLL_SECONDS * 3) return warn('补拉', `${age}s 没拉取了：provider 每 30 秒触发，它在跑吗`, 'buzzwake intake')
  if (!subscribed && watched && age > MENTION_POLL_SECONDS * 3)
    return warn('补拉', `${age}s 没拉取了，watcher 可能都还是旧代码`, '开一个新 session，或等下一条消息让 watcher 换代')
  if (subscribed && lastDay.length > 0) {
    // Recovered while the subscription was down is the backstop working; while
    // it was healthy, the subscription missed something. Not live right now
    // counts as down since it was last seen healthy; and what was sent before
    // the switch to subscribe was the old road's to miss.
    const subscription = readSubscribeState()
    const windows = [...subscription.outages]
    if (subscription.status.state !== 'live') windows.push({ from: subscription.live_until || 0, to: null })
    const since = Number(install.intake_since) || 0
    const missed = lastDay.filter(
      (entry) => entry.created_at >= since && !windows.some((window) => entry.created_at >= window.from && entry.created_at <= (window.to ?? Infinity) + 180),
    )
    if (missed.length > 0) return warn('补拉', `${detail}；其中 ${missed.length} 条是订阅健康时漏的`, 'buzzwake logs --subscriber 看那段时间')
    return ok('补拉', `${detail}（都不是订阅健康时漏的：断线期间或切换之前）`)
  }
  if (lastDay.length > 0) return warn('补拉', detail, '实时通道漏过消息：buzzwake logs 看那段时间的断线记录')
  return ok('补拉', detail)
}

const checkTargets = () => {
  const config = loadConfig()
  const sessions = allSessions()
  const broken = []
  const stale = []
  const unclaimed = []
  for (const rule of config.rules) {
    for (const target of rule.to || []) {
      // An unclaimed label drops messages on the floor by design (no fallback to
      // newest — that is the drift label: exists to stop), so it has to be loud.
      if (target.startsWith('label:')) {
        const name = target.slice('label:'.length)
        if (!sessions.some((s) => s.label === name && s.state !== 'gone')) unclaimed.push(name)
        continue
      }
      if (!target.startsWith('session:')) continue
      const id = target.slice('session:'.length)
      const meta = readMeta(id)
      if (!meta || sessionState(meta) === 'gone') {
        broken.push(id.slice(0, 8))
        continue
      }
      // A session: binding outlives the session id it names — compact, fork and
      // `claude -c` all mint a new one. "Resumable" is not "will be resumed":
      // messages pile up in a transcript nobody reopens, and every log line says
      // delivered. A live session in the same cwd is the tell that the id moved on.
      if (sessionState(meta) !== 'dormant') continue
      const heir = sessions.find(
        (s) => s.cwd === meta.cwd && s.state === 'live' && s.session_id !== id,
      )
      if (heir) stale.push(`${id.slice(0, 8)}→${heir.session_id.slice(0, 8)}`)
    }
  }
  if (unclaimed.length > 0)
    return warn(
      '绑定目标',
      `标签 ${unclaimed.join(', ')} 当前没人认领，这些频道的消息不会投递`,
      '在要接管的会话里跑 buzzwake bind --channel <名字> --label <标签>',
    )
  if (broken.length > 0)
    return warn('绑定目标', `${broken.join(', ')} 的 transcript 已消失`, 'buzzwake forget --gone 后重新 bind')
  if (stale.length > 0)
    return warn(
      '绑定目标',
      `${stale.join(', ')}：绑的 session 已休眠，同目录另有活会话（compact/fork 换了 id）`,
      '在活会话里重跑 buzzwake bind --channel <名字>，或改用 --newest',
    )
  return ok('绑定目标', '全部可恢复')
}

const checkTerminal = () => {
  const policy = loadConfig().resume_defaults
  if (!terminalAvailable(policy.terminal))
    return fail('resume 终端', `${policy.terminal} 不可用`, 'buzzwake resume-policy --terminal terminal.app')
  return ok('resume 终端', `${policy.terminal}（默认模式 ${policy.mode}）`)
}

// 1.0 runs only the agents in its own store; the 0.5.x registry is just a source it
// offers to import from. Reading that registry here read green while 1.0 was free
// to start answering the moment someone clicked Import.
const checkV1DesktopAgent = (install, app) => {
  if (!install.pubkey_hint)
    return warn('Desktop 抢答', '不知道这个 profile 的 pubkey，没法核对 1.0 有没有托管它', '重跑 ./install.sh')
  const { row: hosted, readable } = v1Hosting(install.pubkey_hint)
  if (!readable)
    return warn(
      'Desktop 抢答',
      `读不懂 Buzz ${app.version} 的 agent 名册（${V1_IDENTITIES}），没法确认它有没有托管这个身份`,
      '打开 Buzz 的 Agents 页看一眼；别点 Import，也别 Delete',
    )
  if (hosted)
    return fail(
      'Desktop 抢答',
      `Buzz ${app.version} 正以 ${hosted.type || '未知类型'} 托管这个身份 —— 它会回复 owner 的 @，和终端抢答`,
      '先 ⌘Q 退出 Buzz 止损；别在 1.0 里 Delete（会移出所有频道并归档）。见 README「Buzz Desktop 1.0」',
    )
  const prompt = findAgent(install.pubkey_hint) ? '（旧版名册里还有它，1.0 会提示导入 —— 别点）' : ''
  return ok('Desktop 抢答', `Buzz ${app.version} 没有托管这个身份${prompt}`)
}

const checkDesktopAgent = (install) => {
  const app = buzzApp()
  if (app.generation === 'v1') return checkV1DesktopAgent(install, app)
  if (!registryExists()) return ok('Desktop 抢答', '没装 Buzz Desktop，无从抢答')
  const spool = join(install.root || '', 'agent', 'spool-agent.mjs')
  const info = describe(install.pubkey_hint, spool)
  if (!info.agent) return ok('Desktop 抢答', '没有用同一身份的托管 agent')
  if (info.agent.patched)
    return ok('Desktop 抢答', `${info.agent.name} 的 harness 已被接管（只推送，不回帖）`)
  return fail(
    'Desktop 抢答',
    `${info.agent.name} 仍在用 claude-agent-acp —— 它会抢答 @mention`,
    '退出 Buzz Desktop，然后跑 buzzwake desktop patch',
  )
}

const checkMode = (install) => {
  const mode = install.mode || 'standalone'
  const app = buzzApp()
  if (app.generation === 'v1' && mode === 'desktop')
    return fail(
      '工作模式',
      `desktop —— Buzz ${app.version} 不再托管 spool agent，现在没有任何进程替你收消息`,
      '重跑 ./install.sh（1.0 下只有 standalone）',
    )
  if (app.generation === 'v1' && mode === 'both')
    return warn(
      '工作模式',
      `both —— 但 Buzz ${app.version} 不再托管 spool agent，Desktop 那一半不存在，实际等同 standalone`,
      '重跑 ./install.sh，或把 install.json 的 mode 改成 standalone',
    )
  if (mode === 'desktop')
    return ok('工作模式', 'desktop —— 由 Buzz Desktop 的 harness 推送，无 launchd')
  if (mode === 'both') return ok('工作模式', 'both —— Desktop 与 launchd 双订阅（按 event id 去重）')
  if (intakeMode(install) === 'subscribe') return ok('工作模式', 'standalone —— 自带 launchd 常驻：provider 里的订阅')
  return ok('工作模式', 'standalone —— 自带 launchd sidecar')
}

// macOS ps has no etimes, and lstart is locale-formatted. etime's
// [dd-]hh:mm:ss parses cleanly without touching dates at all.
const processAgeSeconds = (pid) => {
  const result = spawnSync('/bin/ps', ['-o', 'etime=', '-p', String(pid)], { encoding: 'utf8' })
  if (result.status !== 0) return null
  const parts = result.stdout.trim().split(/[-:]/).map(Number)
  if (parts.length < 2 || parts.some(Number.isNaN)) return null
  const [days, hours, minutes, seconds] =
    parts.length === 4 ? parts : parts.length === 3 ? [0, ...parts] : [0, 0, ...parts]
  return days * 86400 + hours * 3600 + minutes * 60 + seconds
}

// Walk the spool agent's actual import graph rather than guessing by directory:
// lib/cmd/* is CLI-only today, but a blacklist would silently rot the moment
// that stops being true.
const newestCodeMtime = (entry) => {
  const seen = new Set()
  const queue = Array.isArray(entry) ? [...entry] : [entry]
  let newest = 0
  while (queue.length > 0) {
    const file = queue.pop()
    if (seen.has(file) || !existsSync(file)) continue
    seen.add(file)
    newest = Math.max(newest, statSync(file).mtimeMs)
    for (const match of readText(file, '').matchAll(/\bfrom\s+'(\.[^']+)'/g))
      queue.push(resolve(dirname(file), match[1]))
  }
  return newest
}

// In both mode there are two spool agents and `restart` only owns one of them,
// so a single fix line makes the warning look like restart didn't work. Say
// which half each command covers.
const restartHint = (mode) =>
  // 1.0 hosts no spool agent, so launchd's is the only one left in any mode.
  buzzApp().generation === 'v1'
    ? 'buzzwake restart'
    : mode === 'desktop'
      ? '重开 Buzz Desktop'
      : mode === 'both'
        ? 'buzzwake restart 只换 launchd 那半边；Desktop 托管的那个要重开 Buzz Desktop'
        : 'buzzwake restart'

// Which processes are still holding an old copy of lib/, measured against the
// newest mtime in that entry's import graph.
const staleResidents = (pattern, entry) => {
  const found = spawnSync('/usr/bin/pgrep', ['-f', pattern], { encoding: 'utf8' })
  const pids = (found.stdout || '').trim().split('\n').filter(Boolean).map(Number)
  const newest = newestCodeMtime(entry)
  if (!newest) return { pids, stale: [], comparable: false }
  const stale = pids.filter((pid) => {
    const age = processAgeSeconds(pid)
    return age !== null && Date.now() - age * 1000 < newest
  })
  return { pids, stale, comparable: true }
}

// Long-running processes keep executing whatever they loaded at start, so
// editing lib/ without restarting them silently changes nothing. Cost me a
// round of "I shipped the fix" while the old parser was still running.
//
// There are TWO kinds of them, and checking only the spool agent is how this
// check reported "1 个 spool agent 都在跑当前代码" while five watchers armed
// four hours earlier were still resident — and the next message was rendered by
// the old formatEvent. A watcher exits the moment it delivers, so the damage is
// bounded at one message per session, which is exactly enough to look like the
// change never shipped. `buzzwake restart` does not touch them: they re-arm on
// the next Stop hook, or on a pkill, whichever comes first.
// Whether the running provider started before its code last changed, so a
// restart is what puts the installed version to work.
const providerEntriesOf = (install, cli) =>
  intakeMode(install) === 'acp' ? [cli] : [cli, join(install.root, 'lib', 'subscription.mjs'), join(install.root, 'lib', 'crash-guard.mjs')]

export const providerOutdated = (install) => {
  if (!install.root) return false
  const cli = join(install.root, 'lib', 'cli.mjs')
  return staleResidents(`${cli} provider`, providerEntriesOf(install, cli)).stale.length > 0
}

const checkCodeFreshness = (install) => {
  const root = install.root
  if (!root) return warn('代码版本', '不知道项目路径', '重跑 ./install.sh')
  const spool = join(root, 'agent', 'spool-agent.mjs')
  // install.root is written once at install time and never re-validated. Move the
  // checkout and pgrep finds nothing, so this would report a cheerful "no spool
  // agent running" — a false green on the one check whose job is catching code
  // that silently isn't running.
  if (!existsSync(spool))
    return fail('代码版本', `install.json 记的项目路径已失效: ${root}`, '在新位置重跑 ./install.sh')
  const cli = join(root, 'lib', 'cli.mjs')

  const agents = staleResidents(spool, spool)
  const watchers = staleResidents(`${cli} internal-watch`, cli)
  // The provider loads the subscription and its crash breaker by import(),
  // which the graph walk does not follow: name those entries too.
  const providers = staleResidents(`${cli} provider`, providerEntriesOf(install, cli))

  if (agents.pids.length === 0 && watchers.pids.length === 0 && providers.pids.length === 0)
    return ok('代码版本', color.dim('没有在跑的常驻进程'))
  if (!agents.comparable && !watchers.comparable && !providers.comparable) return ok('代码版本', '无法比对，跳过')

  const problems = []
  const fixes = []
  if (agents.stale.length > 0) {
    problems.push(`spool agent (pid ${agents.stale.join(', ')})`)
    fixes.push(restartHint(install.mode))
  }
  if (watchers.stale.length > 0) {
    problems.push(`${watchers.stale.length} 个 session watcher (pid ${watchers.stale.join(', ')})`)
    // restart does not own these. Killing them is not free either: a session
    // with no watcher is deaf while idle until its next Stop, so say what each
    // option costs instead of handing over a command that looks mandatory.
    fixes.push(
      `不急可以不管 —— watcher 投完一条就退，下次 Stop 自动换成新代码（代价：每个 session 有一条按旧格式渲染）。` +
        `要立刻生效: pkill -f "${cli} internal-watch"（代价：空闲 session 到下次 Stop 前收不到）`,
    )
  }
  if (providers.stale.length > 0) {
    problems.push(`provider (pid ${providers.stale.join(', ')})`)
    fixes.push(intakeMode(install) === 'subscribe' ? 'buzzwake restart（几秒内 buzz CLI 退回私钥直签，订阅断开后回补）' : 'buzzwake fi enable 重启 provider（几秒内 buzz CLI 退回私钥直签）')
  }
  if (problems.length > 0)
    return warn('代码版本', `${problems.join(' 与 ')} 起于代码改动之前，跑的是旧代码`, fixes.join('；'))

  const counted = [
    agents.pids.length > 0 ? `${agents.pids.length} 个 spool agent` : null,
    watchers.pids.length > 0 ? `${watchers.pids.length} 个 watcher` : null,
    providers.pids.length > 0 ? 'provider' : null,
  ].filter(Boolean)
  return ok('代码版本', `${counted.join(' + ')} 都在跑当前代码`)
}

// The provider's own subscription (intake shadow or subscribe): its status block
// in subscribe.json, written by the provider that is running now. Pure, so the
// tests can walk every state without a provider.
export const subscriptionCheck = (status, { pid, mode, now = nowSeconds(), intake = { failed: 0, gaveUp: 0 } }) => {
  if (!pid) return fail('订阅', 'provider 没在跑，订阅也就没在跑', 'buzzwake fi enable')
  if (status.pid !== pid) return warn('订阅', 'provider 刚启动，订阅还没报状态', '等几秒再跑 doctor')
  if (status.state === 'disabled' && status.reason === 'load')
    return fail('订阅', `provider 没能加载订阅：${status.error || '原因不明'}，消息由补拉送达`, '看 logs/provider.log；修好后 buzzwake restart')
  if (status.state === 'disabled')
    return fail(
      '订阅',
      `已熔断：1 小时内崩溃 ${status.crashes} 次，订阅暂停，消息由补拉送达${status.retry_at ? `；${new Date(status.retry_at * 1000).toLocaleTimeString()} 自动再试` : ''}`,
      `看 logs/provider.log 的崩溃栈；修好后 buzzwake intake ${mode} 立即再试`,
    )
  if (status.auth_rejected) return fail('订阅', `AUTH 被拒：${status.auth_rejected}`, 'buzzwake fi status；核对 env 里的 BUZZ_AUTH_TAG')
  if (status.policy_failure) return fail('订阅', `relay 拒绝：${status.policy_failure}`, 'buzzwake logs --subscriber')
  const rotation = status.next_rotation_at ? `，下次换连接 ${new Date(status.next_rotation_at * 1000).toLocaleTimeString()}（L=${status.lifetime_l}s）` : ''
  const detail = `${status.live_channels ?? 0}/${status.member_channels ?? 0} 个频道，24 小时重连 ${status.reconnects_24h ?? 0} 次${rotation}${mode === 'shadow' ? '；影子模式，只记录' : ''}`
  if (status.state === 'down') {
    const age = now - (status.down_since || now)
    const last = status.last_end ? `（最后：${status.last_end.heartbeat ? '心跳超时' : `${status.last_end.code} ${status.last_end.reason || ''}`.trim()}）` : ''
    if (age >= DOWN_AFTER_SECONDS) return fail('订阅', `断线 ${minutes(age)}，还在重连${last}`, 'buzzwake logs --subscriber；期间消息由补拉送达')
    return warn('订阅', `${age}s 前断线，正在重连${last}`, '一般很快恢复')
  }
  if (status.state === 'connecting' && status.partial_since && now - status.partial_since >= DOWN_AFTER_SECONDS)
    return fail('订阅', `连上了，但 ${minutes(now - status.partial_since)}只订上 ${detail}`, 'buzzwake logs --subscriber 看 closed 和「列频道失败」；期间那些频道的消息由补拉送达')
  if (status.state !== 'live') return warn('订阅', `连接中：${detail}`, '等几秒再跑 doctor')
  // The child that delivers failing: retried, then left to the poll.
  if (intake.gaveUp > 0)
    return warn('订阅', `在线，${detail}；24 小时 intake 子进程失败 ${intake.failed} 次，${intake.gaveUp} 批交给了补拉（补拉不认 sibling 和 workflow 归属，这类消息会被它拒掉）`, 'buzzwake logs --subscriber 看 intake 那几行')
  if (intake.failed > 0) return warn('订阅', `在线，${detail}；24 小时 intake 子进程失败 ${intake.failed} 次（重试成功）`, 'buzzwake logs --subscriber 看 intake 那几行')
  return ok('订阅', `在线，${detail}`)
}

// The intake child's failures in the last day, from subscriber.log.
const intakeFailures = (now = Date.now()) => {
  const day = now - 86400_000
  const recent = (pattern) =>
    readText(paths.subscriberLog, '')
      .split('\n')
      .filter((line) => pattern.test(line) && Date.parse(line.slice(0, 24)) >= day).length
  return { failed: recent(/ intake 子进程失败/), gaveUp: recent(/ intake 放弃 /) }
}

const checkSubscription = (install) =>
  subscriptionCheck(readSubscribeState().status, { pid: providerPid(), mode: intakeMode(install), intake: intakeFailures() })

const checkNodeForSubscription = (install) => {
  const major = Number(String(spawnSync(install.node || 'node', ['--version'], { encoding: 'utf8' }).stdout || '').replace(/^v/, '').split('.')[0]) || 0
  if (major < 24) return fail('Node', `${install.node} 是 Node ${major || '?'}，订阅要 Node 24 起自带的 WebSocket`, '装 Node 24 后重跑 ./install.sh，或先 buzzwake intake acp')
  return ok('Node', `Node ${major}`)
}

const checkReceipts = () => {
  const state = readJson(paths.receiptsState, null) || {}
  const events = Object.values(state.events || {})
  const day = Date.now() - 86400_000
  const added = events.filter((ev) => ev.reacted_at >= day).length
  const removed = events.filter((ev) => ev.removed_at >= day).length
  const failedCount = events.filter((ev) => ev.failed_at >= day).length
  let backlog = 0
  try {
    backlog = readdirSync(paths.receiptsInbox).filter((name) => name.endsWith('.json')).length
  } catch {
    backlog = 0
  }
  const detail = `24 小时点 👀 ${added}、撤 ${removed}${failedCount ? `、失败 ${failedCount}` : ''}${backlog ? `；待处理 ${backlog} 条` : ''}`
  if (failedCount > 0) return warn('回执', detail, 'buzzwake logs --subscriber 看 receipt … failed')
  if (backlog > 5 && !providerPid()) return warn('回执', `${detail}：provider 没在跑`, 'buzzwake fi enable')
  return ok('回执', detail)
}

const ICON = { ok: color.ok('✓'), warn: color.warn('!'), fail: color.bad('✗') }

// Every check for this profile, in report order, each run when called: a check
// returns one result or several. `desktop act` streams them as they finish.
export const doctorChecks = (install) => [
  () => checkProfile(),
  () => checkBinaries(install),
  () => checkNode(install),
  () => checkEnv(),
  () => checkMode(install),
  ...(install.mode === 'desktop' ? [] : [() => checkService(install)]),
  () => checkNip(install),
  () => checkHooks(),
  () => checkSessionIdentity(),
  () => checkAuthorGate(install),
  () => checkIntake(install),
  ...(intakeMode(install) === 'acp' ? [] : [() => checkSubscription(install), () => checkNodeForSubscription(install)]),
  ...(intakeMode(install) === 'subscribe' ? [() => checkReceipts()] : []),
  () => checkCurrentSession(),
  () => checkBacklog(),
  () => checkWatchers(),
  () => checkReactions(install),
  () => checkMentionPoll(install),
  () => checkTargets(),
  () => checkTerminal(),
  () => checkDesktopAgent(install),
  () => checkCodeFreshness(install),
]

export const cmdDoctor = () => {
  const results = doctorChecks(loadInstall()).flatMap((run) => [run()].flat())

  for (const result of results) {
    console.log(`${ICON[result.status]} ${result.name.padEnd(12)} ${result.detail}`)
    if (result.fix && result.status !== 'ok') console.log(`  ${color.dim(`→ ${result.fix}`)}`)
  }

  const failures = results.filter((r) => r.status === 'fail').length
  const warnings = results.filter((r) => r.status === 'warn').length
  console.log()
  if (failures === 0 && warnings === 0) console.log(color.ok('全部通过。'))
  else console.log(`${failures > 0 ? color.bad(`${failures} 项失败`) : ''}${failures && warnings ? '，' : ''}${warnings > 0 ? color.warn(`${warnings} 项警告`) : ''}`)
  return failures > 0 ? 1 : 0
}
