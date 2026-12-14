// Wires the subscription into the provider process:
// the relay subscriber, the intake child runner and the receipts. runProvider
// imports this only under intake=shadow or subscribe, so under acp none of it
// is even loaded.

import { appendJsonl } from './util.mjs'
import { paths } from './paths.mjs'
import { loadInstall, readEnvFile, resolveBuzzCli } from './install-info.mjs'
import { authorVerdict, ownerFromAuthTag, peerKeys, respondMode } from './author-gate.mjs'
import { mentionPubkeys } from './parse-event.mjs'
import { signEvent } from './nostr-key.mjs'
import { startSubscriber } from './subscriber.mjs'
import { createIntakeRunner } from './intake-runner.mjs'
import { createReceipts } from './receipts.mjs'
import { channelLister, runBuzzJson } from './subscribe-channels.mjs'
import { subscriberLogger } from './subscribe-state.mjs'

// The sidecar's PATH: custom terminal templates run through /bin/sh and may
// name a terminal from Homebrew, which the provider's own PATH lacks.
export const INTAKE_PATH = '/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin'

const fetchInfo = async (httpUrl) => {
  try {
    const response = await fetch(httpUrl, { headers: { Accept: 'application/nostr+json' }, signal: AbortSignal.timeout(5000) })
    return await response.json()
  } catch {
    return null
  }
}

const jsonObject = (text) => {
  try {
    const value = JSON.parse(text)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

// The relay's NIP-11 when upgrades keep failing, and in one line what answered:
// Cloudflare, a draining relay, NIP-FI unavailable (503 "authorization
// unavailable"), or nothing at all. status is null when nothing answered; info
// is the document when one came back; unavailable marks that 503.
export const probeInfo = async (httpUrl) => {
  try {
    const response = await fetch(httpUrl, { headers: { Accept: 'application/nostr+json' }, signal: AbortSignal.timeout(5000) })
    const text = await response.text()
    const body = text.replace(/\s+/g, ' ').slice(0, 120)
    const unavailable = response.status === 503 && body.includes('authorization unavailable') ? '（NIP-FI 暂不可用）' : ''
    const server = response.headers.get('server') || '?'
    return { status: response.status, server, unavailable: Boolean(unavailable), info: response.ok ? jsonObject(text) : null, line: `HTTP ${response.status}${unavailable} server=${server} ${body}` }
  } catch (error) {
    // fetch says only "fetch failed"; DNS, refused, TLS and the like are in the cause.
    const cause = error?.cause?.code || error?.cause?.message
    return { status: null, server: null, info: null, line: `请求失败：${error?.message || error}${cause ? `（${cause}）` : ''}` }
  }
}

// mode: 'shadow' | 'subscribe'; assertions: the provider core's;
// identity(): runProvider's; provider: { url, token } this process serves.
export const startSubscription = ({ mode, assertions, identity, provider }) => {
  const log = subscriberLogger()
  // The CLI reaches this process for every signature; no key in its env.
  const cliEnv = () => {
    const env = { ...process.env, ...readEnvFile(), BUZZ_CREDENTIAL_PROVIDER: JSON.stringify(provider) }
    delete env.BUZZ_PRIVATE_KEY
    return env
  }
  const runCli = (args) => {
    const buzz = resolveBuzzCli(loadInstall().buzz)
    return buzz ? runBuzzJson(buzz, cliEnv(), args) : Promise.resolve({ ok: false, message: '找不到 buzz CLI' })
  }

  let subscriber = null
  const intake =
    mode === 'subscribe'
      ? createIntakeRunner({ env: () => ({ ...process.env, PATH: INTAKE_PATH, BUZZWAKE_HOME: paths.home }), log })
      : null
  const receipts =
    mode === 'subscribe'
      ? createReceipts({
          sign: (template) => signEvent({ ...template, created_at: Math.floor(Date.now() / 1000) }, identity().privateKey),
          send: (event) => (subscriber ? subscriber.sendEvent(event) : Promise.resolve({ ok: false, offline: true })),
          runCli,
          channelType: (id) => subscriber?.channels().get(id)?.type || null,
          log,
        })
      : null

  // Shadow: what the author gate would say, for the comparison with buzz-acp.
  const shadowVerdict = (item) => {
    const install = loadInstall()
    const me = String(install.pubkey_hint || '').toLowerCase()
    const tags = item.raw.tags.filter(Array.isArray)
    return authorVerdict(
      { author_pubkey: item.raw.pubkey, kind: item.raw.kind, content: item.raw.content, mention_pubkeys: mentionPubkeys(tags) },
      {
        me,
        owner: ownerFromAuthTag(readEnvFile().BUZZ_AUTH_TAG, me),
        mode: respondMode(install),
        peers: peerKeys(install),
        isDm: item.channel.type === 'dm' || !item.channel.type,
        effectiveAuthor: item.effectiveAuthor,
        isSibling: item.isSibling,
      },
    )
  }

  subscriber = startSubscriber({
    mode,
    identity,
    assertions,
    listChannels: channelLister({ run: runCli }),
    fetchInfo,
    probeInfo,
    intake,
    receipts,
    shadowLog: (record) => appendJsonl(paths.subscribeShadowLog, record),
    shadowVerdict,
    log,
  })
  receipts?.start()

  return {
    subscriber,
    receipts,
    intake,
    stop: () => {
      receipts?.stop()
      subscriber.stop()
      intake?.stop()
    },
  }
}
