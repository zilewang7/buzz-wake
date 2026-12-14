// One WebSocket connection to the relay:
// connect → AUTH → ready → closed. It signs the NIP-42 answer, keeps a
// heartbeat, paces REQs, matches OKs to what it sent, and reports how the
// connection ended. It knows nothing about channels: lib/subscriber.mjs does.

import { signEvent } from './nostr-key.mjs'

export const USER_AGENT = 'buzz-wake/2'

const DEFAULTS = {
  // The relay closes a connection that has not authenticated 5 s after its
  // challenge; waiting longer only delays the next attempt.
  authTimeoutMs: 5000,
  // The challenge is the first frame after the upgrade.
  challengeTimeoutMs: 10_000,
  heartbeatMs: 30_000,
  heartbeatTimeoutMs: 10_000,
  okTimeoutMs: 5000,
  // REQs at most 5 a second, well inside the relay's 50 per 5 s per key.
  reqSpacingMs: 200,
}

// opts:
//   url, headers           where, and the upgrade's extra headers
//   privateKey, authTag    signs the AUTH answer; authTag is the parsed NIP-OA tag
//   relayTag               the relay tag the answer names
//   onEvent(subId, event)  every EVENT frame
//   onClosed(subId, msg)   a subscription the relay closed
//   onNotice(text)
//   onEnd(info)            once: { code, reason, opened, authed, authRejected,
//                          denialNotice, heartbeat, durationMs }
export const openLink = (opts) => {
  const config = { ...DEFAULTS, ...opts }
  const { log = () => {} } = config
  const ws = new WebSocket(config.url, { headers: { 'User-Agent': USER_AGENT, ...(config.headers || {}) } })
  const startedAt = Date.now()
  let openedAt = null
  let state = 'connecting'
  let authEventId = null
  let authRejected = null
  let denialNotice = false
  let ended = false
  let heartbeatDead = false
  let readyResolved = false
  const timers = new Set()
  const okWaiters = new Map()
  const requestWaiters = new Map()
  let hbSeq = 0
  let hbPending = null
  const reqQueue = []
  let reqTimer = null
  let lastReqAt = 0

  let resolveReady
  let rejectReady
  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve
    rejectReady = reject
  })
  ready.catch(() => {})

  const later = (ms, run) => {
    const timer = setTimeout(() => {
      timers.delete(timer)
      run()
    }, ms)
    timers.add(timer)
    return timer
  }
  const cancel = (timer) => {
    if (!timer) return
    clearTimeout(timer)
    timers.delete(timer)
  }

  const sendRaw = (frame) => {
    if (ended || ws.readyState !== WebSocket.OPEN) return false
    try {
      ws.send(JSON.stringify(frame))
      return true
    } catch (error) {
      log(`send failed: ${error?.message || error}`)
      return false
    }
  }

  // A request's timeout runs from when its REQ goes out, not from when it was
  // queued: after a reconnect 1 + 3N REQs wait their turn at 200 ms each.
  const sendRequest = (entry) => {
    const waiter = requestWaiters.get(entry.subId)
    if (waiter !== entry.waiter) return false
    lastReqAt = Date.now()
    sendRaw(entry.frame)
    waiter.sent = true
    waiter.timer = later(waiter.timeoutMs, () => {
      if (requestWaiters.get(entry.subId) !== waiter) return
      requestWaiters.delete(entry.subId)
      sendRaw(['CLOSE', entry.subId])
      waiter.resolve({ status: 'timeout' })
    })
    return true
  }

  const pumpRequests = () => {
    reqTimer = null
    if (ended || reqQueue.length === 0) return
    const wait = lastReqAt + config.reqSpacingMs - Date.now()
    if (wait > 0) {
      reqTimer = later(wait, pumpRequests)
      return
    }
    // Entries whose request was closed or replaced while queued are dropped.
    while (reqQueue.length > 0 && !sendRequest(reqQueue.shift())) {
      // skip
    }
    if (reqQueue.length > 0) reqTimer = later(config.reqSpacingMs, pumpRequests)
  }

  // Takes a request's REQ out of the queue if it has not gone out yet.
  const unqueue = (subId) => {
    const at = reqQueue.findIndex((entry) => entry.subId === subId)
    if (at !== -1) reqQueue.splice(at, 1)
  }

  // Ends the link once, whatever ended it. A half-open socket may never deliver
  // its close event, so a dead heartbeat ends the link without waiting for one.
  const end = (info) => {
    if (ended) return
    ended = true
    state = 'closed'
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
    for (const [, waiter] of okWaiters) waiter.resolve({ ok: false, message: 'connection closed' })
    okWaiters.clear()
    for (const [, waiter] of requestWaiters) waiter.resolve({ status: 'gone' })
    requestWaiters.clear()
    rejectReady(new Error(authRejected || info.reason || `closed ${info.code}`))
    // A throw here would escape from a socket event listener.
    try {
      config.onEnd?.({
      code: info.code,
      reason: info.reason || '',
      opened: openedAt !== null,
      authed: readyResolved,
      authRejected,
      denialNotice,
      heartbeat: heartbeatDead,
      durationMs: openedAt === null ? 0 : Date.now() - openedAt,
      })
    } catch (error) {
      log(`onEnd failed: ${error?.stack || error}`)
    }
  }

  const shutdown = (code = 1000, reason = 'bye') => {
    if (ended) return
    try {
      ws.close(code, reason)
    } catch {
      // already closing
    }
    end({ code, reason, local: true })
  }

  const heartbeat = () => {
    if (ended || state !== 'ready') return
    hbSeq += 1
    const id = `hb-${hbSeq}`
    const sentAt = Date.now()
    hbPending = { id, sentAt }
    sendRaw(['CLOSE', id])
    later(config.heartbeatTimeoutMs, () => {
      // Read whatever already arrived before calling it dead: a blocked event
      // loop delays the echo's processing, not its arrival.
      setImmediate(() => {
        if (ended || hbPending?.id !== id) return
        heartbeatDead = true
        log(`heartbeat ${id} unanswered after ${config.heartbeatTimeoutMs} ms`)
        shutdown(4000, 'heartbeat timeout')
      })
    })
    later(config.heartbeatMs, heartbeat)
  }

  const onAuthChallenge = (challenge) => {
    if (authEventId !== null) return
    const tags = [['relay', config.relayTag], ['challenge', String(challenge)]]
    if (Array.isArray(config.authTag)) tags.push(config.authTag)
    const event = signEvent({ kind: 22242, content: '', tags, created_at: Math.floor(Date.now() / 1000) }, config.privateKey)
    authEventId = event.id
    state = 'authing'
    sendRaw(['AUTH', event])
    later(config.authTimeoutMs, () => {
      if (state === 'authing') {
        authRejected = authRejected || 'auth timeout'
        shutdown(4001, 'auth timeout')
      }
    })
  }

  const onFrame = (frame) => {
    const [type] = frame
    if (type === 'AUTH') return onAuthChallenge(frame[1])
    if (type === 'OK') {
      const [, id, accepted, message = ''] = frame
      if (id === authEventId && state === 'authing') {
        if (accepted === true) {
          state = 'ready'
          readyResolved = true
          resolveReady()
          later(config.heartbeatMs, heartbeat)
        } else {
          authRejected = String(message || 'auth rejected')
          shutdown(4002, 'auth rejected')
        }
        return
      }
      const waiter = okWaiters.get(id)
      if (waiter) {
        okWaiters.delete(id)
        cancel(waiter.timer)
        waiter.resolve({ ok: accepted === true, message: String(message || '') })
      }
      return
    }
    if (type === 'EVENT') return config.onEvent?.(frame[1], frame[2])
    if (type === 'EOSE') {
      const waiter = requestWaiters.get(frame[1])
      if (waiter) {
        requestWaiters.delete(frame[1])
        cancel(waiter.timer)
        waiter.resolve({ status: 'eose' })
      }
      return
    }
    if (type === 'CLOSED') {
      const [, subId, message = ''] = frame
      if (hbPending && subId === hbPending.id) {
        const { sentAt } = hbPending
        hbPending = null
        config.onHeartbeat?.(sentAt)
        return
      }
      const waiter = requestWaiters.get(subId)
      if (waiter) {
        requestWaiters.delete(subId)
        cancel(waiter.timer)
        waiter.resolve({ status: 'closed', message: String(message) })
      }
      config.onClosed?.(subId, String(message))
      return
    }
    if (type === 'NOTICE') {
      const text = String(frame[1] || '')
      if (text.includes('restricted: authorization denied')) denialNotice = true
      config.onNotice?.(text)
    }
  }

  ws.addEventListener('open', () => {
    openedAt = Date.now()
    state = 'awaiting-challenge'
    later(config.challengeTimeoutMs, () => {
      if (state === 'awaiting-challenge') shutdown(4003, 'no challenge')
    })
  })
  ws.addEventListener('message', (message) => {
    if (ended) return
    let frame
    try {
      frame = JSON.parse(typeof message.data === 'string' ? message.data : Buffer.from(message.data).toString('utf8'))
    } catch {
      return
    }
    if (!Array.isArray(frame)) return
    try {
      onFrame(frame)
    } catch (error) {
      log(`frame handler failed: ${error?.stack || error}`)
    }
  })
  ws.addEventListener('error', () => {
    // The close event follows with the code; nothing to add here.
  })
  ws.addEventListener('close', (event) => end({ code: event.code, reason: event.reason }))

  return {
    ready,
    startedAt,
    get state() {
      return state
    },
    get ended() {
      return ended
    },
    // Sends a REQ (paced) and resolves when it settles: { status: 'eose' |
    // 'closed' | 'timeout' | 'gone' | 'replaced', message }. Events flow
    // through onEvent. priority: ahead of the queue (a profile lookup that
    // holds up message handling must not wait behind a reconnect's REQs).
    request: (subId, filters, { timeoutMs = 30_000, priority = false } = {}) =>
      new Promise((resolve) => {
        if (ended) return resolve({ status: 'gone' })
        const known = requestWaiters.get(subId)
        if (known) {
          cancel(known.timer)
          if (!known.sent) unqueue(subId)
          known.resolve({ status: 'replaced' })
        }
        const waiter = { resolve, timer: null, timeoutMs, sent: false }
        requestWaiters.set(subId, waiter)
        const entry = { subId, waiter, frame: ['REQ', subId, ...filters] }
        if (priority) reqQueue.unshift(entry)
        else reqQueue.push(entry)
        if (!reqTimer) pumpRequests()
      }),
    // Ends a subscription: CLOSE if its REQ went out, else it never will.
    close: (subId) => {
      const waiter = requestWaiters.get(subId)
      if (waiter) {
        requestWaiters.delete(subId)
        cancel(waiter.timer)
        waiter.resolve({ status: 'gone' })
        if (!waiter.sent) {
          unqueue(subId)
          return
        }
      }
      sendRaw(['CLOSE', subId])
    },
    // Publishes a signed event; { ok, message } once the relay answers, or
    // { ok: false } after okTimeoutMs. A closed socket swallows sends without
    // an error, so the OK is the only proof one went out.
    publish: (event) =>
      new Promise((resolve) => {
        if (ended || state !== 'ready') return resolve({ ok: false, message: 'not ready' })
        const timer = later(config.okTimeoutMs, () => {
          okWaiters.delete(event.id)
          resolve({ ok: false, message: 'no OK' })
        })
        okWaiters.set(event.id, { resolve, timer })
        if (!sendRaw(['EVENT', event])) {
          cancel(timer)
          okWaiters.delete(event.id)
          resolve({ ok: false, message: 'send failed' })
        }
      }),
    shutdown,
  }
}
