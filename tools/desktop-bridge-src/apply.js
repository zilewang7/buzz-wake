import { startAct } from './act.js'
import { ALERT_CATEGORY, createAlerts } from './alerts.js'
import { SETTINGS_CARD, TYPE_ID, WATCH_DELAY_MS } from './constants.js'
import { createArchiveMemory, createRemove, watchArchives } from './delete-guard.js'
import { short, t } from './format.js'
import { agentLabel, bindHost, currentLang, ourAgents } from './host.js'
import { IdentityTab } from './identity-tab.js'
import { createLanguage } from './language.js'
import { OverviewTab } from './overview-tab.js'
import { ManagerPage } from './page.js'
import { PageBadge } from './page-badge.js'
import { TerminalGlyph } from './ui-common.js'
import { PAGE_ICON, PAGE_ID, validateRoute } from './page-route.js'
import { SettingsCard } from './settings-card.js'
import { createSnapshotStore } from './snapshot.js'
import { createTasks } from './tasks.js'
import { startListingTour } from './tour.js'

// What Desktop calls: the services the plugin needs, and apply, which
// registers everything.

export const inject = ['react', 'relay', 'agents', 'settingsCards', 'host', 'navigation', 'pages', 'notifications']

export function apply(context) {
  const snapshots = createSnapshotStore(() => context.host.runCommand('snapshot'), {
    visible: () => globalThis.document?.visibilityState !== 'hidden',
  })
  // spawn is a method: Desktop scopes the process to this plugin through it.
  const acts = createTasks((request, callbacks) => startAct((id, options) => context.host.spawn(id, options), request, callbacks))
  bindHost(context, { store: snapshots, language: createLanguage(), tasks: acts })
  context.effect(() => () => snapshots.stop())

  const memory = createArchiveMemory()
  context.effect(() => watchArchives(context, memory))

  const refuseCreate = () => Promise.reject(new Error(t(currentLang(), 'remote.create')))

  context.agents.register({
    id: TYPE_ID,
    title: 'buzz-wake',
    summary: () => t(currentLang(), 'type.summary'),
    defaults: () => ({ config: {} }),
    ProfileActions: () => null,
    tabs: [
      { id: 'identity', title: 'Identity', role: 'settings', component: IdentityTab },
      { id: 'overview', title: t(currentLang(), 'tab.overview'), component: OverviewTab },
    ],
    remote: {
      provision: refuseCreate,
      activate: refuseCreate,
      profile: async ({ pubkey }) => {
        const agent = ourAgents().find((entry) => entry.pubkey === pubkey)
        throw new Error(t(currentLang(), 'remote.profile', { name: agent?.name || short(pubkey) }))
      },
      remove: createRemove(context, memory),
    },
  })

  context.pages.register({
    id: PAGE_ID,
    title: 'buzz-wake',
    component: ManagerPage,
    primary: true,
    layout: 'workspace',
    icon: PAGE_ICON,
    badge: PageBadge,
    route: { version: 1, validate: validateRoute },
  })

  // Problem alerts: on by default; Settings → Notifications turns them off.
  const category = context.notifications.register({ id: ALERT_CATEGORY, label: t(currentLang(), 'notify.category') })
  const alert = createAlerts({ submit: (input) => category.submit(input), lang: currentLang, nameOf: agentLabel })
  // Watching keeps the snapshot read in the background: every 10 s while
  // Buzz shows, every 60 s while hidden.
  context.effect(() => {
    let stopWatching = () => {}
    let lastRead = 0
    const timer = setTimeout(() => {
      stopWatching = snapshots.subscribe(() => {
        const { snapshot, at } = snapshots.get()
        if (at === lastRead) return
        lastRead = at
        alert(snapshot, at)
      })
    }, WATCH_DELAY_MS)
    return () => {
      clearTimeout(timer)
      stopWatching()
    }
  })

  context.settingsCards.register({ id: SETTINGS_CARD, title: 'buzz-wake', group: 'Plugins', icon: TerminalGlyph, component: SettingsCard })

  const notices = context.reflect.get('notices')
  const tours = context.reflect.get('tours')
  if (tours?.declare && notices?.show) startListingTour(notices, tours)
}
