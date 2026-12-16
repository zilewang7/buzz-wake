import { CONFIRM_DELAY_MS, RUNTIME, WAIT_MS } from './constants.js'
import { t } from './format.js'
import { React, ctx, h, ui, useLang } from './host.js'
import { creationOf, refusalOf, writeAndVerify } from './records.js'
import { stack } from './ui-common.js'

// Confirms listing, unlisting or creating an agent record, then writes it.

const PHASES = { sending: 'dialog.phase.sending', waiting: 'dialog.phase.waiting', checking: 'dialog.phase.checking' }

export const ListingDialog = ({ plan, target, head, name, onClose, onDone }) => {
  const words = useLang()
  const [left, setLeft] = React.useState(Math.ceil(CONFIRM_DELAY_MS / 1000))
  const [phase, setPhase] = React.useState('idle')
  const [error, setError] = React.useState('')
  const [draftName, setDraftName] = React.useState(plan.name || name || '')
  const controller = React.useRef(null)

  React.useEffect(() => {
    controller.current = new AbortController()
    const timer = setInterval(() => setLeft((value) => Math.max(0, value - 1)), 1000)
    return () => {
      clearInterval(timer)
      controller.current.abort()
    }
  }, [])

  const event = React.useMemo(
    () => (plan.action === 'create' ? creationOf(draftName.trim() || plan.name, target.agent) : plan.event),
    [plan, draftName, target.agent],
  )
  const busy = phase !== 'idle'

  const confirm = React.useCallback(async () => {
    const relay = ctx.relay.snapshot()
    const refusal = refusalOf(relay, target)
    if (refusal) return setError(t(words, refusal.code, refusal.params))
    setError('')
    setPhase('sending')
    const signal = AbortSignal.any([controller.current.signal, AbortSignal.timeout(WAIT_MS)])
    const result = await writeAndVerify(relay.session, event, head, target, { signal, onPhase: setPhase })
    setPhase('idle')
    if (!result.landed) return setError(t(words, 'dialog.failed', { error: t(words, result.error.code, result.error.params) }))
    const shown = plan.action === 'create' ? draftName.trim() || plan.name : name
    const cleanup = result.cleanup ? ` ${t(words, 'done.cleanup', { error: result.cleanup })}` : ''
    ui.toast?.({ message: `${t(words, `done.${plan.action}`, { name: shown })}${cleanup}`, tone: 'success', duration: 8000 })
    onDone()
  }, [words, target, event, head, plan, draftName, name, onDone])

  const changes =
    plan.action === 'list'
      ? [
          t(words, 'dialog.add.runtime', { runtime: RUNTIME }),
          event.content === head?.content
            ? t(words, 'dialog.content.same', { bytes: new TextEncoder().encode(event.content).length })
            : t(words, 'dialog.content.defaults'),
        ]
      : plan.action === 'restore'
        ? [t(words, 'dialog.drop.runtime', { runtime: RUNTIME }), t(words, 'dialog.content.same', { bytes: new TextEncoder().encode(event.content).length })]
        : [t(words, 'dialog.content.new', { name: draftName.trim() || plan.name }), t(words, 'dialog.add.runtime', { runtime: RUNTIME })]

  const label = t(words, `dialog.confirm.${plan.action}`)
  return h(
    ui.Dialog,
    {
      open: true,
      onOpenChange: (open) => {
        if (!open && !busy) onClose()
      },
      title: t(words, `dialog.${plan.action}.title`, { name: plan.action === 'create' ? draftName.trim() || plan.name : name }),
      description: t(words, `dialog.${plan.action}.body`, { name }),
      preventClose: busy,
      dismissOnOutsideClick: false,
      actions: [
        h(ui.Button, { key: 'cancel', onClick: onClose, disabled: busy }, t(words, 'action.cancel')),
        h(
          ui.Button,
          { key: 'go', variant: 'prominent', loading: busy, disabled: left > 0, onClick: () => void confirm() },
          left > 0 ? t(words, 'dialog.wait', { label, n: left }) : label,
        ),
      ],
    },
    h(
      'div',
      { style: stack('var(--space-3)') },
      plan.action === 'create'
        ? h(ui.Field, { label: t(words, 'dialog.name') }, h(ui.Input, { value: draftName, onValueChange: setDraftName, disabled: busy, maxLength: 80 }))
        : null,
      h(
        'div',
        null,
        h('strong', null, t(words, 'dialog.changes')),
        h('ul', { style: { margin: 'var(--space-1) 0 0', paddingInlineStart: '1.2em' } }, ...changes.map((line) => h('li', { key: line }, line))),
      ),
      h(ui.Accordion, {
        items: [
          {
            value: 'event',
            title: t(words, 'dialog.event'),
            content: h('pre', { style: { whiteSpace: 'pre-wrap', wordBreak: 'break-all', margin: 0 } }, JSON.stringify(event, null, 2)),
          },
        ],
      }),
      busy ? h('p', { role: 'status', style: { margin: 0, color: 'var(--text-secondary)' } }, t(words, PHASES[phase])) : null,
      error ? h('p', { role: 'alert', style: { margin: 0, color: 'var(--text-danger)' } }, error) : null,
    ),
  )
}
