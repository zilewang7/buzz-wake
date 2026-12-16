import { accessRequest } from './act.js'
import { saveChange, useSaving } from './act-ui.js'
import { sentences, t } from './format.js'
import { React, agentLabel, h, ui, useLang, useRelay } from './host.js'
import { pubkeyFrom, shortNpub } from './keys.js'
import { readNames } from './records.js'
import { Section, icon, stack } from './ui-common.js'

// Who can wake it: only you, you and your list, or anyone (after a
// confirmation), and the list itself. Names come from the community, read only.

const ACCESS_MODES = ['owner-only', 'allowlist', 'anyone']
const NAME_WAIT_MS = 5000
const removeIcon = () => icon(['M6 6l12 12', 'M18 6L6 18'])

// A name to save with someone new; null when the community doesn't say.
const lookUpName = async (session, pubkey) => {
  if (!session) return null
  try {
    return (await readNames(session, [pubkey], AbortSignal.timeout(NAME_WAIT_MS)))[pubkey]
  } catch {
    return null
  }
}

export const AccessCard = ({ profile, editable }) => {
  const words = useLang()
  const relay = useRelay()
  const saving = useSaving(profile, 'access')
  const [confirming, setConfirming] = React.useState(false)
  const [draft, setDraft] = React.useState('')
  const [error, setError] = React.useState('')
  const [adding, setAdding] = React.useState(false)
  const [found, setFound] = React.useState({})
  const unnamed = (profile.access?.peers ?? []).filter((peer) => !peer.name).map((peer) => peer.pubkey)
  const unnamedKey = unnamed.join(',')
  React.useEffect(() => {
    if (!relay.session || unnamed.length === 0) return undefined
    const controller = new AbortController()
    readNames(relay.session, unnamed, controller.signal).then((names) => setFound((known) => ({ ...known, ...names })), () => {})
    return () => controller.abort()
    // `unnamedKey` stands for `unnamed`, which is new on every snapshot read.
  }, [relay.session, unnamedKey])

  const access = profile.access
  if (!access) return null
  const mode = access.respond_to ?? access.effective
  const nameOf = (peer) => peer.name || found[peer.pubkey] || shortNpub(peer.pubkey)
  const save = (change, message) =>
    void saveChange({ profile, request: accessRequest(profile.slug, access.revision, { respond_to: mode, peers: access.peers, ...change }), area: 'access', message })
  const choose = (next) => {
    if (next === mode) return
    if (next === 'anyone') setConfirming(true)
    else save({ respond_to: next }, t(words, 'saved.access.mode', { mode: t(words, `access.${next}`) }))
  }
  const add = async () => {
    const pubkey = pubkeyFrom(draft)
    if (!pubkey) return setError(t(words, 'access.add.invalid'))
    if (access.peers.some((peer) => peer.pubkey === pubkey)) return setError(t(words, 'access.add.exists'))
    setError('')
    setAdding(true)
    const name = await lookUpName(relay.session, pubkey)
    setAdding(false)
    setDraft('')
    save({ peers: [...access.peers, { pubkey, name }] }, t(words, 'saved.access.added', { name: name || shortNpub(pubkey) }))
  }

  const notes = [t(words, `access.${mode}.detail`), mode === 'allowlist' && access.peers.length === 0 ? t(words, 'access.emptyList') : null].filter(Boolean)
  return h(
    Section,
    { title: t(words, 'access.title'), detail: t(words, 'access.detail') },
    h(
      'div',
      { style: stack('var(--space-1)') },
      editable
        ? h(ui.Tabs, {
            variant: 'segmented',
            label: t(words, 'access.title'),
            value: mode,
            onValueChange: choose,
            items: ACCESS_MODES.map((value) => ({ value, label: t(words, `access.${value}`), disabled: saving })),
          })
        : h('strong', null, t(words, `access.${mode}`)),
      h('span', { style: { color: 'var(--text-secondary)' } }, sentences(words, notes)),
    ),
    mode === 'allowlist'
      ? h(
          ui.SettingsGroup,
          null,
          ...(access.peers.length === 0 ? [h(ui.PreferenceRow, { key: 'none', title: t(words, 'access.peers.none') })] : []),
          ...access.peers.map((peer) =>
            h(ui.PreferenceRow, {
              key: peer.pubkey,
              title: nameOf(peer),
              subtitle: shortNpub(peer.pubkey),
              trailing: editable
                ? h(ui.IconButton, {
                    icon: removeIcon(),
                    'aria-label': t(words, 'access.remove', { name: nameOf(peer) }),
                    title: t(words, 'access.remove', { name: nameOf(peer) }),
                    disabled: saving,
                    onClick: () =>
                      save({ peers: access.peers.filter((other) => other.pubkey !== peer.pubkey) }, t(words, 'saved.access.removed', { name: nameOf(peer) })),
                  })
                : null,
            }),
          ),
        )
      : null,
    mode === 'allowlist' && editable
      ? h(
          'form',
          {
            style: { display: 'flex', alignItems: 'flex-end', gap: 'var(--space-2)' },
            onSubmit: (event) => {
              event.preventDefault()
              void add()
            },
          },
          h(
            'div',
            { style: { flex: '1 1 auto', minWidth: 0 } },
            h(ui.Field, { label: t(words, 'access.add.label'), error: error || undefined }, h(ui.Input, { value: draft, onValueChange: setDraft, placeholder: t(words, 'access.add.placeholder'), disabled: adding || saving })),
          ),
          h(ui.Button, { type: 'submit', loading: adding, disabled: saving || !draft.trim() }, t(words, 'access.add.go')),
        )
      : null,
    confirming
      ? h(ui.AlertDialog, {
          open: true,
          onOpenChange: setConfirming,
          title: t(words, 'access.confirm.title'),
          description: t(words, 'access.confirm.body', { name: agentLabel(profile) }),
          actions: [
            h(ui.Button, { key: 'cancel', onClick: () => setConfirming(false) }, t(words, 'action.cancel')),
            h(
              ui.Button,
              {
                key: 'go',
                variant: 'destructive',
                onClick: () => {
                  setConfirming(false)
                  save({ respond_to: 'anyone' }, t(words, 'saved.access.mode', { mode: t(words, 'access.anyone') }))
                },
              },
              t(words, 'access.confirm.go'),
            ),
          ],
        })
      : null,
  )
}
