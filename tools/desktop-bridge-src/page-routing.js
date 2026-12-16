import { defaultRequest, ruleDeleteRequest, ruleRequest } from './act.js'
import { saveChange, useSaving } from './act-ui.js'
import { sentences, short, t } from './format.js'
import { h, ui, useLang } from './host.js'
import { channelName, channelsToAdd, pickerChoices, routingRows, targetText } from './routing.js'
import { Section, icon } from './ui-common.js'

// Which session each channel wakes: the rules in file order, then other
// channels. Every change saves at once, with an undo.

const RESUME_MODES = ['auto', 'ask', 'notify', 'off']
const trashIcon = () => icon(['M4 7h16', 'M10 11v6', 'M14 11v6', 'M6 7l1 13h10l1-13', 'M9 7V4h6v3'])
const mutedText = { color: 'var(--text-tertiary)' }
const chevronIcon = () => icon(['M7 10l5 5 5-5'])
// The host draws a labelled Menu trigger as a ghost button; the pill around it
// is what makes it read as a choice.
const pill = { display: 'inline-flex', borderRadius: 999, background: 'var(--surface-inset)' }

// A Menu, not a Popover: a pick applies at once (the toast can undo it), and
// Menu brings group headings, a second line per session, a submenu for older
// sessions, typeahead and keyboard handling from the host. A Popover would
// need a hand-built list and a confirm step for a single choice.
const SessionPicker = ({ words, choices, current, disabled, onPick }) => {
  const action = (choice) => ({ label: choice.label, description: choice.description, onSelect: () => onPick(choice.selector, choice.label) })
  const closed = [...choices.closed.map(action), ...(choices.older.length > 0 ? [{ kind: 'submenu', label: t(words, 'picker.older'), items: choices.older.map(action) }] : [])]
  const items = [
    { kind: 'group', label: t(words, 'picker.auto'), items: choices.auto.map(action) },
    ...(choices.open.length > 0 ? [{ kind: 'group', label: t(words, 'picker.open'), items: choices.open.map(action) }] : []),
    ...(closed.length > 0 ? [{ kind: 'group', label: t(words, 'picker.closed'), items: closed }] : []),
  ]
  return h('span', { style: pill }, h(ui.Menu, { label: current, icon: chevronIcon(), items, disabled, align: 'end' }))
}

const ResumeSelect = ({ words, rule, defaults, disabled, onChange }) =>
  h(ui.Select, {
    variant: 'compact',
    label: t(words, 'route.ifClosed'),
    value: rule.resume ?? 'default',
    disabled,
    onValueChange: (value) => onChange(value === 'default' ? null : value),
    options: [
      { value: 'default', label: t(words, 'mode.default', { mode: t(words, `mode.${defaults.mode}`) }) },
      ...RESUME_MODES.map((mode) => ({ value: mode, label: t(words, `mode.${mode}`) })),
    ],
  })

const RouteRow = ({ words, row, profile, choices, editable, saving, save }) => {
  const { kind, rule } = row
  const { slug, routing } = profile
  const defaults = routing.resume_defaults
  const name = kind === 'default' ? t(words, 'route.others') : kind === 'all' ? t(words, 'route.all') : channelName(words, rule)
  // Other channels never open a window: auto acts as notify there.
  const fallbackMode = defaults.mode === 'auto' ? 'notify' : defaults.mode
  const notes = [
    kind === 'default' ? t(words, 'route.others.detail') : null,
    kind === 'default' && defaults.mode === 'auto' ? t(words, 'route.fallbackClosed.note') : null,
    kind === 'all' ? t(words, 'route.all.detail') : null,
    rule.shadowed ? t(words, 'route.shadowed') : null,
    rule.from ? t(words, 'route.from', { who: short(rule.from) }) : null,
  ].filter(Boolean)
  const locked = saving || rule.shadowed
  const current = targetText(words, profile, rule.to, rule.picks)
  const pick = (selector, label) =>
    kind === 'default'
      ? save(defaultRequest(slug, routing.revision, selector), t(words, 'saved.default', { target: label }))
      : save(ruleRequest(slug, routing.revision, { ...rule, to: [selector] }), t(words, 'saved.rule', { channel: name, target: label }))
  const closing =
    kind === 'default'
      ? h('span', { style: mutedText }, t(words, 'route.fallbackClosed', { mode: t(words, `mode.${fallbackMode}`) }))
      : editable
        ? h(ResumeSelect, { words, rule, defaults, disabled: locked, onChange: (resume) => save(ruleRequest(slug, routing.revision, { ...rule, resume }), null) })
        : h('span', { style: mutedText }, rule.resume ? t(words, `mode.${rule.resume}`) : t(words, 'mode.default', { mode: t(words, `mode.${defaults.mode}`) }))
  return h(ui.PreferenceRow, {
    title: name,
    subtitle: notes.length > 0 ? sentences(words, notes) : undefined,
    trailing: h(
      'span',
      { style: { display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'flex-end', gap: 'var(--space-2)' } },
      editable ? h(SessionPicker, { words, choices, current, disabled: locked, onPick: pick }) : h('span', null, current),
      closing,
      editable && kind !== 'default'
        ? h(ui.IconButton, {
            icon: trashIcon(),
            'aria-label': t(words, 'route.remove', { channel: name }),
            title: t(words, 'route.remove', { channel: name }),
            disabled: locked,
            onClick: () => save(ruleDeleteRequest(slug, routing.revision, rule.channel), t(words, 'saved.removed', { channel: name })),
          })
        : null,
    ),
  })
}

export const RoutingCard = ({ profile, now, editable }) => {
  const words = useLang()
  const saving = useSaving(profile, 'routing')
  if (!profile.routing) return null
  const save = (request, message) => void saveChange({ profile, request, area: 'routing', message: message ?? undefined })
  const choices = pickerChoices(words, profile, now)
  const addable = channelsToAdd(profile)
  const { slug, routing } = profile
  return h(
    Section,
    { title: t(words, 'route.title'), detail: t(words, 'route.detail') },
    h(
      ui.SettingsGroup,
      null,
      ...routingRows(profile).map((row) => h(RouteRow, { key: row.key, words, row, profile, choices, editable, saving, save })),
    ),
    editable && addable.length > 0
      ? h(
          'div',
          null,
          h(ui.Menu, {
            label: t(words, 'route.add'),
            disabled: saving,
            items: addable.map((channel) => ({
              label: channel.name || short(channel.id),
              onSelect: () =>
                save(ruleRequest(slug, routing.revision, { channel: channel.id, to: [routing.default], resume: null, from: null }), t(words, 'saved.added', { channel: channel.name || short(channel.id) })),
            })),
          }),
        )
      : null,
  )
}
