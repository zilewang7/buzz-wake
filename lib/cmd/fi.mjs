// buzzwake fi — this profile's NIP-FA authorization:
//   login    sign in to Builderlab in the browser, keep the session in the
//            Keychain for renewals, enroll the agent
//   status   grant, session, provider, last assertion and renewal
//   test     have the provider mint an assertion now and check it
//   enable   install and start the credential provider (launchd)
//   disable  stop it; the buzz CLI goes back to the key
//   forget   delete the local grant and the stored session (never revokes)

import { spawn } from 'node:child_process'
import { color } from '../args.mjs'
import { intakeMode, loadInstall, readEnvFile } from '../install-info.mjs'
import { nowSeconds } from '../util.mjs'
import { ADAPTER, AdapterError, boundIdentity, enroll, exchangeLogin, startLogin } from '../builderlab.mjs'
import { agentIdentity, assertionRelayOf, normalizeRelay, runProvider } from '../provider.mjs'
import { grantExpiry, hasSession, readGrant, readStatus, removeGrant, removeSession, saveSession, updateStatus, writeGrant } from '../fi-store.mjs'
import { callProvider, providerEnv } from '../cli-env.mjs'
import { cliSupportsProvider, installProvider, providerLoaded, removeProvider } from '../provider-service.mjs'
import { ensureSessionWrappers } from '../session-identity.mjs'

// BUZZWAKE_OPEN_BIN lets tests sign in without a browser.
const OPEN = process.env.BUZZWAKE_OPEN_BIN || '/usr/bin/open'
const say = (text = '') => console.log(text)
const days = (seconds) => `${(seconds / 86_400).toFixed(1)} 天`
const date = (seconds) => new Date(seconds * 1000).toLocaleString()
const ago = (seconds) => {
  const passed = nowSeconds() - seconds
  return passed < 3600 ? `${Math.max(1, Math.round(passed / 60))} 分钟前` : `${(passed / 3600).toFixed(1)} 小时前`
}

const refuse = (text) => {
  console.error(color.bad(text))
  return 1
}

const identityOrNull = () => {
  const identity = agentIdentity()
  if (!identity.problem) return identity
  console.error(color.bad(identity.problem))
  return null
}

const login = async () => {
  const identity = identityOrNull()
  if (!identity) return 1
  const started = await startLogin()
  say('在浏览器里登录 Builderlab。已经自动打开；没打开的话，手动打开：')
  say(started.url)
  spawn(OPEN, [started.url], { stdio: 'ignore', detached: true }).unref()
  const code = await started.code()
  const { session, expiresAt, offset } = await exchangeLogin({ code, handoffSecret: started.handoffSecret })
  if (offset !== null && Math.abs(offset) > 60) return refuse(`本机时钟和 Builderlab 差 ${offset} 秒，NIP-98 证明会被拒；先校时再登录`)
  const bound = await boundIdentity({ session })
  if (bound !== identity.owner)
    return refuse(`这个 Builderlab 账号绑定的是 ${bound || '（没绑定）'}，不是这个 agent 的 owner ${identity.owner}。没办授权`)
  const kept = saveSession(identity.agent, session)
  const grant = await enroll({ session, privateKey: identity.privateKey, agent: identity.agent, owner: identity.owner, attestation: identity.attestation })
  const enrolledAt = nowSeconds()
  writeGrant({
    version: 1,
    adapter: ADAPTER,
    relay: assertionRelayOf(identity.relay),
    owner: identity.owner,
    agent: identity.agent,
    issuer: grant.issuer,
    token: grant.token,
    expires_in: grant.expiresIn,
    enrolled_at: enrolledAt,
    session_expires_at: kept ? expiresAt : null,
  })
  updateStatus({ needs_login: false, last_renew_at: enrolledAt, last_renew_error: null })
  say(color.ok(`✓ 办好授权${grant.expiresIn ? `，寿命 ${days(grant.expiresIn)}` : ''}；之前的授权随之作废`))
  if (kept) say(color.ok(`✓ 会话存进了 Keychain，${date(expiresAt)} 到期；在那之前授权会自动续办，到期前要再登录一次`))
  else say(color.warn('! 会话没能存进 Keychain：授权到期后要再跑 buzzwake fi login'))
  if (!providerEnv()) say(color.dim('  provider 没在跑：buzzwake fi enable'))
  return 0
}

