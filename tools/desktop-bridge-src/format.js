import { STRINGS } from './strings.js'

// 'en' or 'zh': the person's choice, else the system's languages.
export const resolveLang = (choice, languages = []) => {
  if (choice === 'en' || choice === 'zh') return choice
  return languages.some((tag) => /^zh\b/i.test(String(tag))) ? 'zh' : 'en'
}

export const t = (lang, key, params = {}) => {
  const text = STRINGS[lang]?.[key] ?? STRINGS.en[key] ?? key
  return text.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match))
}

export const ago = (lang, seconds) => {
  const s = Math.max(0, Math.round(seconds))
  if (s < 60) return t(lang, 'time.now')
  if (s < 3600) return t(lang, 'time.minAgo', { n: Math.floor(s / 60) })
  if (s < 86400) return t(lang, 'time.hAgo', { n: Math.floor(s / 3600) })
  return t(lang, 'time.dAgo', { n: Math.floor(s / 86400) })
}

export const span = (lang, seconds) => {
  const s = Math.max(0, Math.round(seconds))
  if (s < 3600) return t(lang, 'time.min', { n: Math.max(1, Math.floor(s / 60)) })
  if (s < 86400) return t(lang, 'time.h', { n: Math.floor(s / 3600) })
  const days = s / 86400
  return t(lang, 'time.d', { n: days < 10 ? days.toFixed(1) : Math.floor(days) })
}

// Whole sentences in a row: Chinese runs them together, English adds a space.
export const sentences = (lang, parts) => parts.join(lang === 'zh' ? '' : ' ')

export const nowSeconds = () => Math.floor(Date.now() / 1000)
export const short = (hex) => String(hex || '').slice(0, 8)

export const hostOf = (url) => {
  try {
    return new URL(String(url || '')).host
  } catch {
    return ''
  }
}
