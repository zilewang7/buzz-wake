// A local stand-in for the Buzz relay, for the subscription's tests. Speaks
// WebSocket (RFC 6455, no extensions) and the parts of the relay's protocol the
// subscription depends on, as read from the relay's source:
//   - the challenge is the first frame; REQ before AUTH gets auth-required
//   - live routing follows each filter's own #h; a filter without #h only sees
//     events that have no channel (a reaction takes its target's channel)
//   - since applies to live events too; limit 0 reads no history
//   - CLOSE of any id echoes CLOSED [id, ""] (the heartbeat)
//   - NIP-FI enforcement: the upgrade needs one Bearer header; the connection
//     ends at its deadline with NOTICE + 1008 "authorization denied"
// Plus switches to misbehave: reject upgrades, drop history, stop echoing.

import { createServer } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { signatureValid } from '../../lib/subscribe-enrich.mjs'

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

const encodeFrame = (opcode, payload) => {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  const head =
    body.length < 126
      ? Buffer.from([0x80 | opcode, body.length])
      : body.length < 65536
        ? Buffer.from([0x80 | opcode, 126, body.length >> 8, body.length & 0xff])
        : Buffer.concat([Buffer.from([0x80 | opcode, 127]), (() => {
            const size = Buffer.alloc(8)
            size.writeBigUInt64BE(BigInt(body.length))
            return size
          })()])
  return Buffer.concat([head, body])
}

// Frames out of a growing buffer: { frames, rest }.
const decodeFrames = (buffer) => {
  const frames = []
  let offset = 0
  for (;;) {
    if (buffer.length - offset < 2) break
    const first = buffer[offset]
    const second = buffer[offset + 1]
    let length = second & 0x7f
    let cursor = offset + 2
    if (length === 126) {
      if (buffer.length - cursor < 2) break
      length = buffer.readUInt16BE(cursor)
      cursor += 2
    } else if (length === 127) {
      if (buffer.length - cursor < 8) break
      length = Number(buffer.readBigUInt64BE(cursor))
      cursor += 8
    }
    const masked = (second & 0x80) !== 0
    if (masked && buffer.length - cursor < 4) break
    const mask = masked ? buffer.subarray(cursor, cursor + 4) : null
    if (masked) cursor += 4
    if (buffer.length - cursor < length) break
    const payload = Buffer.from(buffer.subarray(cursor, cursor + length))
    if (mask) for (let index = 0; index < payload.length; index += 1) payload[index] ^= mask[index % 4]
    frames.push({ fin: (first & 0x80) !== 0, opcode: first & 0x0f, payload })
    offset = cursor + length
  }
  return { frames, rest: buffer.subarray(offset) }
}

const tagValues = (event, name) => event.tags.filter((tag) => tag[0] === name).map((tag) => tag[1])
const normalize = (value) => {
  try {
    const url = new URL(String(value).replace(/^http(s?):/i, 'ws$1:'))
    return `${url.protocol}//${url.host.toLowerCase().replace(/:443$/, '')}`
  } catch {
    return null
  }
}

