import { span, t } from './format.js'
import { sessionTitle, verdictOf } from './health.js'
import { ctx, h, hasUi, ui, useLang, useNow, useSnapshot } from './host.js'
import { pageTarget } from './page-route.js'
import { describeStatus, profileFor, workingOf } from './snapshot.js'
import { StatusHero, stack } from './ui-common.js'

// What the agent is doing now: a session working on a mention, or waiting.
export const doingOf = (lang, profile, now) => {
  const working = (profile.session_list ?? []).filter((session) => session.working_since).sort((a, b) => a.working_since - b.working_since)[0]
  if (working) return t(lang, 'ov.working', { session: sessionTitle(working), time: span(lang, now - working.working_since) })
  const target = workingOf(profile)
  if (target) return t(lang, 'ov.working', { session: target.cwd || '~', time: span(lang, now - target.working_since) })
  return t(lang, 'ov.idle')
}

// The agent's Overview tab: the verdict, what it is doing, and the way to
// the buzz-wake page for this agent.
export const OverviewTab = ({ agent }) => {
  const words = useLang()
  const read = useSnapshot()
  const now = useNow()
  if (!hasUi) return h('p', null, 'Needs Buzz 1.0.19 or newer.')
  const profile = profileFor(read.snapshot, agent.pubkey)
  const verdict = profile && !profile.error ? verdictOf(words, read, profile, now) : describeStatus(words, read, agent.pubkey, now)
  return h(
    'div',
    { style: stack() },
    h(StatusHero, { described: verdict, read, now, words }),
    profile && !profile.error
      ? h(ui.SettingsGroup, null, h(ui.PreferenceRow, { title: t(words, 'ov.doing'), subtitle: doingOf(words, profile, now) }))
      : null,
    h(
      'div',
      null,
      h(ui.Button, { variant: 'prominent', onClick: () => void ctx.navigation.open(pageTarget(agent.pubkey)) }, t(words, 'action.manage')),
    ),
  )
}