const status = () => {
  const identity = identityOrNull()
  if (!identity) return 1
  const now = nowSeconds()
  const grant = readGrant()
  const lapse = grantExpiry(grant)
  const state = readStatus()
  const line = (name, text) => say(`  ${name.padEnd(8)} ${text}`)
  if (!grant) line('授权', '没有（buzzwake fi login）')
  else if (grant.agent !== identity.agent || grant.owner !== identity.owner) line('授权', color.bad('不是这个 agent 的（buzzwake fi login）'))
  else line('授权', lapse ? `${lapse > now ? `还剩 ${days(lapse - now)}` : color.bad('已过期')}（${date(lapse)}），签发方 ${grant.issuer}` : `有，签发方 ${grant.issuer}`)
  const left = Number.isInteger(grant?.session_expires_at) ? grant.session_expires_at - now : null
  line('会话', hasSession(identity.agent) ? `Keychain 里有${left === null ? '' : left > 0 ? `，还剩 ${days(left)}` : color.bad('，已过期')}` : '没有（自动续办要用它：buzzwake fi login）')
  line('provider', providerEnv() ? '在跑' : providerLoaded() ? color.warn('launchd 加载了，但没在服务（看 logs/provider.log）') : '没在跑（buzzwake fi enable）')
  line('铸断言', state.last_mint_at ? `${ago(state.last_mint_at)}${state.last_mint_error ? color.warn(` 失败：${state.last_mint_error}`) : ` 成功，断言寿命 ${state.assertion_seconds} 秒`}` : '还没有')
  line('续办', state.last_renew_at ? `${ago(state.last_renew_at)}${state.last_renew_error ? color.warn(` 失败：${state.last_renew_error}`) : ' 成功'}` : '还没有')
  line('社区', state.requires_nip_fi === true ? color.warn('要求 NIP-FI') : state.requires_nip_fi === false ? '不要求 NIP-FI' : '还不知道')
  if (state.needs_login) say(color.warn('  需要重新登录：buzzwake fi login'))
  return 0
}

const test = async () => {
  const relay = normalizeRelay(readEnvFile().BUZZ_RELAY_URL)
  if (!relay) return refuse('env 里没有可用的 BUZZ_RELAY_URL')
  // Where the community does not enforce NIP-FI, the provider answers at once
  // and mints in the background, so ask again for a few seconds.
  let answer = await callProvider('federated_identity', [relay])
  for (let tries = 0; tries < 16 && !answer.error && !answer.result; tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 500))
    answer = await callProvider('federated_identity', [relay])
  }
  if (answer.error) return refuse(`没拿到断言：${answer.error} ${answer.message}`)
  if (!answer.result) {
    const failure = readStatus().last_mint_error
    return refuse(`provider 没给断言${failure ? `，上次铸断言失败：${failure}` : ''}（详情看 buzzwake fi status）`)
  }
  const claims = JSON.parse(Buffer.from(answer.result.split('.')[1], 'base64url'))
  say(color.ok(`✓ 拿到断言：寿命 ${claims.exp - claims.iat} 秒，还剩 ${claims.exp - nowSeconds()} 秒，aud ${claims.aud}`))
  return 0
}

const enable = async () => {
  const install = loadInstall()
  if (!install.node || !install.root) return refuse('install.json 里没有 node 或 root，先跑 ./install.sh')
  // An older CLI ignores the provider and, with the key taken away, has no identity.
  if (!cliSupportsProvider(install.buzz))
    return refuse(`${install.buzz || 'buzz CLI'} 不认 credential provider（Buzz Desktop 0.5.29 起才支持）：先升级 Buzz Desktop，再重跑 ./install.sh`)
  if (!identityOrNull()) return 1
  const result = installProvider({ node: install.node, root: install.root })
  if (!result.ok) return refuse(`launchd 没能启动 provider：${result.message}`)
  // So this session's bin/buzz and buzzgit switch now, not at the next session.
  ensureSessionWrappers()
  for (let waited = 0; waited < 50 && !providerEnv(); waited += 1) await new Promise((resolve) => setTimeout(resolve, 100))
  if (!providerEnv()) return refuse('launchd 加载了 provider，但它没起来：看 logs/provider.log')
  say(color.ok('✓ provider 在跑，之后的 buzz CLI 调用都经它（停用：buzzwake fi disable）'))
  return 0
}

const disable = () => {
  // Under subscribe the provider is the realtime intake too.
  if (intakeMode() === 'subscribe')
    return refuse('intake=subscribe：provider 同时是实时通道，停用它就只剩 3 分钟一轮的补拉。要停用，先 buzzwake intake acp')
  removeProvider()
  say(color.ok('✓ 停用了 provider；buzz CLI 退回私钥直签'))
  return 0
}

const forget = () => {
  const identity = identityOrNull()
  removeGrant()
  if (identity) removeSession(identity.agent)
  updateStatus({ needs_login: true })
  say(color.ok('✓ 删掉了本地授权和 Keychain 里的会话（Builderlab 那边没吊销；要再用就 buzzwake fi login）'))
  return 0
}

const SUBCOMMANDS = { login, status, test, enable, disable, forget }

export const cmdFi = async (args) => {
  const run = SUBCOMMANDS[args._[1]]
  if (!run) return refuse('用法：buzzwake fi login | status | test | enable | disable | forget')
  try {
    return await run(args)
  } catch (error) {
    if (error instanceof AdapterError) return refuse(error.message)
    throw error
  }
}

// launchd's entry for the provider job.
export const cmdProvider = () => runProvider()

// For buzzgit: the git config key and header that carry the assertion to this
// community, one per line; nothing when there is none to carry.
export const cmdInternalFiHeader = async () => {
  const relay = normalizeRelay(readEnvFile().BUZZ_RELAY_URL)
  if (!relay) return 0
  const answer = await callProvider('federated_identity', [relay])
  if (!answer.result) return 0
  say(`http.${new URL(relay.replace(/^ws(s?):/, 'http$1:')).origin}/.extraHeader`)
  say(`Nostr-Federated-Identity: Bearer ${answer.result}`)
  return 0
}
