import { canAct } from './act.js'
import { ago, t } from './format.js'
import { React, agentLabel, h, hasUi, store, ui, useLang, useNow, useSnapshot } from './host.js'
import { AccessCard } from './page-access.js'
import { Checkup } from './page-checkup.js'
import { HealthCard } from './page-health.js'
import { ListingCard } from './page-listing.js'
import { ResumeCard } from './page-resume.js'
import { routedAgent } from './page-route.js'
import { RoutingCard } from './page-routing.js'
import { SessionsCard } from './page-sessions.js'
import { StatusBar } from './page-status.js'
import { stack, terminalIcon } from './ui-common.js'

// The buzz-wake page: every agent this Mac runs, one at a time.

const refreshIcon = () =>
  h(
    'svg',
    { viewBox: '0 0 24 24', width: 16, height: 16, fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    h('path', { d: 'M20 11a8 8 0 1 0-2.3 5.7' }),
    h('path', { d: 'M20 4v7h-7' }),
  )

// The page while there is no agent to show.
const Placeholder = ({ read, words }) =>
  read.snapshot === undefined
    ? h(ui.LoadingRegion, { pending: true, label: t(words, 'card.loading') }, null)
    : read.snapshot === null || read.snapshot.error
      ? h(ui.EmptyState, {
          title: t(words, 'card.noCli'),
          description: t(words, 'card.noCli.detail'),
          icon: terminalIcon(),
          action: h(ui.Button, { onClick: () => void store.refresh(), loading: read.loading }, t(words, 'action.retry')),
        })
      : h(ui.EmptyState, { title: t(words, 'card.none'), description: t(words, 'card.none.detail'), icon: terminalIcon() })

const AgentView = ({ profile, read, now, editable }) => {
  const words = useLang()
  if (profile.error) return h('p', { role: 'alert', style: { margin: 0, color: 'var(--text-danger)' } }, t(words, 'page.unreadable', { error: profile.error }))
  return h(
    'div',
    { style: stack() },
    h(StatusBar, { profile, read, now, editable }),
    editable ? null : h('p', { style: { margin: 0, color: 'var(--text-secondary)' } }, t(words, 'page.readOnly')),
    h(
      'div',
      { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', gap: 'var(--space-6)' } },
      // Two columns, one when the page is narrow.
      h(
        'div',
        { style: { ...stack('var(--space-6)'), flex: '999 1 520px', minWidth: 0 } },
        h(RoutingCard, { profile, now, editable }),
        h(SessionsCard, { profile, now, editable }),
      ),
      h(
        'div',
        { style: { ...stack('var(--space-6)'), flex: '1 1 320px', minWidth: 0 } },
        h(HealthCard, { profile, now, editable }),
        editable ? h(Checkup, { profile }) : null,
        h(AccessCard, { profile, editable }),
        h(ResumeCard, { profile, editable }),
        h(ListingCard, { profile }),
      ),
    ),
    h('span', { style: { color: 'var(--text-tertiary)' } }, t(words, 'st.version', { commit: profile.commit || '?', ago: ago(words, now - read.at) })),
  )
}

export const ManagerPage = ({ navigation }) => {
  const words = useLang()
  const read = useSnapshot()
  const now = useNow()
  const routed = routedAgent(navigation)
  const [picked, setPicked] = React.useState(routed)
  // A new visit with an agent in its link selects that agent.
  React.useEffect(() => {
    if (routed) setPicked(routed)
  }, [routed, navigation?.openingId])
  if (!hasUi) return h('p', null, 'Needs Buzz 1.0.19 or newer.')
  const profiles = read.snapshot?.profiles ?? []
  const choices = profiles.map((entry, index) => ({ value: entry.agent || `profile-${index}`, label: entry.error ? entry.slug || '?' : agentLabel(entry) }))
  const index = Math.max(0, choices.findIndex((choice) => choice.value === picked))
  const profile = profiles[index] ?? null
  return h(
    'div',
    { style: { height: '100%', overflowY: 'auto' } },
    h(
      'div',
      { style: { ...stack(), maxWidth: 1180, margin: '0 auto', padding: 'var(--space-6)' } },
      h(ui.PanelHeader, {
        title: 'buzz-wake',
        actions: h(ui.IconButton, { icon: refreshIcon(), 'aria-label': t(words, 'action.refresh'), title: t(words, 'action.refresh'), loading: read.loading, onClick: () => void store.refresh() }),
      }),
      h(
        'div',
        { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 'var(--space-3)' } },
        h('p', { style: { margin: 0, color: 'var(--text-secondary)' } }, t(words, 'page.intro')),
        choices.length > 1
          ? h(ui.Tabs, {
              variant: 'segmented',
              size: 'sm',
              label: t(words, 'page.agents'),
              items: choices,
              value: choices[index].value,
              onValueChange: setPicked,
            })
          : null,
      ),
      profile ? h(AgentView, { profile, read, now, editable: canAct(read.snapshot) }) : h(Placeholder, { read, words }),
    ),
  )
}
