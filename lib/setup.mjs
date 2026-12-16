import { createInterface } from 'node:readline/promises'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  existsSync,
  writeFileSync,
  chmodSync,
  copyFileSync,
  symlinkSync,
  rmSync,
  accessSync,
  constants,
} from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { parseArgs, color } from './args.mjs'
import { paths, claudeSettings, WAKE_HOME } from './paths.mjs'
import { ensureDir, readJson, writeJsonAtomic, writeAtomic, nowSeconds } from './util.mjs'
import { loadConfig, updateRoutes, DEFAULT_KINDS, RESUME_MODES } from './config.mjs'
import {
  findBinary,
  toWebsocketUrl,
  readEnvFile,
  LAUNCHD_LABEL,
  profileSlug,
  LEGACY_VERSION,
  VENDOR_DIR,
  intakeMode,
  updateInstall,
} from './install-info.mjs'
import { busyNote } from './json-file.mjs'
import { writeSidecarScript as writeSidecarScriptFile, writeSidecarPlist } from './sidecar-service.mjs'
import { listProfiles } from './profiles.mjs'
import { TERMINALS } from './terminals.mjs'
import { plistPath, cmdStart } from './cmd/service.mjs'
import { describe, patch as patchDesktop, desktopRunning, registryExists, findAgent } from './desktop.mjs'
import { buzzApp, v1Hosting, V1_IDENTITIES } from './buzz-app.mjs'
import { pubkeyFromPrivateKey, npubFromHex, generatePrivateKey, checkAuthTag } from './nostr-key.mjs'
import { cmdDoctor } from './cmd/doctor.mjs'
import { cliSupportsProvider, installProvider, PROVIDER_LABEL } from './provider-service.mjs'
import { readGrant } from './fi-store.mjs'
import {
  KEY_PLACEHOLDER,
  ensureSessionWrappers,
  wrapperPaths,
  gitHelperKey,
  globalGitHelpers,
  replaceGitHelper,
} from './session-identity.mjs'

const args = parseArgs(process.argv.slice(2))
const ROOT = args.root || process.cwd()
const NODE = args.node || process.execPath
const YES = args.yes === true || args.y === true
const rl = createInterface({ input: process.stdin, output: process.stdout })

