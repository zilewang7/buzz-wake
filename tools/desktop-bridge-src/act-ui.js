import { actionRequest, undoRequest } from './act.js'
import { t } from './format.js'
import { errorText, taskText } from './health.js'
import { currentLang, h, store, tasks, ui, useLang, useNow, useTasks } from './host.js'
import { taskKey } from './tasks.js'

// Running acts from the views: one-off actions with progress, and saved
// changes with an undo.

// Ops whose run can be stopped from the page.
const CANCELLABLE = new Set(['fa.login'])

const reread = () => store.refresh()

// Runs an action (from health.items, a checkup line or a button) for this
// profile. Shared by every view through its key, one op per profile.
export const runAction = (profile, action) => tasks.start(taskKey(profile, action.op), actionRequest(profile.slug, action), { after: reread })

// Saves one change. The page re-reads the snapshot either way, then says
// what happened; an undo re-submits the old value.
export const saveChange = async ({ profile, request, area, message }) => {
  const outcome = await tasks.start(taskKey(profile, area), request, { after: reread })
  if (!outcome) return
  const words = currentLang()
  if (!outcome.ok) {
    ui.toast?.({ message: t(words, 'save.failed', { error: errorText(words, request.op, outcome.error) }), tone: 'error' })
    return
  }
  if (!outcome.result.changed) return
  const undo = undoRequest(request, profile, outcome.result)
  ui.toast?.({
    message: message ?? t(words, 'save.done'),
    tone: 'success',
    duration: 8000,
    ...(undo ? { action: { label: t(words, 'action.undo'), onClick: () => void putBack(profile, undo, area) } } : {}),
  })
}

const putBack = async (profile, request, area) => {
  const outcome = await tasks.start(taskKey(profile, area), request, { after: reread })
  if (!outcome) return
  const words = currentLang()
  if (outcome.ok) ui.toast?.({ message: t(words, 'save.undone'), tone: 'success' })
  else ui.toast?.({ message: t(words, 'save.failed', { error: errorText(words, request.op, outcome.error) }), tone: 'error' })
}

// Whether a save in `area` is running for this profile.
export const useSaving = (profile, area) => Boolean(useTasks()[taskKey(profile, area)]?.running)

// The button for one action, with a Cancel while it runs when it can stop.
export const ActionButton = ({ profile, action, label, variant = 'subtle', title }) => {
  const words = useLang()
  const key = taskKey(profile, action.op)
  const task = useTasks()[key]
  const running = Boolean(task?.running)
  return h(
    'span',
    { style: { display: 'inline-flex', gap: 'var(--space-1)', flex: 'none' } },
    running && CANCELLABLE.has(action.op)
      ? h(ui.Button, { size: 'sm', variant: 'ghost', onClick: () => tasks.cancel(key) }, t(words, 'action.cancel'))
      : null,
    h(ui.Button, { size: 'sm', variant, loading: running, title, onClick: () => void runAction(profile, action) }, label),
  )
}

// The action's progress or result, for a row's feedback slot.
export const TaskLine = ({ profile, op }) => {
  const words = useLang()
  const now = useNow()
  const task = useTasks()[taskKey(profile, op)]
  const text = taskText(words, task, now)
  if (!text) return null
  const failed = task && !task.running && task.outcome && !task.outcome.ok
  return h('span', { role: 'status', style: { color: failed ? 'var(--text-danger)' : 'var(--text-secondary)' } }, text)
}

// Each op's button label.
export const ACTION_LABEL = {
  'services.restart': 'action.restart',
  'fa.login': 'action.login',
  'sessions.forget_gone': 'action.forgetGone',
  'doctor.run': 'action.checkup',
}
export const actionLabel = (words, op) => t(words, ACTION_LABEL[op] ?? 'action.fix')
