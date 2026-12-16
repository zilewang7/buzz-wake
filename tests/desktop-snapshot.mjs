#!/usr/bin/env node
// Tests for `buzzwake desktop snapshot`, the status the Desktop plugin reads:
// it always exits 0 with one line of JSON, never prints a secret, resolves
// routes to sessions and names what needs fixing, for every profile.
//
//   node tests/desktop-snapshot.mjs

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { relayOf, workingSince } from '../lib/desktop-snapshot.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const CLI = join(ROOT, 'lib', 'cli.mjs')

let passed = 0
let failed = 0

const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want)
  if (ok) {
    passed += 1
    console.log(`  ✓ ${name}`)
    return
  }
  failed += 1
  console.log(`  ✗ ${name}\n      得到 ${JSON.stringify(got)}\n      期望 ${JSON.stringify(want)}`)
}

const AGENT = 'a1'.repeat(32)
const OWNER = 'b2'.repeat(32)
const SECRET_KEY = 'c3'.repeat(32)
const SECRET_TOKEN = 'grant-token-must-not-leak'
const SESSION = '11111111-2222-3333-4444-555555555555'
const GONE_PID = 999_999

const write = (file, text) => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}

// A profile directory as install.sh leaves it, with a few runtime files.
const makeProfile = (home, { intake = 'subscribe', routes, env = true, grant = true } = {}) => {
  write(join(home, 'install.json'), JSON.stringify({ pubkey_hint: AGENT, intake, root: ROOT, respond_to: 'owner-only', peers: [] }))
  if (env)
    write(
      join(home, 'env'),
      [`BUZZ_PRIVATE_KEY='${SECRET_KEY}'`, `BUZZ_RELAY_URL='https://relay.example/'`, `BUZZ_AUTH_TAG='["auth","${OWNER}","","${'ab'.repeat(64)}"]'`].join('\n'),
    )
  if (grant)
    write(join(home, 'fi-grant.json'), JSON.stringify({ token: SECRET_TOKEN, issuer: 'https://issuer.example', agent: AGENT, owner: OWNER, enrolled_at: 1000, expires_in: 100 }))
  write(join(home, 'routes.json'), JSON.stringify(routes ?? { version: 1, default: 'newest', rules: [] }))
  write(
    join(home, 'subscribe.json'),
    JSON.stringify({ status: { state: 'disabled', reason: 'crash', crashes: 5, pid: 1, live_channels: 0, member_channels: 2 } }),
  )
  write(join(home, 'mention-poll.json'), JSON.stringify({ last_ok_at: 500, channels: { names: { 'c0ffee00-0000-0000-0000-000000000000': 'general' } } }))
}

const addSession = (home, id, { label = null, transcript = true } = {}) => {
  const cwd = join(home, 'work')
  const transcriptPath = join(home, 'transcripts', `${id}.jsonl`)
  if (transcript) write(transcriptPath, '{}\n')
  write(join(home, 'sessions', id, 'meta.json'), JSON.stringify({ session_id: id, cwd, transcript: transcriptPath, label, claude_pid: GONE_PID, last_seen: 100 }))
  write(join(home, 'sessions', id, 'pending', '1.json'), '{}')
  const old = new Date(Date.now() - 3600_000)
  utimesSync(join(home, 'sessions', id, 'pending', '1.json'), old, old)
}

const DAY = 86400
const S = {
  recent: '10000000-0000-0000-0000-000000000001',
  worktree: '20000000-0000-0000-0000-000000000002',
  buried: '30000000-0000-0000-0000-000000000003',
  stale: '40000000-0000-0000-0000-000000000004',
  gone: '50000000-0000-0000-0000-000000000005',
}

// A closed session whose transcript holds `text` (none when null), last written at `at`.
const addManagedSession = (home, id, { cwd, at, text }) => {
  const transcriptPath = join(home, 'transcripts', `${id}.jsonl`)
  if (text !== null) {
    write(transcriptPath, text)
    utimesSync(transcriptPath, at, at)
  }
  write(join(home, 'sessions', id, 'meta.json'), JSON.stringify({ session_id: id, cwd, transcript: transcriptPath, label: null, claude_pid: GONE_PID, last_seen: 100 }))
  mkdirSync(join(home, 'sessions', id, 'pending'), { recursive: true })
}

