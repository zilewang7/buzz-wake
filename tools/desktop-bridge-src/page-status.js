import { actionLabel, ActionButton, TaskLine } from './act-ui.js'
import { verdictOf } from './health.js'
import { h, useLang } from './host.js'
import { Dot, stack } from './ui-common.js'

// The page's top line: one verdict, and the fix when there is one.
export const StatusBar = ({ profile, read, now, editable }) => {
  const words = useLang()
  const verdict = verdictOf(words, read, profile, now)
  return h(
    'div',
    { className: 'ui-card', style: { display: 'flex', alignItems: 'center', gap: 'var(--space-3)', padding: 'var(--space-4)' } },
    h(
      'div',
      { style: { ...stack('var(--space-1)'), flex: '1 1 auto', minWidth: 0 } },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 'var(--space-2)' } }, h(Dot, { tone: verdict.tone }), h('strong', null, verdict.title)),
      h('span', { style: { color: 'var(--text-secondary)' } }, verdict.detail),
      verdict.action ? h(TaskLine, { profile, op: verdict.action.op }) : null,
    ),
    verdict.action && editable
      ? h(ActionButton, { profile, action: verdict.action, label: actionLabel(words, verdict.action.op), variant: 'prominent' })
      : null,
  )
}