const say = (text = '') => console.log(text)
const shellQuote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`
const step = (n, total, text) => say(`\n${color.bold(`[${n}/${total}]`)} ${text}`)

const ask = async (question, fallback) => {
  if (YES) {
    say(`${question}: ${color.dim(`${fallback ?? ''} (--yes)`)}`)
    return fallback || ''
  }
  const suffix = fallback ? ` ${color.dim(`[${fallback}]`)}` : ''
  const answer = (await rl.question(`${question}${suffix}: `)).trim()
  return answer || fallback || ''
}

const askChoice = async (question, choices, fallback) => {
  if (YES) {
    say(`${question}: ${color.dim(`${fallback} (--yes)`)}`)
    return fallback
  }
  say(`${question} ${color.dim(`(${choices.join(' / ')})`)}`)
  for (;;) {
    const answer = await ask('  选择', fallback)
    if (choices.includes(answer)) return answer
    say(color.bad(`  只能是: ${choices.join(', ')}`))
  }
}

const askYesNo = async (question, fallback = 'y') => {
  const answer = (await ask(`${question} (y/n)`, fallback)).toLowerCase()
  return answer.startsWith('y')
}

// ---------------------------------------------------------------- preflight

const FETCH_SCRIPT = join(ROOT, 'scripts', 'fetch-legacy-binaries.sh')

// Buzz Desktop 1.0 ships no buzz-acp. Offer the fetch rather than a dead end —
// the old message sent people to install a Desktop that no longer has it.
const ensureBuzzAcp = async () => {
  const found = findBinary('buzz-acp')
  if (found) return found
  say(color.warn('  找不到 buzz-acp。Buzz Desktop 1.0 起不再自带它（也不带 git-credential-nostr）。'))
  say(color.dim(`  可以从最后一个自带它们的官方版本 ${LEGACY_VERSION} 里取出来（下载约 80–100 MB），`))
  say(color.dim(`  核对摘要和 Block 签名后放到 ${VENDOR_DIR}`))
  if (!(await askYesNo('  现在下载', 'y'))) return null
  // readline holds the terminal raw, where Ctrl-C reaches nobody: hand the script
  // a cooked one so a stuck download can still be interrupted.
  const tty = process.stdin.isTTY
  if (tty) process.stdin.setRawMode(false)
  // Through bash rather than the file's mode bit, which some ways of copying a
  // checkout drop.
  const result = spawnSync('/bin/bash', [FETCH_SCRIPT], { stdio: 'inherit' })
  if (tty) process.stdin.setRawMode(true)
  if (result.error) say(color.bad(`  没能运行 ${FETCH_SCRIPT}: ${result.error.message}`))
  if (result.status !== 0) return null
  return findBinary('buzz-acp')
}

// Under intake=subscribe the provider's own subscription receives messages, so
// buzz-acp is neither needed nor fetched.
const preflight = async ({ needAcp }) => {
  const buzz = findBinary('buzz')
  if (!buzz) {
    say(color.bad('找不到 buzz CLI。'))
    say('它随 Buzz Desktop 分发：1.0 在 Buzz.app/Contents/Resources/bin，0.5.x 在 Buzz.app/Contents/MacOS。')
    process.exit(1)
  }
  const buzzAcp = needAcp ? await ensureBuzzAcp() : findBinary('buzz-acp')
  if (!buzzAcp && needAcp) {
    say(color.bad('没有 buzz-acp，sidecar 跑不起来。'))
    say(`手动获取: ${FETCH_SCRIPT}`)
    process.exit(1)
  }
  say(`  buzz-acp : ${buzzAcp || color.dim('不需要（intake=subscribe）')}`)
  say(`  buzz     : ${buzz}`)
  say(`  node     : ${NODE}`)
  if (NODE.includes('fnm_multishells') || NODE.includes('/.nvm/')) {
    say(color.warn('  注意: node 路径看起来是版本管理器的临时路径，launchd 可能找不到它。'))
  }
  return { buzzAcp, buzz }
}

// ------------------------------------------------------------------ credentials

const writeEnv = (values) => {
  ensureDir(WAKE_HOME)
  // Single-quote every value: BUZZ_AUTH_TAG is a JSON array and an unquoted
  // assignment silently loses its double quotes, which the relay then rejects
  // with "restricted: not a relay member".
  const body = Object.entries(values)
    .filter(([, value]) => value)
    .map(([key, value]) => `export ${key}=${shellQuote(value)}`)
    .join('\n')
  writeAtomic(paths.env, `${body}\n`, 0o600)
  chmodSync(paths.env, 0o600)
}

// The owner's NIP-OA attestation for this agent's key. Desktop 1.0 signs one for
// a key it does not hold (src/app/ExternalIdentityAuthorization.tsx). Checked
// here as the buzz CLI will check it, so a wrong paste fails now, not as an
// auth error at the first connection.
const askAuthTag = async (agent) => {
  say('\n  BUZZ_AUTH_TAG 是 owner 给这个 agent 签的授权：')
  say(color.dim('    agent 自己不是社区成员时，relay 凭它放行，不填就连不上；'))
  say(color.dim('    门禁也靠它认出谁是 owner。'))
  if (!agent) {
    say(color.warn('  私钥格式认不出，没法核对授权，只能原样写入'))
    return ask('  BUZZ_AUTH_TAG（留空跳过）')
  }
  say(`  agent 公钥 hex : ${color.bold(agent)}`)
  say(`  agent 公钥 npub: ${npubFromHex(agent)}`)
  say(color.dim('  在 Buzz 1.0 里签：Settings → Security → Authorize external identity'))
  say(color.dim('    1. 把上面的 hex 公钥粘进 Application public key (hex)，点 Authorize identity'))
  say(color.dim('    2. 逐字核对确认框里的 npub 和上面的一样，再点 Authorize this key'))
  say(color.dim('    3. 点 Copy ownership proof，粘贴到下面'))
  say(color.dim('  授权永久有效、撤不回，只给你自己的 agent 签。'))
  for (;;) {
    const text = await ask('  BUZZ_AUTH_TAG（留空跳过）')
    if (!text) {
      say(color.warn('  没填授权：agent 自己不是社区成员的话，relay 不会放行它'))
      return ''
    }
    const result = checkAuthTag(text, agent)
    if (result.json) {
      say(color.ok(`  授权有效，owner ${result.owner}${result.conditions ? `，条件 ${result.conditions}` : ''}`))
      return result.json
    }
    say(color.bad(`  ${result.problem}`))
  }
}

// { env, created }: created when this run made the agent's key.
const collectEnv = async () => {
  const existing = { ...readEnvFile() }
  const fromShell = {
    // Inside a Claude session this is the placeholder (lib/session-identity.mjs).
    BUZZ_PRIVATE_KEY: process.env.BUZZ_PRIVATE_KEY === KEY_PLACEHOLDER ? undefined : process.env.BUZZ_PRIVATE_KEY,
    BUZZ_RELAY_URL: process.env.BUZZ_RELAY_URL,
    BUZZ_AUTH_TAG: process.env.BUZZ_AUTH_TAG,
  }
  const values = { ...fromShell, ...existing }
  let created = false

  if (values.BUZZ_PRIVATE_KEY) {
    const known = pubkeyFromPrivateKey(values.BUZZ_PRIVATE_KEY)
    say(`  已找到私钥 ${color.dim(known ? `(公钥 ${known})` : '(格式认不出)')}`)
  } else {
    say('  需要这个 agent 的 nostr 私钥（nsec1… 或 64 位 hex）。')
    say(color.dim('  0.5.x 的 Buzz Desktop 可以在 agent 的 profile 菜单里 Export；1.0 不提供导出，'))
    say(color.dim(`  只能从装过这个身份的机器上复制同一 profile 的 env（本 profile 是 ${paths.env.replace(homedir(), '~')}）。丢了无法找回。`))
    say(color.dim('  从零新建 agent 时，可以让 buzz-wake 生成私钥：只写进 env，不显示。'))
    if (await askYesNo('  生成新私钥（新建 agent）', 'n')) {
      values.BUZZ_PRIVATE_KEY = generatePrivateKey()
      // Whatever attestation the shell carried was signed for another key.
      delete values.BUZZ_AUTH_TAG
      created = true
      // Kept at once: setup may stop while the owner signs in Desktop, and the
      // next run must find this key rather than make another.
      writeEnv(values)
      say(color.ok(`  已生成，写入 ${paths.env} (600)`))
    } else {
      values.BUZZ_PRIVATE_KEY = await ask('  BUZZ_PRIVATE_KEY')
      if (!values.BUZZ_PRIVATE_KEY) {
        say(color.bad('没有私钥没法继续。'))
        process.exit(1)
      }
    }
  }

  values.BUZZ_RELAY_URL = await ask('  BUZZ_RELAY_URL', values.BUZZ_RELAY_URL || 'http://localhost:3000')
  if (!values.BUZZ_AUTH_TAG) values.BUZZ_AUTH_TAG = await askAuthTag(pubkeyFromPrivateKey(values.BUZZ_PRIVATE_KEY))

  writeEnv(values)
  say(color.ok(`  已写入 ${paths.env} (600)`))
  return { env: values, created }
}

const CLI_TIMEOUT_MS = 15_000

// { user, why, missing }: why says what kept the relay from answering; missing
// is a relay that answered but holds no profile, as for a new agent. The CLI
// exits 2 on network errors and 3 when the relay refuses the key — which the
// sidecar will then hit too. Neither is fatal for install.
const resolveOwnIdentity = (buzz, env) => {
  try {
    const raw = execFileSync(buzz, ['--format', 'compact', 'users', 'get'], {
      encoding: 'utf8',
      env: { ...process.env, ...env },
      timeout: CLI_TIMEOUT_MS,
    })
    const users = JSON.parse(raw)
    if (users.length > 0) return { user: users[0], why: null }
    return { user: null, why: 'relay 上查不到你的资料', missing: true }
  } catch (error) {
    return {
      user: null,
      why: error?.status === 3 ? 'relay 不认这个私钥（鉴权失败，多半还不是成员）' : '暂时连不上 relay',
    }
  }
}

// A new agent has no profile, so colleagues see only its pubkey. It has to
// publish one itself: the CLI signs with the agent's key and adds BUZZ_AUTH_TAG,
// the tag Desktop reads to show whose agent it is (src/features/relay/profiles.ts).
const offerProfile = async (buzz, env) => {
  say('  它在 relay 上还没有资料，同事只能看到一串公钥。资料由它自己带着授权发布，同事才看得出它是谁的 agent。')
  const name = await ask('  显示名（留空跳过）')
  if (!name) {
    say(color.dim(`  以后再发：${wrapperPaths.buzz} users set-profile --name "<显示名>" --about "<一句话简介>"`))
    return
  }
  const about = await ask('  一句话简介（可留空）')
  const result = spawnSync(buzz, ['users', 'set-profile', '--name', name, ...(about ? ['--about', about] : [])], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: CLI_TIMEOUT_MS,
  })
  if (result.status === 0) say(color.ok(`  已发布资料：${name}`))
  else say(color.bad(`  没发布成：${(result.stderr || result.error?.message || `退出码 ${result.status}`).trim()}`))
}

// ------------------------------------------------------- Desktop conflict check

const DESKTOP_REGISTRY = join(
  homedir(),
  'Library',
  'Application Support',
  'xyz.block.buzz.app',
  'agents',
  'managed-agents.json',
)

// 1.0 has no agent_command_override to take over. All we can do is say whether
// it runs this identity now, and warn about the prompts that would make it.
const checkV1Conflict = (pubkey, version) => {
  const { row: hosted, readable } = v1Hosting(pubkey)
  if (!readable) {
    say(color.warn(`  读不懂 Buzz ${version} 的 agent 名册（${V1_IDENTITIES}），没法确认它有没有托管这个身份`))
    say(color.dim('  装完去 Buzz 的 Agents 页看一眼；别点 Import，也别 Delete。'))
    return true
  }
  if (!hosted) {
    say(color.ok(`  Buzz ${version} 没有托管这个身份`))
    if (findAgent(pubkey))
      say(color.dim('  旧版名册里还有它，1.0 会提示导入（Import them now / Import and send / Connect）—— 都别点，导入后它会抢答。'))
    return true
  }
  say(color.bad(`  Buzz ${version} 正在托管这个身份（类型 ${hosted.type || '未知'}），它会回复 owner 的 @，和终端抢答`))
  say(color.dim('  1.0 没有能接管它的设置。先 ⌘Q 退出 Buzz 止损；别在 1.0 里 Delete，那会把它移出所有频道并归档。'))
  return false
}

const checkDesktopConflict = (pubkey) => {
  const app = buzzApp()
  if (app.generation === 'v1' && pubkey) return checkV1Conflict(pubkey, app.version)
  const registry = readJson(DESKTOP_REGISTRY, null)
  if (!Array.isArray(registry) || !pubkey) return true
  const clash = registry.filter((agent) => agent?.pubkey === pubkey && agent?.is_active)
  if (clash.length === 0) {
    say(color.ok('  Desktop 里没有启用同一身份的托管 agent'))
    return true
  }
  say(color.bad(`  Desktop 里有 ${clash.length} 个启用中的 agent 用着同一个身份 (${clash.map((a) => a.name).join(', ')})`))
  say('  它会抢答 @mention —— 那是个没有你终端上下文的全新 Claude。')
  say(color.dim('  退出 Buzz Desktop 后，在 agent 的 profile 菜单里停用/删除它，或跑：'))
  say(color.dim(`    python3 -c "import json,os;p=os.path.expanduser('~/Library/Application Support/xyz.block.buzz.app/agents/managed-agents.json');d=json.load(open(p));[a.update(is_active=False) for a in d if a.get('pubkey')=='${pubkey}'];json.dump(d,open(p,'w'),indent=2)"`))
  return false
}

// ------------------------------------------------------------------- peers

const collectPeers = async (buzz, env, ownPubkey) => {
  const existing = readJson(paths.install, {})?.peers || []
  if (existing.length > 0) {
    say(`  已有白名单 ${existing.length} 人: ${existing.map((p) => p.name || p.pubkey.slice(0, 8)).join(', ')}`)
    if (!(await askYesNo('  要重新设置吗', 'n'))) return existing
  }

  say('  谁的 @ 应该能叫醒你？（同事的 agent，以及他们本人）')
  say(color.dim('  不设的话默认只有你自己的 owner 能触发 —— 同事的 mention 会被静默丢弃，这是最常见的踩坑。'))

  let users = []
  try {
    const raw = execFileSync(buzz, ['--format', 'compact', 'users', 'get'], {
      encoding: 'utf8',
      env: { ...process.env, ...env },
      timeout: CLI_TIMEOUT_MS,
    })
    users = JSON.parse(raw).filter((user) => user.pubkey !== ownPubkey)
  } catch {
    say(color.dim('  (relay 暂时读不到用户列表，只能手输 pubkey)'))
  }

  if (users.length > 0) {
    say('  relay 上认识的人：')
    users.forEach((user, index) => {
      say(`    ${index + 1}. ${user.display_name || '(无名)'}  ${user.pubkey.slice(0, 16)}…`)
    })
    const picked = await ask('  选序号（逗号分隔），或直接粘 pubkey，留空跳过')
    if (!picked) return []
    const peers = []
    for (const token of picked.split(',').map((t) => t.trim()).filter(Boolean)) {
      const index = Number.parseInt(token, 10)
      if (index >= 1 && index <= users.length) {
        peers.push({ pubkey: users[index - 1].pubkey, name: users[index - 1].display_name })
      } else if (/^[0-9a-f]{64}$/i.test(token)) {
        peers.push({ pubkey: token.toLowerCase(), name: null })
      } else {
        say(color.warn(`    忽略无法识别的输入: ${token}`))
      }
    }
    return peers
  }

  const manual = await ask('  逗号分隔的 pubkey（留空跳过）')
  return manual
    .split(',')
    .map((t) => t.trim())
    .filter((t) => /^[0-9a-f]{64}$/i.test(t))
    .map((t) => ({ pubkey: t.toLowerCase(), name: null }))
}

// ------------------------------------------------------------------- policy

const collectPolicy = async () => {
  const config = loadConfig()

  say('  兜底路由：没有显式绑定的消息怎么办？')
  config.default = await askChoice(
    '  ',
    ['newest', 'none'],
    config.default,
  )
  say(color.dim('    newest = 投给最近活跃的 session（不丢消息）；none = 严格只投显式绑定的'))

  say('\n  被绑定的 session 已经关了的时候：')
  say(color.dim('    off    只排队，等你下次打开这个 session 时补上'))
  say(color.dim('    notify 只弹桌面通知（不推荐：不开窗，也不告诉你该恢复哪个，ask 严格更好）'))
  say(color.dim('    ask    弹通知，通知里带上恢复命令'))
  say(color.dim('    auto   直接开一个终端窗口 claude -r 恢复它，并把消息作为第一句（默认）'))
  say(color.dim('           只有你显式 bind 过的频道会开窗，兜底路由命中的一律降级为 notify'))
  config.resume_defaults.mode = await askChoice('  ', RESUME_MODES, config.resume_defaults.mode)

  if (config.resume_defaults.mode === 'auto' || config.resume_defaults.mode === 'ask') {
    config.resume_defaults.terminal = await askChoice('  用哪个终端开窗', TERMINALS, config.resume_defaults.terminal)
    if (config.resume_defaults.terminal === 'custom') {
      say(color.dim('    模板里 {{cmd}} 会被替换成启动脚本路径，{{cwd}} 是工作目录'))
      config.resume_defaults.launch_template = await ask('  启动模板', config.resume_defaults.launch_template || '')
    }
  }

  const subscribe = await askChoice(
    '\n  订阅范围：只有 @ 你的消息，还是绑定频道的全部消息',
    ['mentions', 'all'],
    'mentions',
  )

  config.kinds = [...DEFAULT_KINDS]
  return { config, subscribe }
}

const detectClaudeCommand = async (policy) => {
  if (policy.mode !== 'auto' && policy.mode !== 'ask') return policy.command_template
  say('\n  自动恢复时用什么命令启动 Claude？')
  say(color.dim('    默认 claude -r <id> "$(cat <消息文件>)"'))
  say(color.dim('    如果你平时是带 alias 跑的（比如要 unset 代理），把真实命令写进来。'))
  const custom = await ask('  命令模板', policy.command_template)
  return custom
}

// -------------------------------------------------------------- sidecar script

const writeSidecarScript = ({ buzzAcp, subscribe, kinds }) => writeSidecarScriptFile({ buzzAcp, subscribe, kinds, node: NODE, root: ROOT })

// ------------------------------------------------------------------ hooks

// Caps how long the watcher can stay armed, so it has to sit above
// WATCH_SECONDS (604800) with room to log its own expiry. Claude Code documents
// no upper bound — only a 600s default. 21900 and 86700 are verified honoured:
// watchers reached their own 21600s / 86400s deadlines and logged them, within a
// second of the mark. Above that nothing is measured, so if a future version
// clamps this, the tell is a watcher that vanishes with no "监听到期" line at
// all — a killed hook never gets to log — which surfaces as doctor's "没有
// watcher" warning. Stay far below 2147483 (2^31-1 ms): if the timeout ends up
// in a Node timer, anything above that overflows and fires at once.
const HOOK_TIMEOUT = 605100

const wakeHookEntry = () => ({
  type: 'command',
  command: join(ROOT, 'hooks', 'buzz-wake.sh'),
  asyncRewake: true,
  timeout: HOOK_TIMEOUT,
})

const sessionHookEntry = () => ({
  type: 'command',
  command: join(ROOT, 'hooks', 'buzz-session.sh'),
  timeout: 15,
})

// Runs on every tool call, so it must stay cheap and must never block one:
// 5s is far above the measured 11.5ms and still fails fast if disk hangs.
const drainHookEntry = () => ({
  type: 'command',
  command: join(ROOT, 'hooks', 'buzz-drain.sh'),
  timeout: 5,
})

const turnHookEntry = () => ({
  type: 'command',
  command: join(ROOT, 'hooks', 'buzz-turn.sh'),
  timeout: 5,
})

const isOurs = (entry) => String(entry?.command || '').includes('buzz-wake/hooks/')

// Merge, never replace: the user's existing hooks stay exactly where they are.
const mergeHooks = () => {
  const settings = readJson(claudeSettings, {}) || {}
  if (existsSync(claudeSettings)) {
    const backup = `${claudeSettings}.buzzwake-bak-${nowSeconds()}`
    copyFileSync(claudeSettings, backup)
    say(color.dim(`  已备份 ${backup}`))
  }

  settings.hooks = settings.hooks || {}
  for (const event of ['Stop', 'SessionStart', 'PostToolUse', 'UserPromptSubmit']) {
    const groups = Array.isArray(settings.hooks[event]) ? settings.hooks[event] : []
    // drop our own previous entries so re-running stays idempotent
    const cleaned = groups
      .map((group) => ({ ...group, hooks: (group.hooks || []).filter((entry) => !isOurs(entry)) }))
      .filter((group) => (group.hooks || []).length > 0)
    settings.hooks[event] = cleaned
  }

  settings.hooks.Stop.push({ hooks: [wakeHookEntry()] })
  settings.hooks.SessionStart.push({ hooks: [sessionHookEntry(), wakeHookEntry()] })
  // No matcher: which tool runs next says nothing about when a mention arrives,
  // and narrowing would just move the blind spot around.
  settings.hooks.PostToolUse.push({ hooks: [drainHookEntry()] })
  settings.hooks.UserPromptSubmit.push({ hooks: [turnHookEntry()] })

  writeJsonAtomic(claudeSettings, settings)
  say(color.ok(`  已合并 hook 到 ${claudeSettings}`))
}

// The global helper README「拿代码」sets up reads NOSTR_PRIVATE_KEY, so every git
// command against the relay had to carry the key in its environment. The wrapper
// reads it from the env file. Only offered over the bare helper that setup wrote:
// anything else there is someone's own choice.
const offerGitHelper = async (relayUrl, wrapper) => {
  const key = gitHelperKey(relayUrl)
  if (!wrapper || !key) return
  const current = globalGitHelpers(key)
  if (current.includes(wrapper)) {
    say(color.ok(`  git 的 Buzz 凭证助手已指向 ${wrapper}`))
    return
  }
  const bare = current.find((value) => value.endsWith('/git-credential-nostr'))
  if (!bare) {
    say(color.dim('  全局 git 没配 Buzz 的凭证助手，跳过（配法见 README「拿代码」）'))
    return
  }
  say(`  ${key}`)
  say(color.dim(`    现在: ${bare}（git 命令要带 NOSTR_PRIVATE_KEY）`))
  say(color.dim(`    改成: ${wrapper}（自己从 env 文件读私钥）`))
  if (!(await askYesNo('  改指包装', 'y'))) return
  if (replaceGitHelper(key, bare, wrapper)) say(color.ok('  已改'))
  else say(color.warn('  没改成（需要 git 2.30+ 的 --fixed-value），可以手动改 ~/.gitconfig'))
}

// ----------------------------------------------------------------- launchd

const writePlist = (sidecar) => {
  writeSidecarPlist(sidecar)
  say(color.ok(`  已写入 ${plistPath}`))
}

// -------------------------------------------------------------- work mode

// Two ways to receive the relay push:
//   desktop    – repoint Buzz Desktop's own harness at our spool agent
//   standalone – run our own buzz-acp under launchd
// Both can run at once; delivery is deduped by event id.
const chooseMode = async (pubkey, root) => {
  if (buzzApp().generation === 'v1') {
    say(color.dim('  Buzz 1.0 不再托管 spool agent（没有 agent_command_override 的等价物），只能用 standalone。'))
    return { mode: 'standalone', patchPending: false }
  }
  const spool = join(root, 'agent', 'spool-agent.mjs')
  const info = registryExists() ? describe(pubkey, spool) : { available: false }
  const hasAgent = Boolean(info.agent)

  if (hasAgent) {
    say(`  Buzz Desktop 里有一个用同一身份的托管 agent: ${color.bold(info.agent.name)}`)
    say(color.dim('  它默认会抢答 @mention —— 那是个没有你终端上下文的全新 Claude。'))
    say(color.dim('  把它的 harness 换成 buzz-wake 的 spool agent，它就只推送、不回帖，'))
    say(color.dim('  而且顺带帮我们做进程管理、断线重连和 presence。'))
  } else {
    say(color.dim('  Desktop 里没有用同一身份的托管 agent。'))
  }

  const choices = hasAgent ? ['desktop', 'standalone', 'both'] : ['standalone']
  const fallback = hasAgent ? 'both' : 'standalone'
  say('')
  say(color.dim('    desktop    只用 Desktop 的 harness（最省事，但 Desktop 关着就不推了）'))
  say(color.dim('    standalone 自己跑一个 launchd sidecar（Desktop 开不开都行）'))
  say(color.dim('    both       两个都要，按 event id 去重（最稳）'))
  const mode = await askChoice('  工作模式', choices, fallback)

  // Takeover needs Desktop closed, so it often can't happen during install.
  // Report that as unfinished work instead of a dim aside — until it's done the
  // managed agent still hijacks every @mention.
  let patchPending = false
  if ((mode === 'desktop' || mode === 'both') && hasAgent) {
    if (desktopRunning()) {
      say(color.warn('  ⚠ Buzz Desktop 正在运行，它会覆写注册表 —— 本次跳过接管。'))
      patchPending = true
    } else {
      try {
        const names = patchDesktop(pubkey, { node: NODE, spoolPath: spool })
        say(color.ok(`  已接管 Desktop 的 harness: ${names.join(', ')}`))
      } catch (error) {
        say(color.bad(`  接管失败: ${error.message}`))
        patchPending = true
      }
    }
  }
  return { mode, patchPending }
}

// ------------------------------------------------------------------- PATH

// Every instruction we print says to type bare `buzzwake`, so the command has to
// actually exist. Prefer a dir already on PATH; ~/.local/bin is the fallback
// even when absent from PATH, because telling the user one export line beats
// leaving them with command-not-found.
const BIN_DIRS = [join(homedir(), '.local', 'bin'), join(homedir(), 'bin'), '/usr/local/bin']

const linkOnPath = () => {
  const source = join(ROOT, 'bin', 'buzzwake')
  const onPath = (process.env.PATH || '').split(':')
  // Probe without side effects — mkdir'ing a candidate just to test it would
  // litter ~/bin on machines that never asked for one.
  const usable = (dir) => {
    try {
      accessSync(dir, constants.W_OK)
      return true
    } catch {
      return false
    }
  }
  let target = BIN_DIRS.find((dir) => onPath.includes(dir) && usable(dir))
  if (!target) {
    target = BIN_DIRS[0]
    try {
      ensureDir(target)
    } catch (error) {
      say(color.warn(`  ⚠ 没能创建 ${target}: ${error?.message || error}`))
      return { linkedTo: null, exportNeeded: null }
    }
  }
  const link = join(target, 'buzzwake')
  try {
    // symlinkSync throws on an existing path, and a stale link from an older
    // checkout must lose to this one.
    rmSync(link, { force: true })
    symlinkSync(source, link)
  } catch (error) {
    say(color.warn(`  ⚠ 没能链接 ${link}: ${error?.message || error}`))
    return { linkedTo: null, exportNeeded: null }
  }
  say(color.ok(`  ${link} → ${source}`))
  if (onPath.includes(target)) return { linkedTo: link, exportNeeded: null }
  say(color.warn(`  ⚠ ${target} 不在 PATH 上`))
  return { linkedTo: link, exportNeeded: target }
}

// ------------------------------------------------------------------- main

const main = async () => {
  say(color.bold('\nbuzz-wake 安装\n'))
  say('把 Buzz 的 @mention 从「等下一次轮询」变成「几秒内叫醒你终端里的 Claude」。')

  // Which identity this run installs is decided before the first question, and
  // getting it wrong means overwriting another identity's setup — so say it up front.
  const others = listProfiles().filter((profile) => !profile.current)
  say(`\n${color.dim('profile:')} ${color.bold(profileSlug())}  ${WAKE_HOME}  →  ${LAUNCHD_LABEL}`)
  if (others.length > 0)
    say(color.dim(`另外检测到 ${others.length} 个 profile（${others.map((p) => p.slug).join(', ')}），本次不会碰它们`))

  const total = 10
  // Kept across reinstalls like respond_to: `git pull && ./install.sh` must not
  // switch the intake back.
  const intake = intakeMode(readJson(paths.install, {}) || {})

  step(1, total, '检查依赖')
  const { buzzAcp, buzz } = await preflight({ needAcp: intake !== 'subscribe' })

  step(2, total, '凭据')
  const { env, created } = await collectEnv()

  step(3, total, '身份')
  // From the key itself. Without pubkey_hint the gate passes every message and
  // the sidecar takes whole channels, so every message would wake you; asking
  // the relay fails whenever it is down, and the pubkey an earlier install
  // recorded belongs to whatever key the env file held then.
  const lookup = resolveOwnIdentity(buzz, env)
  const pubkey = pubkeyFromPrivateKey(env.BUZZ_PRIVATE_KEY) || lookup.user?.pubkey || null
  if (lookup.user) say(`  你是 ${color.bold(lookup.user.display_name || '(无名)')} ${color.dim(pubkey)}`)
  else if (pubkey) say(color.warn(`  ${lookup.why}，没取到你的资料；按私钥算出的身份是 ${pubkey}`))
  else say(color.warn(`  ${lookup.why}，私钥格式也认不出（要 nsec1… 或 64 位 hex）—— 门禁会放行所有消息`))
  if (lookup.missing) await offerProfile(buzz, env)
  const clean = checkDesktopConflict(pubkey)

  step(4, total, '谁能叫醒你')
  const peers = await collectPeers(buzz, env, pubkey)
  if (peers.length > 0) say(color.ok(`  白名单 ${peers.length} 人`))
  else say(color.warn('  白名单为空 —— 只有你的 owner 能叫醒你，同事的 @ 会被丢弃'))

  step(5, total, '工作模式')
  const { mode, patchPending } = await chooseMode(pubkey, ROOT)

  step(6, total, '路由与恢复策略')
  const { config, subscribe } = await collectPolicy()
  config.resume_defaults.command_template = await detectClaudeCommand(config.resume_defaults)
  // The installer owns the whole file: what it asked about, merged into what was there.
  const routesWritten = updateRoutes(() => config)
  if (!routesWritten.ok) throw new Error(busyNote('routes.json'))

  step(7, total, '写配置')
  const installWritten = updateInstall((previous) => ({
    node: NODE,
    root: ROOT,
    buzz,
    buzz_acp: buzzAcp,
    peers,
    mode,
    // anyone is only ever set on purpose, so a reinstall must not quietly narrow
    // it back to the allowlist — that would silently stop waking non-peers.
    respond_to: previous.respond_to === 'anyone' ? 'anyone' : peers.length > 0 ? 'allowlist' : 'owner-only',
    subscribe,
    intake,
    // When intake last changed: doctor counts the poll's recoveries from then.
    intake_since: previous.intake_since ?? null,
    pubkey_hint: pubkey,
    installed_at: nowSeconds(),
  }))
  if (!installWritten.ok) throw new Error(busyNote('install.json'))
  const sidecar = intake === 'subscribe' ? null : writeSidecarScript({ buzzAcp, subscribe, kinds: config.kinds })
  if (sidecar) say(color.ok(`  已写入 ${sidecar}`))
  // Skip the backlog buzz-acp would otherwise replay on first connect.
  writeJsonAtomic(paths.state, { ...(readJson(paths.state, {}) || {}), installed_cursor: nowSeconds() })

  step(8, total, '安装 hook 与后台服务')
  mergeHooks()
  const wrappers = ensureSessionWrappers()
  if (wrappers.buzz) say(color.ok(`  会话里的 buzz → ${wrapperPaths.buzz}（运行时才读私钥）`))
  else say(color.warn('  没找到 buzz CLI，会话里的 buzz 没有包装可用'))
  await offerGitHelper(env.BUZZ_RELAY_URL, wrappers.gitHelper ? wrapperPaths.gitHelper : null)
  if (mode === 'desktop') {
    say(color.dim('  desktop 模式：不装 launchd，由 Buzz Desktop 拉起 spool agent'))
  } else if (intake === 'subscribe') {
    say(color.dim('  intake=subscribe：不装 buzz-acp 的 sidecar，消息由 provider 里的订阅接收'))
  } else {
    writePlist(sidecar)
    cmdStart()
  }
  // The buzz CLI signs through it and gets NIP-FI evidence; while it is down the
  // CLI falls back to the key.
  if (!cliSupportsProvider(buzz)) {
    say(color.warn('  这个 buzz CLI 不认 credential provider（Buzz Desktop 0.5.29 起才支持），先不装；buzz CLI 照旧用私钥'))
    say(color.dim('  升级 Buzz Desktop 后重跑 ./install.sh'))
  } else {
    const provider = installProvider({ node: NODE, root: ROOT })
    if (provider.ok) say(color.ok(`  credential provider 已启动（${PROVIDER_LABEL}）`))
    else say(color.warn(`  credential provider 没起来：${provider.message}（buzz CLI 照旧用私钥）`))
  }

  step(9, total, '把 buzzwake 放上 PATH')
  const { exportNeeded } = linkOnPath()

  step(10, total, '体检')
  await new Promise((resolve) => setTimeout(resolve, 4000))
  rl.close()
  const code = cmdDoctor()

  let n = 0
  say(`\n${color.bold('下一步')}（hook 已经生效，不用重开会话）`)
  if (exportNeeded) {
    say(color.warn(`  ${(n += 1)}. 先让 shell 找到这个命令，加到 ~/.zshrc 然后重开终端:`))
    say(`     ${color.bold(`export PATH="${exportNeeded}:$PATH"`)}`)
  }
  if (profileSlug() !== 'default') {
    // Hooks read BUZZWAKE_HOME from the environment they inherit, so the only thing
    // that binds a Claude window to this identity is having it exported before launch.
    say(color.warn(`  ${(n += 1)}. 这是非默认 profile —— 用这个身份跑 Claude 必须先带上 BUZZWAKE_HOME，加到 ~/.zshrc:`))
    say(`     ${color.bold(`alias claude-${profileSlug()}='BUZZWAKE_HOME=${WAKE_HOME} claude'`)}`)
    say(color.dim(`     buzzwake 同理：BUZZWAKE_HOME=${WAKE_HOME} buzzwake doctor`))
  }
  if (created) {
    say(`  ${(n += 1)}. 新 agent 还不在任何频道里：在频道里 @ 它，提示 "is not in this channel" 时点 Invite`)
    say(color.dim('     想让它出现在 Desktop 1.0 的 Agents 页（可选）：装 tools/desktop-bridge 插件后，在侧栏的 buzz-wake 页面登记'))
  }
  if (!readGrant()) {
    say(`  ${(n += 1)}. 社区强制 NIP-FI 之前，在浏览器里登录一次 Builderlab: ${color.bold('buzzwake fi login')}`)
    say(color.dim('     之后授权自动续办，30 天登录一次；没做也不影响现在的使用'))
  }
  say(`  ${(n += 1)}. 在 Claude Code 会话里跑: ${color.bold('buzzwake bind --channel <频道名>')}`)
  say(color.dim('     顺带把当前 session 补注册进来，SessionStart hook 只对新会话生效'))
  say(`  ${(n += 1)}. 验证:                    ${color.bold('buzzwake test')}`)
  if (patchPending) {
    say(color.warn(`  ${(n += 1)}. 收编 Desktop 那个会抢答的托管 agent —— 必须做，否则每条 @ 都有两个回复:`))
    say(`     ${color.bold('osascript -e \'quit app "Buzz"\'')}   # 或者 ⌘Q`)
    say(`     ${color.bold('buzzwake desktop patch')}`)
    say(color.dim('     然后重开 Desktop。之后 buzzwake doctor 的「Desktop 抢答」那行会变绿。'))
  } else if (!clean) {
    // 1.0 has no way to stop one agent short of Delete, which is the one thing not to do.
    say(
      color.warn(
        buzzApp().generation === 'v1'
          ? '  ⚠ Buzz 1.0 正在托管这个身份：先 ⌘Q 退出 Buzz 止损；别在 1.0 里 Delete（会移出所有频道并归档）'
          : '  ⚠ 先把 Desktop 里那个同身份的 agent 停掉，否则它会抢答',
      ),
    )
  }
  return code
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(color.bad(`\n安装失败: ${error?.message || error}`))
    if (process.env.BUZZWAKE_DEBUG) console.error(error?.stack)
    process.exit(1)
  })