const run = (env, args = ['--current']) => {
  const started = Date.now()
  const result = spawnSync(process.execPath, [CLI, 'desktop', 'snapshot', ...args], { encoding: 'utf8', env: { ...process.env, ...env }, timeout: 20_000 })
  let json = null
  try {
    json = JSON.parse(result.stdout)
  } catch {}
  return { status: result.status, stdout: result.stdout, json, ms: Date.now() - started }
}

const sandbox = mkdtempSync(join(tmpdir(), 'snapshot-test-'))

try {
  console.log('1. 一个 profile：身份、连接和要处理的问题')
  {
    const home = join(sandbox, '.buzz-wake-one')
    makeProfile(home, {
      routes: {
        version: 1,
        default: 'newest',
        resume_defaults: { mode: 'notify' },
        rules: [
          { channel: 'c0ffee00-0000-0000-0000-000000000000', to: [`session:${SESSION}`], resume: { mode: 'off' } },
          { channel: 'deadbeef-0000-0000-0000-000000000000', to: ['label:reviewer'] },
        ],
      },
    })
    addSession(home, SESSION)
    const { status, stdout, json, ms } = run({ BUZZWAKE_HOME: home })
    const profile = json?.profiles?.[0]
    check('退出码 0，输出一行 JSON', [status, stdout.trim().split('\n').length, json?.version], [0, 1, 1])
    check('不到两秒', ms < 2000, true)
    check('agent、owner、relay（https 转成 wss，去掉结尾的 /）', [profile.agent, profile.owner, profile.relay], [AGENT, OWNER, 'wss://relay.example'])
    check('私钥和授权 token 都没出现在输出里', [stdout.includes(SECRET_KEY), stdout.includes(SECRET_TOKEN)], [false, false])
    check('谁能叫醒它', [profile.respond_to, profile.peers], ['owner-only', 0])
    check('订阅熔断记成问题', profile.subscription.problem, 'crash-breaker')
    check('频道名来自补拉的缓存', profile.channels.map((channel) => channel.name), ['general', null])
    check('session 规则解析到那个会话，目录写成 ~ 开头时保持原样', profile.channels[0].to.map((target) => [target.session, target.state, target.pending]), [[SESSION.slice(0, 8), 'dormant', 1]])
    check('session id 在规则里只留前 8 位', profile.channels[0].selectors, [`session:${SESSION.slice(0, 8)}`])
    check('频道自己的关窗策略优先', [profile.channels[0].resume, profile.channels[1].resume], ['off', 'notify'])
    check('没人认领的 label：解析为空', profile.channels[1].to, [])
    check('其他频道走 newest，挑到最近的会话', profile.default_route.to.map((target) => target.session), [SESSION.slice(0, 8)])
    const codes = profile.warnings.map((warning) => warning.code)
    check('provider 没跑：要处理，并给出命令', profile.warnings.find((warning) => warning.code === 'provider-down')?.fix, 'buzzwake restart')
    check('label 没人认领：要处理，并给出绑定命令', profile.warnings.find((warning) => warning.code === 'label-unclaimed')?.fix, 'buzzwake bind --label reviewer')
    check('积压超过 10 分钟：要处理', codes.includes('pending-stuck'), true)
    check('provider 没跑时不再报订阅本身的问题', codes.includes('subscription-crash-breaker'), false)
    check('授权已过期（发放时间很早）：标成快过期', profile.fa.expiring, true)
    check('提交号来自代码目录', /^[0-9a-f]{4,40}$/.test(profile.commit || ''), true)
  }

  console.log('2. 坏掉的配置也照样回答')
  {
    const home = join(sandbox, '.buzz-wake-broken')
    write(join(home, 'install.json'), '{not json')
    write(join(home, 'routes.json'), '[]')
    const { status, json } = run({ BUZZWAKE_HOME: home })
    check('退出码 0，仍是 JSON', [status, json?.version], [0, 1])
    check('不知道身份时 agent 为空，不瞎猜', json.profiles[0].agent, null)
    const missing = run({ BUZZWAKE_HOME: join(sandbox, 'nowhere') })
    check('目录不存在：退出码 0，仍是 JSON', [missing.status, missing.json?.version], [0, 1])
  }

  console.log('3. 本机的每个 profile 都列出来，当前的排第一')
  {
    const home = join(sandbox, 'home')
    makeProfile(join(home, '.buzz-wake'))
    makeProfile(join(home, '.buzz-wake-second'), { intake: 'acp' })
    const { status, json } = run({ HOME: home, BUZZWAKE_HOME: join(home, '.buzz-wake') }, [])
    check('退出码 0', status, 0)
    check('两个 profile，当前的在前', json.profiles.map((profile) => [profile.slug, profile.intake]), [['default', 'subscribe'], ['second', 'acp']])
    check('另一个 profile 由它自己的 BUZZWAKE_HOME 读出', json.profiles[1].agent, AGENT)
  }

  console.log('4. 管理页要的字段：全部会话、原样的规则、门禁、成员频道、结论')
  {
    const home = join(sandbox, '.buzz-wake-mgr')
    const now = Math.floor(Date.now() / 1000)
    const GENERAL = 'c0ffee00-0000-0000-0000-000000000000'
    const OPS = '0b5e0b5e-0000-0000-0000-000000000000'
    const ALICE = 'd4'.repeat(32)
    const BOB = 'e5'.repeat(32)
    const routes = {
      version: 1,
      default: 'newest',
      resume_defaults: { mode: 'notify', quiet_hours: ['22:00', '08:00'] },
      rules: [
        { channel: GENERAL, to: [`session:${S.recent}`], resume: { mode: 'off' } },
        { channel: 'ops', to: ['label:reviewer'] },
        { channel: '*', to: ['newest'] },
        { channel: GENERAL, from: ALICE, to: ['all'] },
      ],
    }
    makeProfile(home, { routes })
    write(join(home, 'install.json'), JSON.stringify({ pubkey_hint: AGENT, intake: 'subscribe', root: ROOT, respond_to: 'allowlist', peers: [{ pubkey: ALICE, name: 'Alice' }, { pubkey: BOB }] }))
    write(
      join(home, 'subscribe.json'),
      JSON.stringify({
        known: [{ id: GENERAL, name: 'general', type: 'stream' }],
        outages: [{ from: now - 7200, to: now - 7000 }, { from: now - 100_000, to: now - 99_000 }, { from: now - 3000, to: now - 2000, channel: GENERAL, truncated: true }],
        status: { state: 'live', pid: 1, live_channels: 2, member_channels: 2 },
      }),
    )
    write(
      join(home, 'mention-poll.json'),
      JSON.stringify({
        last_ok_at: now,
        channels: { names: { [GENERAL]: 'general', [OPS]: 'ops' }, types: { [OPS]: 'stream' } },
        recovered: [{ at: now - 60, delivered: true }, { at: now - 120, delivered: false }, { at: now - 200_000, delivered: true }],
      }),
    )
    // A repository, a worktree of it on a detached commit, and a plain directory.
    const repo = join(home, 'repo')
    write(join(repo, '.git', 'HEAD'), 'ref: refs/heads/feature/login\n')
    write(join(repo, '.git', 'worktrees', 'wt', 'HEAD'), `${'9f'.repeat(20)}\n`)
    const worktree = join(home, 'wt')
    write(join(worktree, '.git'), 'gitdir: ../repo/.git/worktrees/wt\n')
    const plain = join(home, 'plain')
    mkdirSync(join(repo, 'pkg'), { recursive: true })
    mkdirSync(plain, { recursive: true })
    const prompt = (text) => `${JSON.stringify({ type: 'last-prompt', lastPrompt: text, sessionId: 'x' })}\n`
    const filler = (bytes) => `${JSON.stringify({ type: 'assistant', text: 'z'.repeat(bytes) })}\n`
    const longPrompt = `  fix   the\n  login   bug ${'x'.repeat(200)}`
    addManagedSession(home, S.recent, { cwd: join(repo, 'pkg'), at: now - 60, text: prompt('first one') + filler(200_000) + prompt(longPrompt) + filler(100) })
    addManagedSession(home, S.worktree, { cwd: worktree, at: now - 600, text: prompt('in the worktree') })
    addManagedSession(home, S.buried, { cwd: plain, at: now - 900, text: prompt('too far back') + filler(1_100_000) })
    addManagedSession(home, S.stale, { cwd: plain, at: now - 40 * DAY, text: prompt('old') })
    addManagedSession(home, S.gone, { cwd: plain, at: now, text: null })
    const routesBytes = readFileSync(join(home, 'routes.json'))
    const installBytes = readFileSync(join(home, 'install.json'))
    const { stdout, json } = run({ BUZZWAKE_HOME: home })
    const profile = json.profiles[0]
    const list = profile.session_list
    check('会话列表：开着的和 30 天内关的，最近的在前，编号完整', list.map((session) => session.id), [S.recent, S.worktree, S.buried])
    check('不存在的会话记进 counts.gone', profile.sessions, { live: 0, dormant: 4, gone: 1 })
    check('每个会话的字段', Object.keys(list[0]).sort(), ['branch', 'cwd', 'id', 'label', 'last_active_at', 'last_prompt', 'oldest_pending_at', 'pending', 'state', 'working_since'])
    check('最近活动取 transcript 时间', list[0].last_active_at, now - 60)
    check('分支：子目录往上找到仓库；worktree 跟到它的 gitdir，分离时给短 sha；不是仓库为空', list.map((session) => session.branch), ['feature/login', '9f9f9f9', null])
    check('最近一条提示：最后一条记录，空白合并，最多 80 字', list[0].last_prompt, `fix the login bug ${'x'.repeat(62)}`)
    check('最后 1 MiB 里没有提示：为空', list[2].last_prompt, null)
    const cacheFile = join(home, 'cache', 'last-prompt.json')
    check('提示缓存在 profile 目录里，只有自己可读', (statSync(cacheFile).mode & 0o777).toString(8), '600')
    const cache = JSON.parse(readFileSync(cacheFile, 'utf8'))
    const recentTranscript = join(home, 'transcripts', `${S.recent}.jsonl`)
    cache[recentTranscript].prompt = 'from the cache'
    writeFileSync(cacheFile, JSON.stringify(cache))
    check('transcript 没变：用缓存，不重读', run({ BUZZWAKE_HOME: home }).json.profiles[0].session_list[0].last_prompt, 'from the cache')
    appendFileSync(recentTranscript, prompt('a newer one'))
    utimesSync(recentTranscript, now - 30, now - 30)
    check('transcript 变了：重读', run({ BUZZWAKE_HOME: home }).json.profiles[0].session_list[0].last_prompt, 'a newer one')

    const routing = profile.routing
    check('revision 是 routes.json 字节 sha256 的前 16 位', routing.revision, createHash('sha256').update(routesBytes).digest('hex').slice(0, 16))
    check('规则原样、按顺序，* 规则也在', routing.rules.map((rule) => [rule.index, rule.channel, rule.from, rule.to]), [[0, GENERAL, null, [`session:${S.recent}`]], [1, 'ops', null, ['label:reviewer']], [2, '*', null, ['newest']], [3, GENERAL, ALICE, ['all']]])
    check('频道：uuid 和成员频道里的名字都对上 id 和名字', routing.rules.map((rule) => [rule.channel_id, rule.channel_name]), [[GENERAL, 'general'], [OPS, 'ops'], [null, null], [GENERAL, 'general']])
    check('关窗后：规则自己的，或 null 跟默认', routing.rules.map((rule) => rule.resume), ['off', null, null, null])
    check('被前面的规则遮住：同频道或 *', routing.rules.map((rule) => rule.shadowed), [false, false, false, true])
    check('现在会叫醒谁：和路由器一致（all 没有开着的会话时落到兜底）', routing.rules.map((rule) => rule.picks), [[S.recent], [], [S.recent], [S.recent]])
    check('兜底', [routing.default, routing.default_picks], ['newest', [S.recent]])
    check('关窗后的默认做法', routing.resume_defaults, { mode: 'notify', terminal: 'warp', cooldown_seconds: 600, max_windows_per_hour: 3, quiet_hours: '22:00-08:00', skip_when_locked: true })
    check('门禁：配置值、实际生效、白名单带名字', profile.access, {
      revision: createHash('sha256').update(installBytes).digest('hex').slice(0, 16),
      respond_to: 'allowlist',
      effective: 'allowlist',
      peers: [{ pubkey: ALICE, name: 'Alice' }, { pubkey: BOB, name: null }],
    })
    check('成员频道：订阅知道的加上补拉列出的', profile.member_channels, [{ id: GENERAL, name: 'general', type: 'stream' }, { id: OPS, name: 'ops', type: 'stream' }])
    check('24 小时断开：只算连接的缺口', profile.subscription.outages_24h, { count: 1, longest_s: 200 })
    check('24 小时补收送到的 @', profile.backfill.recovered_24h, 1)
    const provider = profile.health.items.find((item) => item.code === 'provider-down')
    check('结论：provider 没跑是 bad，按钮是重启', [profile.health.level, provider], ['bad', { code: 'provider-down', level: 'bad', params: {}, action: { op: 'services.restart' } }])
    check('label 没人认领：warn，没有按钮', profile.health.items.find((item) => item.code === 'label-unclaimed')?.action, null)
    check('旧字段照旧', [json.version, profile.respond_to, profile.channels.length, profile.warnings.length > 0], [1, 'allowlist', 3, true])
    check('私钥和授权 token 都没出现在输出里', [stdout.includes(SECRET_KEY), stdout.includes(SECRET_TOKEN)], [false, false])
  }

  console.log('5. 150 个会话：最多列 50 个，照样很快')
  {
    const home = join(sandbox, '.buzz-wake-many')
    makeProfile(home)
    const now = Math.floor(Date.now() / 1000)
    for (let index = 0; index < 150; index += 1)
      addManagedSession(home, `${String(index).padStart(8, '0')}-0000-0000-0000-000000000000`, { cwd: join(home, 'work'), at: now - index * 60, text: '{}\n' })
    const { json, ms } = run({ BUZZWAKE_HOME: home })
    const list = json.profiles[0].session_list
    check('最多 50 个，最近的在前', [list.length, list[0].id.slice(0, 8), list[49].id.slice(0, 8)], [50, '00000000', '00000049'])
    check('不到两秒', ms < 2000, true)
  }

  console.log('6. 补拉：一次失败不报，一直失败才报')
  {
    const home = join(sandbox, '.buzz-wake-poll')
    makeProfile(home)
    const now = Math.floor(Date.now() / 1000)
    const backfill = (state) => {
      write(join(home, 'mention-poll.json'), JSON.stringify(state))
      const profile = run({ BUZZWAKE_HOME: home }).json.profiles[0]
      return [profile.backfill.failing, profile.health.items.some((item) => item.code === 'backfill-failing')]
    }
    const error = { at: now - 20, message: 'ch=11111111 exit timeout' }
    check('刚报错，1 分钟前还成功过：不报', backfill({ last_ok_at: now - 60, last_error: error, failures: 1 }), [false, false])
    check('睡醒后第一轮失败，上次成功在 1 小时前：不报', backfill({ last_ok_at: now - 3600, last_error: error, failures: 1 }), [false, false])
    check('连着两轮失败，15 分钟以上没成功过：报', backfill({ last_ok_at: now - 1000, last_error: error, failures: 2 }), [true, true])
    check('连着失败，从没成功过：报', backfill({ last_error: error, failures: 3 }), [true, true])
    check('没有错误：不报', backfill({ last_ok_at: now - 5000 }), [false, false])
  }

  console.log('7. 纯函数')
  {
    check('relay：https 转 wss，去掉结尾斜杠', relayOf('https://relay.example/'), 'wss://relay.example')
    check('relay：不是 URL 就为空', relayOf('relay.example'), null)
    check('正在处理：开着的会话，提交提示后还没 Stop', workingSince({ state: 'live' }, { turnActive: 200, idleMs: 150_000 }), 200)
    check('Stop 晚于提示：空闲', workingSince({ state: 'live' }, { turnActive: 200, idleMs: 250_000 }), null)
    check('关着的会话不算正在处理', workingSince({ state: 'dormant' }, { turnActive: 200, idleMs: null }), null)
    check('没有提示：空闲', workingSince({ state: 'live' }, { turnActive: null, idleMs: null }), null)
  }
} finally {
  rmSync(sandbox, { recursive: true, force: true })
}

console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}：${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
