import { actionLabel, ActionButton, TaskLine } from './act-ui.js'
import { t } from './format.js'
import { sessionDetail, sessionTitle } from './health.js'
import { React, h, ui, useLang } from './host.js'
import { Dot, Section } from './ui-common.js'

const FORGET_GONE = { op: 'sessions.forget_gone' }
// Closed sessions shown before "Show all".
const CLOSED_SHOWN = 5

// Open sessions, then the closed ones used most recently: the few shown
// first and the rest on demand.
export const visibleSessions = (list, all) => {
  if (all) return list
  let closed = 0
  return list.filter((session) => session.state === 'live' || (closed += 1) <= CLOSED_SHOWN)
}

const sessionTone = (session) => (session.state === 'live' ? 'ok' : 'unknown')

export const SessionsCard = ({ profile, now, editable }) => {
  const words = useLang()
  const [all, setAll] = React.useState(false)
  const list = profile.session_list ?? []
  const shown = visibleSessions(list, all)
  const gone = profile.sessions?.gone ?? 0
  return h(
    Section,
    { title: t(words, 'sess.title'), detail: t(words, 'sess.detail') },
    h(
      ui.SettingsGroup,
      null,
      ...(list.length === 0 ? [h(ui.PreferenceRow, { key: 'none', title: t(words, 'sess.none') })] : []),
      ...shown.map((session) =>
        h(ui.PreferenceRow, {
          key: session.id,
          icon: h(Dot, { tone: sessionTone(session) }),
          title: sessionTitle(session),
          subtitle: sessionDetail(words, session, now, { prompt: 80 }),
        }),
      ),
      shown.length < list.length || all
        ? h(ui.PreferenceRow, {
            key: 'more',
            title: all ? t(words, 'sess.less') : t(words, 'sess.more', { n: list.length }),
            onClick: () => setAll(!all),
          })
        : null,
      gone > 0 && editable
        ? h(ui.PreferenceRow, {
            key: 'gone',
            title: t(words, 'sess.gone', { n: gone }),
            subtitle: t(words, 'sess.gone.detail'),
            trailing: h(ActionButton, { profile, action: FORGET_GONE, label: actionLabel(words, FORGET_GONE.op) }),
            feedback: h(TaskLine, { profile, op: FORGET_GONE.op }),
          })
        : null,
    ),
  )
}
