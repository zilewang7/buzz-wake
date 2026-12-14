// One-off Buzz Desktop plugin: lists an agent buzz-wake runs in a terminal on
// your Agents page without importing it.
//
// Buzz 1.0 shows one of your kind 30177 agent records only when it carries a
// `runtime` tag (src/features/agents/service.ts listingsOf). Records written by
// Buzz 0.5 have none, so the agent counts as an earlier system's: hidden, and
// offered for import. Listing republishes the record with a runtime no plugin
// registers, so Desktop shows the agent as running elsewhere and never runs or
// deletes it. Restore republishes it without the tag.
//
// A new agent has no record at all. Then the page offers to create one, written
// the way Desktop writes its own, but only once the agent's profile carries
// your owner attestation: a TARGET.agent typed wrong has none.
//
// It acts on TARGET alone, signed as TARGET.owner in TARGET.host; anywhere else
// the page only reads. To list another agent of yours, edit TARGET.

export const TARGET = {
  agent: '<agent 的 hex 公钥>',
  owner: '<你自己的 hex 公钥>',
  host: '<社区主机名，relay 地址里的主机部分>',
  // Only for creating a record: the name on your Agents page. Empty takes the
  // agent's profile name.
  name: '',
}
export const RUNTIME = 'buzzwake.bridge/terminal'
export const CONFIRM_DELAY_MS = 2000
const WAIT_MS = 30_000
// Desktop drops these when it rewrites a record (relay-removal.ts
// publishAgentRecord); the outbox adds a fresh client-id to every send.
const REPLACED_TAGS = new Set(['d', 'runtime', 'client-id'])

const tagValue = (event, name) => event.tags.find((tag) => tag[0] === name)?.[1] ?? ''

export const runtimeOf = (event) => tagValue(event, 'runtime')

// The newest event `keep` admits, NIP-01 style: later created_at, then lower id.
const newestOf = (events, keep) => {
  let head
  for (const event of events) {
    if (!keep(event)) continue
    if (!head || event.created_at > head.created_at || (event.created_at === head.created_at && event.id < head.id))
      head = event
  }
  return head
}

// The target's newest record by its owner.
export const headOf = (events, target = TARGET) =>
  newestOf(events, (event) => event.kind === 30177 && event.pubkey === target.owner && tagValue(event, 'd') === target.agent)

// The agent's newest profile (kind 0).
export const profileOf = (events, target = TARGET) =>
  newestOf(events, (event) => event.kind === 0 && event.pubkey === target.agent)

const bodyOf = (event) => {
  try {
    const body = JSON.parse(event.content)
    return body && typeof body === 'object' && !Array.isArray(body) ? body : null
  } catch {
    return null
  }
}

// Content stays byte for byte, unless Desktop's parser on another device would
// reject it: it requires parallelism and respond_to, and Desktop itself fills
// them with these defaults.
export const listingOf = (prior) => {
  const body = bodyOf(prior)
  if (!body) return null
  const content =
    'parallelism' in body && 'respond_to' in body
      ? prior.content
      : JSON.stringify({ parallelism: 1, respond_to: 'owner-only', ...body })
  return {
    kind: 30177,
    content,
    tags: [
      ['d', tagValue(prior, 'd')],
      ['runtime', RUNTIME],
      ...prior.tags.filter(([name]) => !REPLACED_TAGS.has(name)).map((tag) => [...tag]),
    ],
  }
}

// Whether the profile marks its author as an agent of `owner`, read as Desktop
// reads it (src/features/relay/profiles.ts). Desktop checks the signature before
// it shows "owned by"; here the tag only guards against a wrong TARGET.agent.
export const attestedBy = (profile, owner) =>
  Boolean(
    profile?.tags.some((tag) => tag.length === 4 && tag[0] === 'auth' && tag[1] === owner && /^[0-9a-f]{128}$/.test(tag[3])),
  )

