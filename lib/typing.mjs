// "frontend is typing" (kind 20002), sent the way Desktop's own agents send it
// (buzz-app src/features/agents/typing.ts): one pulse every 3 s per
// conversation — clients show each for 8 s — shared by every delivery working
// in it, and dropped after 3 failed pulses in a row. A pulse fails when the
// relay does not say OK: a closed socket swallows a send without an error.

// opts: send(event) → { ok, offline }, sign(template) → signed event
export const createTyping = ({ send, sign, log = () => {}, pulseMs = 3000, maxStreams = 5, maxFailures = 3 }) => {
  const streams = new Map()

  const stop = (key) => {
    const stream = streams.get(key)
    if (!stream) return
    clearInterval(stream.timer)
    streams.delete(key)
  }

  const pulse = async (key) => {
    const stream = streams.get(key)
    if (!stream || stream.sending) return
    stream.sending = true
    let result
    try {
      result = await send(sign({ kind: 20002, content: '', tags: stream.tags }))
    } catch (error) {
      result = { ok: false, message: String(error?.message || error) }
    }
    stream.sending = false
    if (streams.get(key) !== stream || result?.offline) return
    if (result?.ok) {
      stream.failures = 0
      return
    }
    stream.failures += 1
    if (stream.failures >= maxFailures) {
      log(`typing ${key} 连续 ${maxFailures} 次没发出去，停发`)
      stop(key)
    }
  }

  const fire = (key) => {
    pulse(key).catch((error) => log(`typing ${key} 出错：${error?.stack || error}`))
  }

  return {
    // Joins (or starts) the conversation's pulse; false when 5 are running.
    add: (key, ref, tags) => {
      let stream = streams.get(key)
      if (!stream) {
        if (streams.size >= maxStreams) return false
        stream = { tags, refs: new Set(), failures: 0, sending: false, timer: setInterval(() => fire(key), pulseMs) }
        streams.set(key, stream)
        fire(key)
      }
      stream.refs.add(ref)
      return true
    },
    // Leaves it; the last one out stops it.
    remove: (key, ref) => {
      const stream = streams.get(key)
      if (!stream) return
      stream.refs.delete(ref)
      if (stream.refs.size === 0) stop(key)
    },
    active: () => [...streams.keys()],
    stopAll: () => {
      for (const key of [...streams.keys()]) stop(key)
    },
  }
}
