import { quietHoursText, resumeRequest } from './act.js'
import { saveChange, useSaving } from './act-ui.js'
import { span, t } from './format.js'
import { h, ui, useLang } from './host.js'
import { Section } from './ui-common.js'

// What happens when the session a mention wakes is closed: the default
// mode, the terminal, and quiet hours. The limits only show.

const CLOSED_MODES = ['auto', 'ask', 'notify', 'off']
const TERMINALS = ['warp', 'terminal.app']
const QUIET_DEFAULT = '22:00-08:00'
const HOURS = Array.from({ length: 24 }, (_, hour) => `${String(hour).padStart(2, '0')}:00`)

// Quiet hours pick whole hours from a Select, not a native time input: the
// host's Select looks and works like every other control here, while a
// native <input type="time"> in Desktop's WebKit is unstyled and unchecked.
// A time already set off the hour stays as an option, so it isn't lost.
export const hourOptions = (current) =>
  [...new Set([...HOURS, ...(current ? [current] : [])])].sort().map((value) => ({ value, label: value }))

// The terminals offered: Warp and Terminal; a custom command only when it's
// already set, since it is written in a terminal.
export const terminalOptions = (words, current) =>
  [...TERMINALS, ...(TERMINALS.includes(current) ? [] : [current])].map((value) => ({
    value,
    label: t(words, `terminal.${value}`) === `terminal.${value}` ? value : t(words, `terminal.${value}`),
    disabled: !TERMINALS.includes(value),
  }))

export const ResumeCard = ({ profile, editable }) => {
  const words = useLang()
  // Same file and revision as the routing rules, so they save one at a time.
  const saving = useSaving(profile, 'routing')
  const defaults = profile.routing?.resume_defaults
  if (!defaults) return null
  const quiet = quietHoursText(defaults.quiet_hours)
  const [from, until] = quiet ? quiet.split('-') : [null, null]
  const save = (change) => void saveChange({ profile, request: resumeRequest(profile.slug, profile.routing.revision, change), area: 'routing' })
  const limits = h(ui.PreferenceRow, {
    title: t(words, 'resume.limits'),
    subtitle: t(words, 'resume.limits.detail', { max: defaults.max_windows_per_hour, cooldown: span(words, defaults.cooldown_seconds) }),
  })
  if (!editable)
    return h(
      Section,
      { title: t(words, 'resume.title'), detail: t(words, 'resume.detail') },
      h(
        ui.SettingsGroup,
        null,
        h(ui.PreferenceRow, { title: t(words, 'resume.mode'), subtitle: t(words, `mode.${defaults.mode}`) }),
        h(ui.PreferenceRow, { title: t(words, 'resume.terminal'), subtitle: terminalOptions(words, defaults.terminal).find((option) => option.value === defaults.terminal)?.label }),
        h(ui.PreferenceRow, { title: t(words, 'resume.quiet'), subtitle: quiet ? `${from}–${until}` : t(words, 'resume.quiet.off') }),
        limits,
      ),
    )
  return h(
    Section,
    { title: t(words, 'resume.title'), detail: t(words, 'resume.detail') },
    h(
      ui.SettingsGroup,
      null,
      h(ui.Select, {
        variant: 'preference',
        label: t(words, 'resume.mode'),
        value: defaults.mode,
        disabled: saving,
        onValueChange: (mode) => save({ mode }),
        options: CLOSED_MODES.map((mode) => ({ value: mode, label: t(words, `mode.${mode}`) })),
      }),
      h(ui.Select, {
        variant: 'preference',
        label: t(words, 'resume.terminal'),
        description: t(words, 'resume.terminal.detail'),
        value: defaults.terminal,
        disabled: saving,
        onValueChange: (terminal) => save({ terminal }),
        options: terminalOptions(words, defaults.terminal),
      }),
      h(ui.SwitchPreferenceRow, {
        label: t(words, 'resume.quiet'),
        description: t(words, 'resume.quiet.detail'),
        checked: Boolean(quiet),
        disabled: saving,
        onCheckedChange: (on) => save({ quiet_hours: on ? QUIET_DEFAULT : null }),
      }),
      h(
        ui.SettingsGroupExpand,
        { open: Boolean(quiet) },
        h(ui.PreferenceRow, {
          title: t(words, 'resume.quiet.hours'),
          trailing: quiet
            ? h(
                'span',
                { style: { display: 'inline-flex', alignItems: 'center', gap: 'var(--space-2)' } },
                h(ui.Select, { variant: 'compact', label: t(words, 'resume.quiet.from'), value: from, disabled: saving, onValueChange: (start) => save({ quiet_hours: `${start}-${until}` }), options: hourOptions(from) }),
                '–',
                h(ui.Select, { variant: 'compact', label: t(words, 'resume.quiet.to'), value: until, disabled: saving, onValueChange: (end) => save({ quiet_hours: `${from}-${end}` }), options: hourOptions(until) }),
              )
            : null,
        }),
      ),
      limits,
    ),
  )
}