// Desktop's display name for a profile: display_name, else name.
const profileNameOf = (profile) => {
  const body = profile ? bodyOf(profile) : null
  for (const field of ['display_name', 'name']) {
    const value = body?.[field]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

// A new agent's record as Desktop writes one with no prior (relay-removal.ts
// publishAgentRecord).
export const creationOf = (name, target = TARGET) => ({
  kind: 30177,
  content: JSON.stringify({ parallelism: 1, respond_to: 'owner-only', name }),
  tags: [
    ['d', target.agent],
    ['runtime', RUNTIME],
  ],
})

export const restoreOf = (prior) => ({
  kind: 30177,
  content: prior.content,
  tags: prior.tags.filter(([name]) => name !== 'runtime' && name !== 'client-id').map((tag) => [...tag]),
})

// null when this session may write for the target; otherwise why not.
export const refusalOf = (snapshot, target = TARGET) => {
  if (snapshot?.status !== 'ready' || !snapshot.session) return '社区还没连上'
  if (snapshot.viewer !== target.owner) return `当前身份 ${String(snapshot.viewer || '').slice(0, 8)}… 不是这条记录的 owner`
  let host = ''
  try {
    host = new URL(snapshot.origin || '').host
  } catch {}
  if (host !== target.host) return `当前社区是 ${host || '（未知）'}，不是 ${target.host}`
  return null
}

// What the page offers for the target's current record. `profile`, the agent's
// newest kind 0, matters only when there is no record.
export const planOf = (head, profile, target = TARGET) => {
  if (!head) {
    if (!profile) return { action: 'none', reason: '也查不到这个 agent 的资料：新 agent 要先发布资料，不然就是 TARGET.agent 填错了' }
    if (!attestedBy(profile, target.owner))
      return { action: 'none', reason: '这个 agent 的资料里没有你的授权标签，不新建：TARGET.agent 填错了，或者资料不是它带着你的授权发布的' }
    const name = target.name?.trim() || profileNameOf(profile)
    if (!name) return { action: 'none', reason: '它的资料里没有名字，先在 TARGET 里填 name' }
    return { action: 'create', event: creationOf(name, target) }
  }
  const runtime = runtimeOf(head)
  if (!runtime) {
    const event = listingOf(head)
    return event ? { action: 'list', event } : { action: 'none', reason: '记录内容读不懂，不动' }
  }
  if (runtime === RUNTIME) return { action: 'restore', event: restoreOf(head) }
  return { action: 'none', reason: `runtime 是 ${runtime}，由 Desktop 管理，不动` }
}

// Settles once the relay accepted the event; rejects on its refusal, an
// unconfirmed send or `signal` (Desktop's own wait: relay-removal.ts delivered).
export const waitDelivery = (outbox, id, signal) =>
  new Promise((resolve, reject) => {
    let stop = () => {}
    let done = false
    const finish = (error) => {
      if (done) return
      done = true
      stop()
      signal?.removeEventListener('abort', aborted)
      if (error) reject(error)
      else resolve()
    }
    const aborted = () => finish(new Error('等待超时或页面已变化'))
    const inspect = () => {
      const item = outbox.snapshot().find((entry) => entry.event.id === id)
      if (!item || item.delivery === 'accepted' || item.delivery === 'seen') finish()
      else if (item.delivery !== 'sending') finish(new Error(item.error || `relay 没有确认（${item.delivery}）`))
    }
    stop = outbox.subscribe(inspect)
    signal?.addEventListener('abort', aborted, { once: true })
    if (signal?.aborted) aborted()
    else inspect()
  })

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export const readHead = async (session, signal, target = TARGET) =>
  headOf(
    await session.readRemote([{ kinds: [30177], authors: [target.owner], '#d': [target.agent], limit: 10 }], { signal }),
    target,
  )

export const readProfile = async (session, signal, target = TARGET) =>
  profileOf(await session.readRemote([{ kinds: [0], authors: [target.agent], limit: 1 }], { signal }), target)

// Publishes `event` to replace `head` (none when creating), then reads the relay back: success means
// the relay's current record is the one just sent. A failed or unconfirmed send
// is dismissed from the local outbox, which every read (Desktop's own included)
// would otherwise merge in as if it were the record.
export const writeAndVerify = async (session, event, head, { signal, now = Date.now, wait = sleep, target = TARGET } = {}) => {
  const outbox = session.outbox
  if (!outbox?.supports?.(30177)) return { landed: false, error: '这个社区不支持写 agent 记录' }
  // 30177 gets no created_at bump: a same-second replacement could be dropped.
  const behind = head ? (head.created_at + 1) * 1000 - now() : 0
  if (behind > 5_000) return { landed: false, error: '现有记录的时间比本机钟晚，先检查系统时间' }
  if (behind > 0) await wait(behind)
  await outbox.ready()
  const id = outbox.send(event)
  let error = null
  try {
    await waitDelivery(outbox, id, signal)
  } catch (reason) {
    error = reason?.message || String(reason)
  }
  let landed = false
  try {
    landed = (await readHead(session, undefined, target))?.id === id
  } catch (reason) {
    error = error || `核对失败：${reason?.message || reason}`
  }
  let cleanup = null
  try {
    await outbox.dismiss?.(id)
  } catch (reason) {
    cleanup = `本地队列清理失败：${reason?.message || reason}`
  }
  return { landed, id, error: landed ? null : error || 'relay 上的记录没有变', cleanup }
}

export const inject = ['react', 'pages', 'relay']

const PREVIEW = { list: '预览登记', restore: '预览撤回', create: '预览新建' }
const DONE = { list: '已登记', restore: '已撤回', create: '已新建登记' }

export function apply(ctx) {
  const React = ctx.react
  const h = React.createElement

  const ListingPage = () => {
    const snapshot = React.useSyncExternalStore(
      (listener) => ctx.relay.subscribe(listener),
      () => ctx.relay.snapshot(),
    )
    const refusal = refusalOf(snapshot)
    const [head, setHead] = React.useState(undefined)
    const [profile, setProfile] = React.useState(undefined)
    const [message, setMessage] = React.useState('')
    const [preview, setPreview] = React.useState(null)
    const [ready, setReady] = React.useState(false)
    const [busy, setBusy] = React.useState(false)
    const controller = React.useRef(null)

    // A new session or leaving the page cancels whatever is under way.
    React.useEffect(() => {
      controller.current = new AbortController()
      return () => controller.current.abort()
    }, [snapshot.session])

    const load = React.useCallback(async () => {
      setPreview(null)
      if (refusal) return
      try {
        const signal = controller.current?.signal
        const current = (await readHead(snapshot.session, signal)) ?? null
        // Only a missing record needs the profile: it decides whether to offer creating one.
        setProfile(current ? undefined : await readProfile(snapshot.session, signal))
        setHead(current)
      } catch (error) {
        setMessage(`读取失败：${error?.message || error}`)
      }
    }, [refusal, snapshot.session])

    React.useEffect(() => {
      void load()
    }, [load])

    React.useEffect(() => {
      if (!preview) return undefined
      setReady(false)
      const timer = setTimeout(() => setReady(true), CONFIRM_DELAY_MS)
      return () => clearTimeout(timer)
    }, [preview])

    const confirm = async () => {
      const session = ctx.relay.snapshot().session
      if (refusalOf(ctx.relay.snapshot()) || session !== snapshot.session) return setMessage('连接变了，重新读取后再试。')
      setBusy(true)
      setMessage('正在写入并核对…')
      const signal = AbortSignal.any([controller.current.signal, AbortSignal.timeout(WAIT_MS)])
      try {
        const result = await writeAndVerify(session, preview.event, head, { signal })
        const done = DONE[preview.action]
        setMessage(
          result.landed
            ? `${done}，relay 上已是新记录。按 ⌘R 刷新后到 Agents 页查看。${result.cleanup ? `（${result.cleanup}）` : ''}`
            : `没有写成：${result.error}。relay 上仍是原来的记录。${result.cleanup ? `（${result.cleanup}）` : ''}`,
        )
      } finally {
        setBusy(false)
        await load()
      }
    }

    const plan = head === undefined ? null : planOf(head, profile)
    const show = (event) => h('pre', { style: { whiteSpace: 'pre-wrap', wordBreak: 'break-all' } }, JSON.stringify(event, null, 2))

    return h(
      'section',
      { className: 'ui-card', style: { padding: 'var(--space-panel-inset)' } },
      h('h1', null, 'buzz-wake 登记'),
      h('p', null, `目标 agent ${TARGET.agent}，owner ${TARGET.owner}，社区 ${TARGET.host}。`),
      h(
        'p',
        null,
        '「登记」给它的 kind 30177 记录加上 runtime 标签，它就出现在 Agents 页、显示为在别处运行；「撤回」去掉这个标签。新建的 agent 还没有这条记录，「新建」按 Desktop 的写法发布一条带 runtime 的。只动这一条记录，不动私钥和资料。',
      ),
      refusal && h('p', null, `只读：${refusal}。`),
      message && h('p', null, message),
      head === null && h('p', null, 'relay 上没有这条记录。'),
      head && h('div', null, h('h2', null, `当前记录（${new Date(head.created_at * 1000).toLocaleString()}）`), show({ tags: head.tags, content: head.content })),
      h('p', null, h('button', { type: 'button', disabled: busy || !!refusal, onClick: () => void load() }, '重新读取')),
      plan && plan.action === 'none' && h('p', null, plan.reason),
      plan &&
        plan.action !== 'none' &&
        !preview &&
        !refusal &&
        h('button', { type: 'button', disabled: busy, onClick: () => setPreview(plan) }, PREVIEW[plan.action]),
      preview &&
        h(
          'div',
          null,
          h('h2', null, '将要以你的身份发布'),
          show(preview.event),
          h('button', { type: 'button', disabled: busy || !ready, onClick: () => void confirm() }, ready ? '确认写入' : '确认写入（2 秒后可点）'),
          ' ',
          h('button', { type: 'button', disabled: busy, onClick: () => setPreview(null) }, '取消'),
        ),
    )
  }

  ctx.pages.register({ id: 'main', title: 'buzz-wake 登记', primary: true, component: ListingPage })
}
