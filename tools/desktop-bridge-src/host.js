import { RUNTIME } from './constants.js'
import { nowSeconds, short } from './format.js'

// What every view reads, bound by apply: the host's React and controls, the
// plugin's ctx, and the plugin's stores.

export let React = null
export let h = null
export let ui = null
export let ctx = null
export let hasUi = false
export let store = null
export let language = null
export let tasks = null

export const bindHost = (context, stores) => {
  ctx = context
  React = context.react
  h = React.createElement
  ui = context.reflect.get('ui')
  hasUi = Boolean(ui?.Accordion && ui?.Select && ui?.IdentityRow)
  store = stores.store
  language = stores.language
  tasks = stores.tasks
}

export const currentLang = () => language.current()
export const useLang = () => React.useSyncExternalStore(language.subscribe, language.current)
export const useChoice = () => React.useSyncExternalStore(language.subscribe, language.choice)
export const useSnapshot = () => React.useSyncExternalStore(store.subscribe, store.get)
export const useTasks = () => React.useSyncExternalStore(tasks.subscribe, tasks.get)
export const useRelay = () =>
  React.useSyncExternalStore(
    (listener) => ctx.relay.subscribe(listener),
    () => ctx.relay.snapshot(),
  )
export const useNow = () => {
  const [now, setNow] = React.useState(nowSeconds)
  React.useEffect(() => {
    const timer = setInterval(() => setNow(nowSeconds()), 15_000)
    return () => clearInterval(timer)
  }, [])
  return now
}

export const ourAgents = () => (ctx.agents.snapshot?.().agents ?? []).filter((agent) => agent.type === RUNTIME)

// An agent's name on the Agents page when listed, else its buzz-wake profile.
export const agentLabel = (profile) => ourAgents().find((agent) => agent.pubkey === profile.agent)?.name || profile.slug || short(profile.agent)
