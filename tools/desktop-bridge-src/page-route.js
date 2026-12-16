import { HEX64, PLUGIN_ID } from './constants.js'

// The buzz-wake page and the links into it: `route.params.agent` picks the
// agent it opens on.

export const PAGE_ID = 'manager'

// A terminal glyph, one colour, so Desktop tints it like its own icons.
export const PAGE_ICON = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M7.5 10l3 2.5-3 2.5"/><path d="M13 15h4"/></svg>',
)}`

export const validateRoute = (params) =>
  Boolean(params) && typeof params === 'object' && !Array.isArray(params) && Object.keys(params).length === 1 && HEX64.test(params.agent ?? '')

export const pageTarget = (agent) => ({
  version: 1,
  kind: 'page',
  pluginId: PLUGIN_ID,
  pageId: PAGE_ID,
  ...(agent ? { route: { version: 1, params: { agent } } } : {}),
})

// The agent a visit asks for, or null.
export const routedAgent = (navigation) => {
  const params = navigation?.target?.route?.params
  return validateRoute(params) ? params.agent : null
}
