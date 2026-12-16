import { t } from './format.js'
import { ctx, h, hasUi, language, ui, useChoice, useLang } from './host.js'
import { pageTarget } from './page-route.js'
import { stack } from './ui-common.js'

// Settings gives a plain h2 no host styling, so the title is set in the
// same core tokens as the host's own Settings pages.
const headerStyle = { paddingInline: 'calc(var(--space-4) + 1px)', marginBlockEnd: 'var(--space-8)' }
const titleStyle = {
  margin: 0,
  fontSize: 'var(--text-heading)',
  lineHeight: 'var(--text-heading--line-height)',
  letterSpacing: 'var(--text-heading--letter-spacing)',
  fontWeight: 'var(--text-heading--font-weight)',
}
const introStyle = {
  margin: 'var(--space-2) 0 0',
  fontSize: 'var(--text-caption)',
  lineHeight: 'var(--text-caption--line-height)',
  letterSpacing: 'var(--text-caption--letter-spacing)',
  color: 'var(--text-subtle)',
}

// Settings → Plugins → buzz-wake: preferences only. Everything about the
// agents themselves is on the buzz-wake page.
export const SettingsCard = () => {
  const words = useLang()
  const choice = useChoice()
  if (!hasUi) return h('p', null, 'Needs Buzz 1.0.19 or newer.')
  return h(
    'section',
    { 'aria-labelledby': 'buzzwake-settings-title' },
    h('div', { style: headerStyle }, h('h2', { id: 'buzzwake-settings-title', style: titleStyle }, 'buzz-wake'), h('p', { style: introStyle }, t(words, 'card.intro'))),
    h(
      'div',
      { style: stack() },
      h(
        ui.SettingsGroup,
        null,
        h(ui.PreferenceRow, {
          title: 'buzz-wake',
          subtitle: t(words, 'card.open.detail'),
          trailing: h(ui.Button, { size: 'sm', variant: 'prominent', onClick: () => void ctx.navigation.open(pageTarget()) }, t(words, 'action.open')),
        }),
      ),
      h(
        ui.SettingsGroup,
        null,
        h(ui.Select, {
          variant: 'preference',
          label: t(words, 'card.language'),
          description: t(words, 'card.language.note'),
          value: choice,
          onValueChange: language.set,
          options: [
            { value: 'auto', label: t(words, 'card.language.auto') },
            { value: 'en', label: 'English' },
            { value: 'zh', label: '中文' },
          ],
        }),
        h(ui.PreferenceRow, { title: t(words, 'card.notify'), subtitle: t(words, 'card.notify.detail') }),
      ),
    ),
  )
}
