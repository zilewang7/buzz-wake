import { hostOf, short, t } from './format.js'
import { React, ctx, h, hasUi, ui, useLang, useNow, useRelay, useSnapshot } from './host.js'
import { ListingDialog } from './listing-dialog.js'
import { planOf, readHead } from './records.js'
import { describeStatus, profileFor } from './snapshot.js'
import { CopyButton, StatusHero, stack } from './ui-common.js'

// The agent's Identity tab: where it runs, who it is, and undoing a hiding.

export const IdentityTab = ({ agent }) => {
  const words = useLang()
  const read = useSnapshot()
  const relay = useRelay()
  const now = useNow()
  const [dialog, setDialog] = React.useState(null)
  const [archived, setArchived] = React.useState(false)
  const [unhiding, setUnhiding] = React.useState(false)

  const archives = relay.session?.archives
  React.useEffect(() => {
    if (!archives?.supported) return undefined
    const look = () => setArchived(archives.state(agent.pubkey) === 'archived')
    const stop = archives.subscribe(look)
    void archives.ensure?.().then(look, () => {})
    look()
    return stop
  }, [archives, agent.pubkey])

  const target = React.useMemo(() => ({ agent: agent.pubkey, owner: agent.owner, host: hostOf(agent.relay) }), [agent])
  const profile = profileFor(read.snapshot, agent.pubkey)
  const described = describeStatus(words, read, agent.pubkey, now)

  const openRestore = React.useCallback(async () => {
    const head = await readHead(ctx.relay.snapshot().session, target).catch(() => undefined)
    const plan = head ? planOf(head, null, target) : null
    if (plan?.action === 'restore') setDialog({ plan, head })
    else ui.toast?.({ message: t(words, 'list.readFailed', { error: plan ? t(words, `reason.${plan.reason}`, plan) : '—' }), tone: 'error' })
  }, [target, words])

  const unhide = React.useCallback(async () => {
    setUnhiding(true)
    try {
      await archives.request('unarchive', agent.pubkey)
      ui.toast?.({ message: t(words, 'unhide.done', { name: agent.name }), tone: 'success' })
    } catch (error) {
      ui.toast?.({ message: t(words, 'unhide.failed', { error: error?.message || String(error) }), tone: 'error' })
    } finally {
      setUnhiding(false)
    }
  }, [archives, agent, words])

  if (!hasUi) return h('p', null, 'Needs Buzz 1.0.19 or newer.')
  return h(
    'div',
    { style: stack() },
    h(StatusHero, { described, read, now, words }),
    archived
      ? h(
          ui.SettingsGroup,
          null,
          h(ui.PreferenceRow, {
            title: t(words, 'id.hidden'),
            subtitle: t(words, 'id.hidden.detail'),
            tone: 'danger',
            trailing: h(ui.Button, { size: 'sm', loading: unhiding, onClick: () => void unhide() }, t(words, 'action.unhide')),
          }),
        )
      : null,
    h(
      ui.SettingsGroup,
      null,
      h(ui.PreferenceRow, {
        title: t(words, 'id.runsOn'),
        subtitle: profile ? t(words, 'id.runsOn.here', { slug: profile.slug }) : t(words, 'id.runsOn.elsewhere'),
      }),
      h(ui.PreferenceRow, {
        title: t(words, 'id.agent'),
        subtitle: h('code', null, `${short(agent.pubkey)}…`),
        trailing: h(CopyButton, { text: agent.pubkey, label: t(words, 'action.copy') }),
      }),
      h(ui.PreferenceRow, {
        title: t(words, 'id.owner'),
        subtitle: agent.owner === relay.viewer ? t(words, 'id.you') : h('code', null, `${short(agent.owner)}…`),
      }),
      h(ui.PreferenceRow, { title: t(words, 'id.community'), subtitle: hostOf(agent.relay) }),
    ),
    h(
      ui.SettingsGroup,
      null,
      h(ui.PreferenceRow, {
        title: t(words, 'id.listed'),
        subtitle: t(words, 'id.listed.detail'),
        trailing: h(ui.Button, { size: 'sm', onClick: () => void openRestore() }, t(words, 'action.restore')),
      }),
    ),
    h(
      'div',
      { style: stack('var(--space-1)') },
      h('strong', null, t(words, 'id.notes')),
      h('p', { style: { margin: 0, color: 'var(--text-secondary)' } }, t(words, 'id.note.delete')),
      h('p', { style: { margin: 0, color: 'var(--text-secondary)' } }, t(words, 'id.note.bestie')),
    ),
    dialog
      ? h(ListingDialog, {
          plan: dialog.plan,
          head: dialog.head,
          target,
          name: agent.name,
          onClose: () => setDialog(null),
          onDone: () => setDialog(null),
        })
      : null,
  )
}