// options:
//   self            the relay's own pubkey (NIP-11)
//   requiresNipFi   NIP-11's requires_nip_fi and enforcement on upgrades
//   checkAssertion(jwt) → { ok, deadlineMs } when enforcing
//   members         Set of channel ids our client may read (null: all)
//   info            override the NIP-11 response: { status, body }
export const fakeRelay = async (options = {}) => {
  const state = {
    self: options.self || 'f0'.repeat(32),
    requiresNipFi: options.requiresNipFi === true,
    checkAssertion: options.checkAssertion || (() => ({ ok: true, deadlineMs: null })),
    members: options.members || null,
    info: options.info || null,
    rejectUpgrade: null, // an HTTP status to refuse upgrades with
    dropHistory: false, // read history but send neither its events nor EOSE
    echoHeartbeat: true,
    answerEvents: true, // answer client EVENTs with OK
    acceptEvents: true,
    answerAuth: true,
    authTimeoutMs: options.authTimeoutMs ?? null,
    events: [],
    connections: [],
    upgrades: [],
  }
  const relayUrl = () => `ws://127.0.0.1:${server.address().port}`

  const channelOf = (event) => {
    // Membership notices are stored community-global, h tag or not.
    if (event.kind === 44100 || event.kind === 44101) return null
    if (event.kind === 7 || event.kind === 5) {
      const target = tagValues(event, 'e').at(-1)
      const found = state.events.find((stored) => stored.id === target)
      return found ? channelOf(found) : null
    }
    return tagValues(event, 'h')[0] || null
  }

  const matches = (filter, event, { live }) => {
    if (filter.ids && !filter.ids.includes(event.id)) return false
    if (filter.authors && !filter.authors.includes(event.pubkey)) return false
    if (filter.kinds && !filter.kinds.includes(event.kind)) return false
    if (filter.since !== undefined && event.created_at < filter.since) return false
    if (!live && filter.until !== undefined && event.created_at > filter.until) return false
    for (const [key, values] of Object.entries(filter)) {
      if (!key.startsWith('#') || key === '#h') continue
      const have = tagValues(event, key.slice(1))
      if (!values.some((value) => have.includes(value))) return false
    }
    const channel = channelOf(event)
    if (filter['#h']) {
      if (!channel || !filter['#h'].includes(channel)) return false
      if (state.members && !state.members.has(channel)) return false
    } else if (live && channel) {
      // filter_live_scope: no #h → community-global events only.
      return false
    } else if (!live && channel && state.members && !state.members.has(channel)) {
      return false
    }
    return true
  }

  const send = (conn, frame) => {
    if (conn.closed) return
    conn.socket.write(encodeFrame(0x1, JSON.stringify(frame)))
  }
  const closeConn = (conn, code, reason = '') => {
    if (conn.closed) return
    const payload = code === null ? Buffer.alloc(0) : Buffer.concat([Buffer.from([code >> 8, code & 0xff]), Buffer.from(reason)])
    conn.socket.write(encodeFrame(0x8, payload))
    conn.closed = true
    for (const timer of conn.timers) clearTimeout(timer)
    setTimeout(() => conn.socket.destroy(), 20)
  }

  const fanOut = (event) => {
    for (const conn of state.connections) {
      if (conn.closed || !conn.authed) continue
      for (const [subId, filters] of conn.subs) {
        if (filters.some((filter) => matches(filter, event, { live: true }))) send(conn, ['EVENT', subId, event])
      }
    }
  }

  // Stores an event as if another client had published it, and pushes it live.
  const publish = (event) => {
    if (event.kind < 20000 || event.kind >= 30000) state.events.push(event)
    fanOut(event)
  }

  const onReq = (conn, [, subId, ...filters]) => {
    conn.reqs.push({ subId, filters, at: Date.now() })
    if (!conn.authed) {
      send(conn, ['NOTICE', 'auth-required: authenticate first'])
      send(conn, ['CLOSED', subId, 'auth-required: not authenticated'])
      return
    }
    const forbidden = filters.find((filter) => filter['#h'] && state.members && filter['#h'].some((channel) => !state.members.has(channel)))
    if (forbidden) {
      send(conn, ['CLOSED', subId, 'restricted: not a channel member'])
      return
    }
    conn.subs.set(subId, filters)
    if (state.dropHistory && filters.some((filter) => filter.limit !== 0)) return
    const seen = new Set()
    for (const filter of filters) {
      if (filter.limit === 0) continue
      const found = state.events
        .filter((event) => matches(filter, event, { live: false }))
        .sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1))
        .slice(0, Math.min(filter.limit ?? 1000, 1000))
      for (const event of found) {
        if (seen.has(event.id)) continue
        seen.add(event.id)
        send(conn, ['EVENT', subId, event])
      }
    }
    send(conn, ['EOSE', subId])
  }

  const onAuth = (conn, event) => {
    const relayTag = tagValues(event, 'relay')[0]
    const valid =
      event?.kind === 22242 &&
      signatureValid(event) &&
      tagValues(event, 'challenge')[0] === conn.challenge &&
      normalize(relayTag) === normalize(relayUrl()) &&
      Math.abs(event.created_at - Math.floor(Date.now() / 1000)) <= 60
    conn.auth = event
    if (!state.answerAuth) return
    if (!valid) return send(conn, ['OK', event?.id || '', false, 'auth-required: verification failed'])
    if (options.authRefusal) return send(conn, ['OK', event.id, false, options.authRefusal])
    conn.authed = event.pubkey
    send(conn, ['OK', event.id, true, ''])
  }

  const onEvent = (conn, event) => {
    conn.published.push(event)
    if (!signatureValid(event)) return send(conn, ['OK', event?.id || '', false, 'invalid: bad signature'])
    if (!state.answerEvents) return
    if (!state.acceptEvents) return send(conn, ['OK', event.id, false, 'blocked: not now'])
    publish(event)
    send(conn, ['OK', event.id, true, ''])
  }

  const onText = (conn, text) => {
    let frame
    try {
      frame = JSON.parse(text)
    } catch {
      return
    }
    if (!Array.isArray(frame)) return
    conn.frames.push(frame)
    if (frame[0] === 'AUTH') return onAuth(conn, frame[1])
    if (frame[0] === 'REQ') return onReq(conn, frame)
    if (frame[0] === 'CLOSE') {
      conn.subs.delete(frame[1])
      if (state.echoHeartbeat || !String(frame[1]).startsWith('hb-')) send(conn, ['CLOSED', frame[1], ''])
      return
    }
    if (frame[0] === 'EVENT') return onEvent(conn, frame[1])
  }

  const server = createServer((req, res) => {
    if (state.info) {
      res.writeHead(state.info.status, { 'content-type': 'text/plain' })
      res.end(state.info.body)
      return
    }
    res.writeHead(200, { 'content-type': 'application/nostr+json' })
    res.end(JSON.stringify({ name: 'fake', self: state.self, requires_nip_fi: state.requiresNipFi }))
  })

  server.on('upgrade', (req, socket) => {
    // A client that gives up mid-refusal resets the socket; unheard, that
    // 'error' would take the test process down.
    socket.on('error', () => {})
    const record = { headers: req.headers, at: Date.now(), refused: null }
    state.upgrades.push(record)
    const refuse = (status, text) => {
      record.refused = status
      socket.end(`HTTP/1.1 ${status} ${text}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`)
    }
    if (state.rejectUpgrade) return refuse(state.rejectUpgrade, 'Refused')
    let deadlineMs = null
    if (state.requiresNipFi) {
      const header = req.headersDistinct?.['nostr-federated-identity'] || []
      const jwt = header.length === 1 ? header[0].replace(/^Bearer /, '') : null
      const verdict = jwt ? state.checkAssertion(jwt) : { ok: false }
      if (!verdict.ok) return refuse(401, 'Unauthorized')
      deadlineMs = verdict.deadlineMs
    }
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}${GUID}`).digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    const conn = {
      socket,
      headers: req.headers,
      challenge: randomBytes(16).toString('hex'),
      authed: null,
      auth: null,
      subs: new Map(),
      reqs: [],
      frames: [],
      published: [],
      closed: false,
      timers: new Set(),
      openedAt: Date.now(),
    }
    state.connections.push(conn)
    let buffer = Buffer.alloc(0)
    let fragments = []
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      const { frames, rest } = decodeFrames(buffer)
      buffer = Buffer.from(rest)
      for (const frame of frames) {
        if (frame.opcode === 0x8) {
          if (!conn.closed) {
            socket.write(encodeFrame(0x8, frame.payload.subarray(0, 2)))
            conn.closed = true
            for (const timer of conn.timers) clearTimeout(timer)
          }
          socket.end()
          return
        }
        if (frame.opcode === 0x9) {
          socket.write(encodeFrame(0xa, frame.payload))
          continue
        }
        if (frame.opcode === 0x1 || frame.opcode === 0x0) {
          fragments.push(frame.payload)
          if (frame.fin) {
            const text = Buffer.concat(fragments).toString('utf8')
            fragments = []
            onText(conn, text)
          }
        }
      }
    })
    socket.on('error', () => {})
    socket.on('close', () => {
      conn.closed = true
      for (const timer of conn.timers) clearTimeout(timer)
    })
    send(conn, ['AUTH', conn.challenge])
    if (state.authTimeoutMs !== null) {
      const timer = setTimeout(() => {
        if (!conn.authed) closeConn(conn, null)
      }, state.authTimeoutMs)
      conn.timers.add(timer)
    }
    if (deadlineMs !== null) {
      const timer = setTimeout(() => {
        send(conn, ['NOTICE', 'restricted: authorization denied'])
        closeConn(conn, 1008, 'authorization denied')
      }, Math.max(0, deadlineMs - Date.now()))
      conn.timers.add(timer)
    }
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    state,
    get url() {
      return relayUrl()
    },
    get httpUrl() {
      return relayUrl().replace(/^ws:/, 'http:')
    },
    publish,
    live: () => state.connections.filter((conn) => !conn.closed),
    closeConn,
    // Closes every open connection with this code and reason (null: no code).
    closeAll: (code, reason) => {
      for (const conn of state.connections) closeConn(conn, code, reason)
    },
    notice: (conn, text) => send(conn, ['NOTICE', text]),
    // The relay ending one subscription, as on a revoked channel.
    closeSub: (conn, subId, message) => {
      conn.subs.delete(subId)
      send(conn, ['CLOSED', subId, message])
    },
    close: () =>
      new Promise((resolve) => {
        for (const conn of state.connections) {
          conn.closed = true
          for (const timer of conn.timers) clearTimeout(timer)
          conn.socket.destroy()
        }
        server.close(() => resolve())
      }),
  }
}
