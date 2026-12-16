import { actionLabel, ActionButton, TaskLine } from './act-ui.js'
import { t } from './format.js'
import { React, h, ui, useLang, useTasks } from './host.js'
import { taskKey } from './tasks.js'
import { Dot } from './ui-common.js'

const RUN = { op: 'doctor.run' }
const TONE = { ok: 'ok', warn: 'warn', fail: 'bad' }
const SEVERITY = { fail: 0, warn: 1 }

// What needs a look first: failures, then warnings, in the order they came;
// the passed checks apart, folded away by default.
export const orderChecks = (checks) => ({
  problems: checks.filter((check) => check.status in SEVERITY).sort((a, b) => SEVERITY[a.status] - SEVERITY[b.status]),
  passed: checks.filter((check) => !(check.status in SEVERITY)),
})

// buzzwake doctor, one line at a time as each check finishes, each failing
// line with its fix when it has one.
export const Checkup = ({ profile }) => {
  const words = useLang()
  const checks = useTasks()[taskKey(profile, RUN.op)]?.checks ?? []
  const [showPassed, setShowPassed] = React.useState(false)
  const { problems, passed } = orderChecks(checks)
  const row = (check, index) =>
    h(ui.PreferenceRow, {
      key: `${index}:${check.name}`,
      icon: h(Dot, { tone: TONE[check.status] ?? 'unknown' }),
      title: check.name,
      subtitle: check.detail,
      trailing: check.action && check.action.op !== RUN.op ? h(ActionButton, { profile, action: check.action, label: actionLabel(words, check.action.op) }) : null,
      feedback: check.action && check.action.op !== RUN.op ? h(TaskLine, { profile, op: check.action.op }) : null,
    })
  return h(
    ui.SettingsGroup,
    null,
    h(ui.PreferenceRow, {
      title: t(words, 'check.title'),
      subtitle: words === 'en' ? `${t(words, 'check.detail')} ${t(words, 'check.zhOnly')}` : t(words, 'check.detail'),
      trailing: h(ActionButton, { profile, action: RUN, label: actionLabel(words, RUN.op) }),
      feedback: h(TaskLine, { profile, op: RUN.op }),
    }),
    ...problems.map(row),
    passed.length > 0
      ? h(ui.PreferenceRow, {
          key: 'passed',
          icon: h(Dot, { tone: 'ok' }),
          title: t(words, 'check.passed', { n: passed.length }),
          trailing: h(ui.Button, { size: 'sm', variant: 'ghost', onClick: () => setShowPassed(!showPassed) }, t(words, showPassed ? 'check.hide' : 'check.show')),
        })
      : null,
    ...(showPassed ? passed.map(row) : []),
  )
}
