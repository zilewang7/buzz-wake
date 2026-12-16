import { ago, t } from './format.js'
import { currentLang, ctx, h, ui } from './host.js'

// Small pieces every view shares.

export const TONE_COLOR = {
  ok: 'var(--status-online)',
  warn: 'var(--status-away)',
  bad: 'var(--text-danger)',
  unknown: 'var(--status-offline)',
}

export const stack = (gap = 'var(--space-4)') => ({ display: 'flex', flexDirection: 'column', gap })

export const copy = async (text) => {
  try {
    await ctx.host.writeClipboardText?.(text)
    ui?.toast?.({ message: t(currentLang(), 'action.copied'), tone: 'success' })
  } catch {}
}

export const icon = (paths) =>
  h(
    'svg',
    { viewBox: '0 0 24 24', width: 16, height: 16, fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    ...paths.map((d) => h('path', { d, key: d })),
  )
export const copyIcon = () => icon(['M9 9h10v10H9z', 'M5 15V5h10'])
export const terminalIcon = () => icon(['M4 5h16v14H4z', 'M8 10l3 2-3 2', 'M13 15h3'])
// The Settings card's icon: a component, as the host's own icons are.
export const TerminalGlyph = ({ size = 16, className }) =>
  h(
    'svg',
    { viewBox: '0 0 24 24', width: size, height: size, className, fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    ...['M4 5h16v14H4z', 'M8 10l3 2-3 2', 'M13 15h3'].map((d) => h('path', { d, key: d })),
  )

export const Dot = ({ tone }) =>
  h('span', {
    'aria-hidden': true,
    style: { display: 'inline-block', width: 8, height: 8, borderRadius: '50%', flex: 'none', background: TONE_COLOR[tone] || TONE_COLOR.unknown },
  })

export const CopyButton = ({ text, label }) =>
  h(ui.IconButton, { icon: copyIcon(), 'aria-label': label, title: label, onClick: () => void copy(text) })

export const StatusHero = ({ described, read, now, words }) =>
  h(
    'div',
    { className: 'ui-card', style: { ...stack('var(--space-1)'), padding: 'var(--space-4)' } },
    h(
      'div',
      { style: { display: 'flex', alignItems: 'center', gap: 'var(--space-2)' } },
      h(Dot, { tone: described.tone }),
      h('strong', null, described.title),
    ),
    h('span', { style: { color: 'var(--text-secondary)' } }, described.detail),
    read.snapshot && read.failedAt > read.at
      ? h('span', { style: { color: 'var(--text-tertiary)' } }, t(words, 'status.asOf', { time: ago(words, now - read.at) }))
      : null,
  )

// A titled block of the page.
export const Section = ({ title, detail, children }) =>
  h(
    'section',
    { style: stack('var(--space-2)') },
    h('h3', { style: { margin: 0, font: 'inherit', fontWeight: 600 } }, title),
    detail ? h('p', { style: { margin: 0, color: 'var(--text-secondary)' } }, detail) : null,
    children,
  )
