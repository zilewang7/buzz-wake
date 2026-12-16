import { t } from './format.js'
import { worstLevel } from './health.js'
import { h, useLang, useSnapshot } from './host.js'
import { TONE_COLOR } from './ui-common.js'

// The dot on the sidebar's buzz-wake row: the worst level of any agent.
export const PageBadge = () => {
  const words = useLang()
  const level = worstLevel(useSnapshot().snapshot)
  if (!level) return null
  return h('span', {
    role: 'img',
    'aria-label': t(words, `badge.${level}`),
    title: t(words, `badge.${level}`),
    style: { display: 'inline-block', width: 8, height: 8, borderRadius: '50%', flex: 'none', background: TONE_COLOR[level] },
  })
}
