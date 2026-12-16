import { homedir } from 'node:os'
import { join } from 'node:path'

// Runtime state lives outside ~/.buzz so Buzz Desktop's nest migrations
// can never clobber it. Override with BUZZWAKE_HOME.
export const WAKE_HOME = process.env.BUZZWAKE_HOME || join(homedir(), '.buzz-wake')

export const paths = {
  home: WAKE_HOME,
  env: join(WAKE_HOME, 'env'),
  routes: join(WAKE_HOME, 'routes.json'),
  state: join(WAKE_HOME, 'state.json'),
  install: join(WAKE_HOME, 'install.json'),
  cursor: join(WAKE_HOME, 'cursor'),
  sessionsDir: join(WAKE_HOME, 'sessions'),
  logsDir: join(WAKE_HOME, 'logs'),
  resumeLog: join(WAKE_HOME, 'resume-log.jsonl'),
  rawLog: join(WAKE_HOME, 'logs', 'acp-raw.jsonl'),
  routerLog: join(WAKE_HOME, 'logs', 'router.log'),
  locksDir: join(WAKE_HOME, 'locks'),
  reactionsState: join(WAKE_HOME, 'reactions.json'),
  // One empty file per event id that an intake has claimed (lib/claim.mjs).
  claimsDir: join(WAKE_HOME, 'seen'),
  // The reconciliation poll's cursors and bookkeeping (lib/mention-poll.mjs).
  mentionPollState: join(WAKE_HOME, 'mention-poll.json'),
  // `buzz` and git-credential-nostr wrappers on a session's PATH
  // (lib/session-identity.mjs).
  binDir: join(WAKE_HOME, 'bin'),
  // Where this profile's credential provider listens and its token, while it
  // runs (lib/provider.mjs); read by lib/cli-env.mjs and the bin/buzz wrapper.
  providerEnv: join(WAKE_HOME, 'provider.env'),
  // The provider's own relay subscription: watermarks,
  // outage windows and live status; its log; the shadow run's record.
  subscribeState: join(WAKE_HOME, 'subscribe.json'),
  subscriberLog: join(WAKE_HOME, 'logs', 'subscriber.log'),
  subscribeShadowLog: join(WAKE_HOME, 'logs', 'subscribe-shadow.jsonl'),
  subscriberCrashes: join(WAKE_HOME, 'subscriber-crashes.json'),
  // Receipts (👀 and typing): hooks drop what they handed to Claude in inbox/
  // and the end of each turn in idle/; the provider keeps receipts.json.
  receiptsInbox: join(WAKE_HOME, 'receipts', 'inbox'),
  receiptsIdle: join(WAKE_HOME, 'receipts', 'idle'),
  receiptsState: join(WAKE_HOME, 'receipts', 'receipts.json'),
  // The Desktop snapshot's cache of each transcript's latest prompt (lib/last-prompt.mjs).
  lastPromptCache: join(WAKE_HOME, 'cache', 'last-prompt.json'),

  sessionDir: (id) => join(WAKE_HOME, 'sessions', id),
  sessionMeta: (id) => join(WAKE_HOME, 'sessions', id, 'meta.json'),
  sessionPending: (id) => join(WAKE_HOME, 'sessions', id, 'pending'),
  // Reactions on our own messages (lib/acks.mjs). A directory of their own, not
  // a flag inside pending/: a watcher only ever looks at pending/, so these can
  // never wake anyone — including watchers still running code from before acks.
  sessionAcks: (id) => join(WAKE_HOME, 'sessions', id, 'acks'),
  sessionConsumed: (id) => join(WAKE_HOME, 'sessions', id, 'consumed'),
  // Touched by the UserPromptSubmit hook, removed when the watcher re-arms at
  // Stop. Its mtime is the whole payload — a marker file rather than a meta
  // field because the hook must write it in bash, and because meta is
  // read-modify-write JSON that the watcher rewrites concurrently.
  sessionTurnActive: (id) => join(WAKE_HOME, 'sessions', id, 'turn-active'),
  sessionResumePrompt: (id) => join(WAKE_HOME, 'sessions', id, 'resume-prompt.txt'),
}

export const claudeProjectsDir = join(homedir(), '.claude', 'projects')
export const claudeSettings = join(homedir(), '.claude', 'settings.json')
export const warpLaunchDir = join(homedir(), '.warp', 'launch_configurations')
