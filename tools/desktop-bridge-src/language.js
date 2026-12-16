import { LANG_KEY } from './constants.js'
import { resolveLang } from './format.js'

// The language to show: the person's pick, kept on this device, else the
// system's.
export const createLanguage = () => {
  const storage = (() => {
    try {
      return globalThis.localStorage ?? null
    } catch {
      return null
    }
  })()
  const languages = () => [...(globalThis.navigator?.languages ?? []), globalThis.navigator?.language].filter(Boolean)
  let choice = (() => {
    try {
      return storage?.getItem(LANG_KEY) || 'auto'
    } catch {
      return 'auto'
    }
  })()
  const listeners = new Set()
  return {
    current: () => resolveLang(choice, languages()),
    choice: () => choice,
    set(next) {
      choice = next
      try {
        storage?.setItem(LANG_KEY, next)
      } catch {}
      for (const listener of listeners) listener()
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}
