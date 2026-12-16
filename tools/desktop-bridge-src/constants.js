// buzz-wake for Buzz Desktop.
//
// Shows the agents buzz-wake runs in a terminal on the Agents page as hosted
// agents of type buzzwake.bridge/terminal, which Desktop never runs, renames
// or deletes, and manages them on the plugin's buzz-wake page. It reads
// buzz-wake's state with `buzzwake desktop snapshot` (a host command) and
// changes buzz-wake only through `buzzwake desktop act` (a host process).
//
// On the relay it writes only the owner's kind 30177 record, to list or
// unlist an agent, and the undo of the archive a Delete makes (kind 9036).

export const PLUGIN_ID = 'buzzwake.bridge'
export const TYPE_ID = 'terminal'
export const RUNTIME = `${PLUGIN_ID}/${TYPE_ID}`
export const CONFIRM_DELAY_MS = 2000
// Desktop's Delete archives an agent seconds before it asks us to remove it.
export const ARCHIVE_UNDO_WINDOW_S = 120
export const WAIT_MS = 30_000
export const POLL_MS = 10_000
// Read less often while Buzz is hidden; still often enough to notify.
export const HIDDEN_POLL_MS = 60_000
// Problem alerts start watching this long after load, so loading runs no command.
export const WATCH_DELAY_MS = 10_000
export const TOUR_DELAY_MS = 20_000
export const LANG_KEY = 'buzzwake.bridge/lang'
export const TOUR_KEY = 'buzzwake.bridge/listing-intro'
export const SETTINGS_CARD = 'setup'
export const AGENTS_PAGE = { version: 1, kind: 'plugin', pluginId: 'buzz.agents', pageId: 'agents' }
export const HEX64 = /^[0-9a-f]{64}$/
// Desktop drops these when it rewrites a record (relay-removal.ts
// publishAgentRecord); the outbox adds a fresh client-id to every send.
export const REPLACED_TAGS = new Set(['d', 'runtime', 'client-id'])
