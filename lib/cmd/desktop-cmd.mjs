import { join } from 'node:path'
import { color } from '../args.mjs'
import { loadInstall } from '../install-info.mjs'
import { describe, patch, unpatch, desktopRunning, registryExists, findAgent } from '../desktop.mjs'
import { buzzApp, v1Hosting, V1_IDENTITIES } from '../buzz-app.mjs'

const spoolPath = (install) => join(install.root || process.cwd(), 'agent', 'spool-agent.mjs')

// 1.0 runs agents from its own store and never executes agent_command_override,
// so there is nothing to patch — only whether it runs this identity to report.
const v1Desktop = (action, pubkey, app) => {
  if (action !== 'status') {
    console.error(color.bad(`Buzz ${app.version} 不读 agent_command_override，desktop ${action} 对它无效。`))
    console.error(color.dim('1.0 下 buzz-wake 只用 standalone 模式；别在 1.0 里导入这个身份。'))
    return 1
  }
  if (!pubkey) {
    console.error(color.bad('不知道你的 pubkey。先跑 ./install.sh，或传 --pubkey <hex>'))
    return 1
  }
  console.log(`Buzz Desktop : ${app.version}（${app.bundleId}）`)
  const { row: hosted, readable } = v1Hosting(pubkey)
  if (!readable) {
    console.log(color.warn(`读不懂 1.0 的 agent 名册（${V1_IDENTITIES}），没法确认它有没有托管这个身份`))
    console.log(color.dim('打开 Buzz 的 Agents 页看一眼；别点 Import，也别 Delete。'))
    return 1
  }
  if (!hosted) {
    console.log(color.ok('1.0 没有托管这个身份 —— 不会抢答'))
    if (findAgent(pubkey))
      console.log(color.dim('旧版名册里还有它，1.0 会提示导入（Import them now / Import and send / Connect）—— 都别点。'))
    return 0
  }
  console.log(color.bad(`1.0 正在托管这个身份（类型 ${hosted.type || '未知'}）—— 它会回复 owner 的 @，和终端抢答`))
  console.log(color.dim('先 ⌘Q 退出 Buzz 止损；别在 1.0 里 Delete，那会把它移出所有频道并归档。'))
  return 1
}

// For the Desktop plugin (tools/desktop-bridge): one line of JSON, exit 0 even
// on failure, since the plugin's host returns nothing for a non-zero exit.
// Imported when run, so no hook ever loads it.
const printSnapshot = async (args) => {
  let snapshot
  try {
    const { buildSnapshot } = await import('../desktop-snapshot.mjs')
    snapshot = buildSnapshot({ current: Boolean(args.current) })
  } catch (error) {
    snapshot = { version: 1, error: String(error?.message || error).slice(0, 200) }
  }
  process.stdout.write(`${JSON.stringify(snapshot)}\n`)
  return 0
}

export const cmdDesktop = async (args) => {
  const action = args._[1] || 'status'
  if (action === 'snapshot') return printSnapshot(args)
  // The plugin's write channel; arguments are ignored, the request is stdin.
  if (action === 'act') return (await import('../act/run.mjs')).runAct()
  const install = loadInstall()
  const pubkey = args.pubkey || install.pubkey_hint

  const app = buzzApp()
  if (app.generation === 'v1') return v1Desktop(action, pubkey, app)

  if (!registryExists()) {
    console.log(color.dim('这台机器上没有 Buzz Desktop 的 agent 注册表，跳过。'))
    return 0
  }
  if (!pubkey) {
    console.error(color.bad('不知道你的 pubkey。先跑 ./install.sh，或传 --pubkey <hex>'))
    return 1
  }

  const spool = spoolPath(install)

  if (action === 'status') {
    const info = describe(pubkey, spool)
    console.log(`Desktop 进程 : ${desktopRunning() ? color.warn('运行中') : color.dim('未运行')}`)
    if (!info.agent) {
      console.log(color.dim('注册表里没有用这个身份的托管 agent —— 不会抢答。'))
      return 0
    }
    const a = info.agent
    console.log(`托管 agent   : ${a.name}`)
    console.log(`  是否接管   : ${a.patched ? color.ok('已接管（不会抢答）') : color.bad('未接管 —— 它会抢答')}`)
    console.log(`  override   : ${a.override || color.dim('(空)')}`)
    console.log(`  args       : ${JSON.stringify(a.args)}`)
    console.log(`  respond_to : ${a.respond_to}   parallelism: ${a.parallelism}`)
    if (!a.patched) console.log(color.dim('  → buzzwake desktop patch（需先退出 Desktop）'))
    return a.patched ? 0 : 1
  }

  if (action === 'patch' || action === 'unpatch') {
    if (desktopRunning()) {
      console.error(color.bad('Buzz Desktop 正在运行，它会覆写注册表 —— 改了也白改。'))
      console.error(`先退出它:  ${color.bold(`osascript -e 'quit app "Buzz"'`)}   ${color.dim('（或 ⌘Q）')}`)
      console.error(`再重跑:    ${color.bold(`buzzwake desktop ${action}`)}`)
      return 1
    }
    try {
      const names =
        action === 'patch' ? patch(pubkey, { node: install.node || process.execPath, spoolPath: spool }) : unpatch(pubkey)
      console.log(`${color.ok(action === 'patch' ? '已接管' : '已还原')} ${names.join(', ')}`)
      console.log(color.dim('重开 Buzz Desktop 生效。'))
      return 0
    } catch (error) {
      console.error(color.bad(String(error.message || error)))
      return 1
    }
  }

  console.error(`未知子命令 ${action}（可用: status | patch | unpatch）`)
  return 1
}
