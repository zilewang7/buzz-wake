// A stand-in for Desktop's React and `ui` controls, enough to render the
// plugin's views and read what they show and what their controls do.
// Effects never run. State keeps its initial value, unless `stateful`: then
// setState sticks, found again by call order on the next render of the same
// tree (call `rendering()` before each), as React does.

const element = (type, props, children) => ({
  type,
  props: { ...(props || {}), ...(children.length > 0 ? { children: children.length === 1 ? children[0] : children } : {}) },
})

export const createFakeReact = ({ stateful = false } = {}) => {
  const slots = []
  let at = 0
  const useState = (initial) => {
    const first = () => (typeof initial === 'function' ? initial() : initial)
    if (!stateful) return [first(), () => {}]
    const index = at++
    if (!(index in slots)) slots[index] = first()
    return [slots[index], (next) => (slots[index] = typeof next === 'function' ? next(slots[index]) : next)]
  }
  return {
    rendering: () => (at = 0),
    createElement: (type, props, ...children) => element(type, props, children),
    useState,
    useMemo: (make) => make(),
    useCallback: (callback) => callback,
    useRef: (value) => ({ current: value }),
    useEffect: () => {},
    useSyncExternalStore: (subscribe, get) => get(),
    useId: () => 'fake-id',
  }
}

// Every capitalised name is a control drawn as `ui.<Name>`; toasts are kept.
export const createFakeUi = () => {
  const toasts = []
  const base = { menuItemKinds: true, toast: (options) => toasts.push(options), toasts }
  return new Proxy(base, {
    get: (target, name) => (name in target ? target[name] : typeof name === 'string' && /^[A-Z]/.test(name) ? `ui.${name}` : undefined),
  })
}

const isElement = (value) => Boolean(value) && typeof value === 'object' && 'type' in value && 'props' in value

// Calls every function component down the tree, props included, so the
// result holds only host elements ('div', 'ui.Button', …).
export const render = (node) => {
  if (Array.isArray(node)) return node.map(render)
  if (!node || typeof node !== 'object') return node
  if (isElement(node)) {
    if (typeof node.type === 'function') return render(node.type(node.props))
    return { type: node.type, props: render(node.props) }
  }
  return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, typeof value === 'function' ? value : render(value)]))
}

const walk = function* (node) {
  if (Array.isArray(node)) for (const item of node) yield* walk(item)
  else if (node && typeof node === 'object') {
    yield node
    for (const value of Object.values(isElement(node) ? node.props : node)) yield* walk(value)
  }
}

// Every string in the tree, props included, in order.
export const textOf = (tree) => {
  const parts = []
  const collect = (node) => {
    if (typeof node === 'string' || typeof node === 'number') parts.push(String(node))
    else if (Array.isArray(node)) node.forEach(collect)
    else if (node && typeof node === 'object') Object.entries(isElement(node) ? node.props : node).forEach(([key, value]) => key !== 'style' && collect(value))
  }
  collect(tree)
  return parts.join(' ')
}

// Host elements of `type` whose props pass `match`.
export const findAll = (tree, type, match = () => true) =>
  [...walk(tree)].filter((node) => isElement(node) && node.type === type && match(node.props))
