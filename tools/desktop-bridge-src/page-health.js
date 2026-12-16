import { actionLabel, ActionButton, TaskLine } from './act-ui.js'
import { t } from './format.js'
import { faOf, problemsOf, receivingOf } from './health.js'
import { h, ui, useLang } from './host.js'
import { Dot, Section } from './ui-common.js'

const RESTART = { op: 'services.restart' }
const LOGIN = { op: 'fa.login' }

// Receiving, NIP-FA and the background service, each with its fix; and the
// problems the status bar has no room for.
export const HealthCard = ({ profile, now, editable }) => {
  const words = useLang()
  const receiving = receivingOf(words, profile)
  const fa = faOf(words, profile, now)
  // The status bar shows the worst one.
  const others = problemsOf(profile).slice(1)
  const running = profile.intake === 'acp' ? profile.sidecar?.running : profile.provider?.running
  const outdated = profile.intake !== 'acp' && profile.provider?.outdated === true
  return h(
    Section,
    { title: t(words, 'health.title') },
    others.length > 0
      ? h(
          ui.SettingsGroup,
          null,
          ...others.map((problem) =>
            h(ui.PreferenceRow, {
              key: problem.code,
              icon: h(Dot, { tone: problem.level }),
              title: t(words, `warn.${problem.code}`, problem.params),
              subtitle: t(words, `problem.${problem.code}`, problem.params),
              trailing: problem.action && editable ? h(ActionButton, { profile, action: problem.action, label: actionLabel(words, problem.action.op) }) : null,
              feedback: problem.action ? h(TaskLine, { profile, op: problem.action.op }) : null,
            }),
          ),
        )
      : null,
    h(
      ui.SettingsGroup,
      null,
      h(ui.PreferenceRow, { icon: h(Dot, { tone: receiving.tone }), title: receiving.title, subtitle: receiving.detail }),
      fa
        ? h(ui.PreferenceRow, {
            icon: h(Dot, { tone: fa.tone }),
            title: t(words, 'st.fa'),
            subtitle: fa.detail,
            trailing: editable ? h(ActionButton, { profile, action: LOGIN, label: actionLabel(words, LOGIN.op) }) : null,
            feedback: h(TaskLine, { profile, op: LOGIN.op }),
          })
        : null,
      h(ui.PreferenceRow, {
        icon: h(Dot, { tone: !running ? 'bad' : outdated ? 'warn' : 'ok' }),
        title: t(words, 'svc.title'),
        subtitle: !running ? t(words, 'svc.stopped') : t(words, outdated ? 'svc.outdated' : 'svc.running', { commit: profile.commit || '?' }),
        trailing: editable ? h(ActionButton, { profile, action: RESTART, label: actionLabel(words, RESTART.op), title: t(words, 'svc.restart.note') }) : null,
        feedback: h(TaskLine, { profile, op: RESTART.op }),
      }),
    ),
  )
}
