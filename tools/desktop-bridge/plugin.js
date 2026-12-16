// Built by tools/desktop-bridge-src/build.mjs from the files there. Edit those, then rebuild.

// ---------------------------------------------------------------- constants.js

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

const PLUGIN_ID = 'buzzwake.bridge'
const TYPE_ID = 'terminal'
const RUNTIME = `${PLUGIN_ID}/${TYPE_ID}`
const CONFIRM_DELAY_MS = 2000
// Desktop's Delete archives an agent seconds before it asks us to remove it.
const ARCHIVE_UNDO_WINDOW_S = 120
const WAIT_MS = 30_000
const POLL_MS = 10_000
// Read less often while Buzz is hidden; still often enough to notify.
const HIDDEN_POLL_MS = 60_000
// Problem alerts start watching this long after load, so loading runs no command.
const WATCH_DELAY_MS = 10_000
const TOUR_DELAY_MS = 20_000
const LANG_KEY = 'buzzwake.bridge/lang'
const TOUR_KEY = 'buzzwake.bridge/listing-intro'
const SETTINGS_CARD = 'setup'
const AGENTS_PAGE = { version: 1, kind: 'plugin', pluginId: 'buzz.agents', pageId: 'agents' }
const HEX64 = /^[0-9a-f]{64}$/
// Desktop drops these when it rewrites a record (relay-removal.ts
// publishAgentRecord); the outbox adds a fresh client-id to every send.
const REPLACED_TAGS = new Set(['d', 'runtime', 'client-id'])

// ---------------------------------------------------------------- strings.js

// Every word the plugin shows, in English and Chinese, with the same keys
// and placeholders in both.

const STRINGS = {
  en: {
    'type.summary': 'Claude Code · Terminal',
    'status.unknown': 'Can’t read buzz-wake',
    'status.unknown.detail': 'The buzzwake command on this Mac didn’t answer. Run buzzwake doctor in a terminal.',
    'status.elsewhere': 'Not on this Mac',
    'status.elsewhere.detail': 'buzz-wake on this Mac doesn’t run this agent. It may run on another computer.',
    'status.down': 'buzz-wake isn’t running',
    'status.down.detail': 'Mentions wait until it’s back. Run buzzwake restart in a terminal.',
    'status.broken': 'Live delivery stopped',
    'status.broken.detail': 'Mentions still arrive by catch-up, about every 3 minutes.',
    'status.connecting': 'Reconnecting',
    'status.connecting.detail': 'Mentions sent meanwhile arrive once it’s back.',
    'status.partial': 'Partly connected',
    'status.partial.detail': '{live} of {members} channels live; the rest catch up about every 3 minutes.',
    'status.working': 'Working · {time}',
    'status.working.detail': 'Session {session} in {cwd}.',
    'status.online': 'Online',
    'status.online.detail': 'Mentions wake your terminal within seconds · {live}/{members} channels',
    'status.online-acp': 'Online',
    'status.online-acp.detail': 'Mentions arrive through buzz-acp within seconds.',
    'status.asOf': 'Last read {time}',
    'id.runsOn': 'Runs in',
    'id.runsOn.here': 'This Mac’s terminal · buzz-wake profile {slug}',
    'id.runsOn.elsewhere': 'Not on this Mac',
    'id.agent': 'Public key',
    'id.owner': 'Owner',
    'id.you': 'You',
    'id.community': 'Community',
    'id.listed': 'On your Agents page',
    'id.listed.detail': 'Its agent record names buzz-wake as its runtime, so it shows here.',
    'id.hidden': 'Hidden in this community',
    'id.hidden.detail': 'Members can’t find or mention it. Desktop’s Delete does this before it asks buzz-wake.',
    'id.notes': 'Good to know',
    'id.note.delete': 'Desktop doesn’t run this agent and can’t delete it. Delete hides it in the community first, so don’t use it; Unlist takes it off this page.',
    'id.note.bestie': 'Don’t make it your bestie: every new Solo chat would wake your terminal.',
    'st.reconnects': '{n} reconnects in 24 h',
    'st.pending': '{n} waiting',
    'st.fa': 'NIP-FA sign-in',
    'st.version': 'buzz-wake {commit} · read {ago}',
    'warn.provider-down': 'buzz-wake’s provider isn’t running',
    'warn.provider-outdated': 'buzz-wake is running older code',
    'warn.sidecar-down': 'buzz-wake’s listener isn’t running',
    'warn.subscription-auth-rejected': 'The community rejected the subscription',
    'warn.subscription-crash-breaker': 'The subscription kept crashing and is paused',
    'warn.subscription-load-failed': 'The subscription couldn’t start',
    'warn.subscription-policy': 'The community refused part of the subscription',
    'warn.fa-login': 'NIP-FA needs you to sign in again',
    'warn.fa-expiring': 'NIP-FA authorization expires soon and renewing failed',
    'warn.label-unclaimed': 'No session holds label {label} for {channel}',
    'warn.pending-stuck': '{count} mentions have waited over 10 minutes',
    'warn.backfill-failing': 'Catch-up is failing',
    'action.refresh': 'Refresh',
    'action.copy': 'Copy',
    'action.copied': 'Copied',
    'action.list': 'List…',
    'action.restore': 'Unlist…',
    'action.create': 'Create record…',
    'action.view': 'View',
    'action.unhide': 'Unhide',
    'action.retry': 'Try again',
    'action.cancel': 'Cancel',
    'card.intro': 'Lets Claude Code in your terminal answer your agents’ mentions. Each agent’s health, the session it wakes and fixes for problems are on the buzz-wake page. This card holds the plugin’s own preferences.',
    'card.loading': 'Reading buzz-wake…',
    'card.none': 'No buzz-wake agents on this Mac',
    'card.none.detail': 'Set up an agent with buzz-wake’s ./install.sh, then come back.',
    'card.noCli': 'buzz-wake isn’t answering',
    'card.noCli.detail': 'Buzz reads its status with buzzwake desktop snapshot. Check that buzz-wake is installed (~/.local/bin/buzzwake) and not older than this plugin, then try again.',
    'card.language': 'Language',
    'card.language.auto': 'Follow system',
    'card.language.note': 'Tab names follow after you reload Buzz.',
    'list.listed': 'On your Agents page',
    'list.unlisted': 'Not on your Agents page yet',
    'list.missing': 'No agent record yet',
    'list.checking': 'Checking its record…',
    'list.readFailed': 'Couldn’t read its record: {error}',
    'reason.no-profile': 'It hasn’t published a profile yet.',
    'reason.not-attested': 'Its profile doesn’t name you as its owner.',
    'reason.no-name': 'Its profile has no name.',
    'reason.unreadable': 'Its record can’t be read, so it’s left alone.',
    'reason.other-runtime': 'Desktop runs it ({runtime}), so it’s left alone.',
    'refuse.offline': 'Not connected to the community yet.',
    'refuse.noOwner': 'buzz-wake doesn’t know its owner.',
    'refuse.viewer': 'Signed in as {who}, not its owner.',
    'refuse.community': 'This is {host}; it belongs to {want}.',
    'dialog.list.title': 'List {name} on your Agents page?',
    'dialog.list.body': 'You’ll republish {name}’s agent record with one tag added. It then shows on your Agents page like a native agent. Desktop won’t run or delete it, and you can undo this anytime.',
    'dialog.restore.title': 'Take {name} off your Agents page?',
    'dialog.restore.body': 'You’ll republish its record without that tag. buzz-wake keeps answering its mentions, but Buzz may offer to import it again when you mention it: choose Just send.',
    'dialog.create.title': 'Create an Agents page record for {name}?',
    'dialog.create.body': 'You’ll publish a new agent record for it, written the way Desktop writes one. It then shows on your Agents page, and you can take it off anytime.',
    'dialog.changes': 'What changes',
    'dialog.add.runtime': 'Adds runtime = {runtime}',
    'dialog.drop.runtime': 'Removes runtime = {runtime}',
    'dialog.content.same': 'Content stays the same ({bytes} bytes)',
    'dialog.content.defaults': 'Content gains the parallelism and respond_to defaults Desktop needs',
    'dialog.content.new': 'A new record named {name}',
    'dialog.name': 'Name on the Agents page',
    'dialog.event': 'Full event',
    'dialog.confirm.list': 'List',
    'dialog.confirm.restore': 'Unlist',
    'dialog.confirm.create': 'Create',
    'dialog.wait': '{label} ({n})',
    'dialog.phase.sending': 'Signing and sending…',
    'dialog.phase.waiting': 'Waiting for the relay…',
    'dialog.phase.checking': 'Checking the relay’s copy…',
    'dialog.failed': 'Not written: {error}. The relay still has the old record.',
    'done.list': '{name} is listed. Press ⌘R to see it on the Agents page.',
    'done.restore': '{name} is unlisted. Press ⌘R to update the Agents page.',
    'done.create': '{name} has a record now. Press ⌘R to see it on the Agents page.',
    'done.cleanup': '(Couldn’t clear the local queue: {error})',
    'err.unsupported': 'This community can’t store agent records',
    'err.clock': 'The current record is dated ahead of this Mac’s clock; check the system time',
    'err.timeout': 'Timed out, or the connection changed',
    'err.unconfirmed': 'The relay didn’t confirm it ({state})',
    'err.unchanged': 'The relay’s record didn’t change',
    'err.verify': 'Couldn’t check the relay: {error}',
    'err.connection': 'The connection changed; try again',
    'unhide.done': '{name} is visible in the community again.',
    'unhide.failed': 'Couldn’t unhide it: {error}',
    'remote.create': 'buzz-wake agents are created in a terminal: run ./install.sh with a new BUZZWAKE_HOME (see the buzz-wake README), then list the agent on the buzz-wake page in the sidebar.',
    'remote.profile': '{name}’s name and picture are signed with its own key, which stays with buzz-wake in your terminal. Desktop can’t change them.',
    'remote.remove.base': 'buzz-wake runs it in your terminal, so Desktop can’t delete it',
    'remote.remove.undone': 'The buzz-wake plugin already undid the hiding, so it works as before',
    'remote.remove.kept': 'It was hidden before this Delete, so it stays hidden',
    'remote.remove.failed': 'The plugin couldn’t undo the hiding ({error}); use Unhide in its Identity tab',
    'remote.remove.tail': 'Don’t click Remove from Buzz anyway: that removes it from every channel. To take it off your Agents page, use Unlist in its Identity tab',
    'tour.title': '{name} isn’t on your Agents page yet',
    'tour.body': 'List it to see its live status there, like a native agent.',
    'tour.list': 'List…',
    'tour.later': 'Not now',
    'time.now': 'just now',
    'time.minAgo': '{n} min ago',
    'time.hAgo': '{n} h ago',
    'time.dAgo': '{n} d ago',
    'time.min': '{n} min',
    'time.h': '{n} h',
    'time.d': '{n} days',
    'page.intro': 'How Claude in your terminal hears its mentions, which session they wake, and what happens when that session is closed.',
    'page.agents': 'Agent',
    'page.readOnly': 'This buzz-wake is older than the plugin, so this page can only show settings. Update buzz-wake to change them here.',
    'page.unreadable': 'Couldn’t read this agent ({error}). Try Refresh.',
    'verdict.working': '{session} is handling a mention.',
    'problem.provider-down': 'Mentions wait until it’s back.',
    'problem.provider-outdated': 'A newer version is installed, but the background service still runs the old one. Restart to use it.',
    'problem.sidecar-down': 'Mentions wait until it’s back.',
    'problem.subscription-auth-rejected': 'Mentions still arrive by catch-up, about every 3 minutes.',
    'problem.subscription-crash-breaker': 'Mentions still arrive by catch-up, about every 3 minutes.',
    'problem.subscription-load-failed': 'Mentions still arrive by catch-up, about every 3 minutes.',
    'problem.subscription-policy': 'Those channels catch up about every 3 minutes instead.',
    'problem.fa-login': 'Sign in again so it can keep posting in communities that require NIP-FI.',
    'problem.fa-expiring': 'Sign in again before it runs out.',
    'problem.label-unclaimed': 'Mentions there wait until a session takes that name.',
    'problem.pending-stuck': 'Open the session they wait for, or choose another session for that channel.',
    'problem.backfill-failing': 'Missed mentions aren’t caught up until it works again.',
    'health.title': 'Health',
    'recv.ok': 'Receiving normally',
    'recv.acp': 'Receiving through buzz-acp',
    'recv.down': 'Not receiving',
    'recv.down.detail': 'The background service stopped; mentions wait until it’s back.',
    'recv.live': '{live}/{members} channels live.',
    'recv.outages': '{count} disconnects in 24 h, the longest {longest}.',
    'recv.outages.none': 'No disconnects in 24 h.',
    'recv.recovered': '{n} mentions sent meanwhile were caught up.',
    'svc.title': 'Background service',
    'svc.running': 'Running · version {commit}',
    'svc.stopped': 'Not running',
    'svc.outdated': 'Running older code · restart to use version {commit}',
    'svc.restart.note': 'While it restarts, for a few seconds, it can’t post in communities that require NIP-FI.',
    'fa.ok': '{grant} left, renews by itself. Sign-in lasts {session} more.',
    'fa.ok.noSession': '{grant} left, renews by itself.',
    'fa.expired': 'Expired. Sign in again.',
    'fa.none': 'Not signed in yet.',
    'fa.needsLogin': 'Needs you to sign in again.',
    'check.title': 'Checkup',
    'check.detail': 'Checks the install, sign-in, connection and sessions one by one.',
    'check.zhOnly': 'Checkup results are in Chinese for now.',
    'check.passed': '{n} checks passed',
    'check.show': 'Show',
    'check.hide': 'Hide',
    'sess.title': 'Sessions',
    'sess.detail': 'Open sessions and the ones used in the last 30 days, most recent first.',
    'sess.working': 'Working {time}',
    'sess.open': 'Open · used {ago}',
    'sess.closed': 'Closed · used {ago}',
    'sess.label': 'named {label}',
    'sess.prompt': '“{text}”',
    'sess.none': 'No sessions yet. Start Claude Code in a terminal.',
    'sess.more': 'Show all {n}',
    'sess.less': 'Show fewer',
    'sess.gone': '{n} sessions no longer exist',
    'sess.gone.detail': 'Claude Code no longer has them. Forgetting clears only buzz-wake’s records; any with waiting mentions are kept.',
    'list.title': 'Agents page',
    'tab.overview': 'Overview',
    'ov.doing': 'Right now',
    'ov.idle': 'Waiting for mentions',
    'ov.working': '{session} · working {time}',
    'card.notify': 'Problem alerts',
    'card.notify.detail': 'When an agent has had a problem for 2 minutes, buzz-wake sends a system notification. Turn it off in Settings → Notifications.',
    'card.open.detail': 'Each agent’s health, which session it wakes, and fixes for problems.',
    'action.open': 'Open buzz-wake',
    'action.manage': 'Manage in buzz-wake',
    'action.restart': 'Restart',
    'action.login': 'Sign in again…',
    'action.checkup': 'Run checkup',
    'action.forgetGone': 'Forget them',
    'action.fix': 'Fix',
    'action.undo': 'Undo',
    'step.running': 'Working…',
    'step.services.restart.restarting': 'Restarting…',
    'step.services.restart.waiting-provider': 'Waiting for the background service…',
    'step.services.restart.waiting-subscription': 'Waiting for live delivery to reconnect…',
    'step.access.put.restarting-sidecar': 'Restarting the listener…',
    'step.fa.login.opening-browser': 'Opening your browser…',
    'step.fa.login.waiting-browser': 'Finish signing in in your browser (up to 10 minutes). Reloading or quitting Buzz stops it.',
    'step.fa.login.issuing-grant': 'Issuing a new authorization…',
    'step.doctor.run.checking': 'Checking…',
    'done.services.restart': 'Running again.',
    'done.services.restart.stopped': 'Restarted, but it isn’t running yet.',
    'done.fa.login': 'Signed in. The authorization lasts {time}.',
    'done.sessions.forget_gone': 'Forgot {removed}; kept {skipped} that still have waiting mentions.',
    'done.doctor.run': '{ok} fine · {warn} to look at · {fail} failing',
    'done.generic': 'Done.',
    'save.done': 'Saved.',
    'save.undone': 'Put back.',
    'save.failed': 'Not saved: {error}',
    'acterr.cannot-start': 'Buzz couldn’t start buzzwake: {message}',
    'acterr.cancelled': 'Cancelled. Nothing changed.',
    'acterr.invalid': 'buzz-wake didn’t accept the request. Update buzz-wake and try again.',
    'acterr.no-result': 'buzzwake stopped without saying how it went (exit {exit}).',
    'acterr.bad-exit': 'buzzwake reported success but exited with {exit}.',
    'acterr.conflict': 'This changed somewhere else just now. The page shows the latest; try again.',
    'acterr.busy': 'buzz-wake is saving another change. Try again in a moment.',
    'acterr.not-found': 'That session no longer exists.',
    'acterr.live': 'That session is open. Close it first.',
    'acterr.has-pending': 'It still has {pending} waiting mentions.',
    'acterr.timeout': 'It didn’t finish in time.',
    'acterr.services.restart.timeout': 'It didn’t come back within 20 seconds.',
    'acterr.fa.login.timeout': 'Sign-in wasn’t finished within 10 minutes.',
    'acterr.owner-mismatch': 'That account isn’t its owner. Sign in as the owner.',
    'acterr.failed': 'It didn’t work. {message}',
    'acterr.unknown': 'It didn’t work ({code}).',
    'route.title': 'Which session each channel wakes',
    'route.detail': 'The first matching row wins. Changes apply to the next mention.',
    'route.others': 'Other channels',
    'route.others.detail': 'Any channel without its own row.',
    'route.all': 'All channels',
    'route.all.detail': 'Matches every channel, so rows below it are never used.',
    'route.shadowed': 'Never used: a row above always matches first.',
    'route.from': 'Only mentions from {who}.',
    'route.channel.unknown': 'Channel {id}',
    'route.ifClosed': 'If that session is closed',
    'route.fallbackClosed': 'If closed: {mode}',
    'route.fallbackClosed.note': 'Other channels never open a window, so they notify you instead.',
    'route.add': 'Add a channel…',
    'route.remove': 'Remove the row for {channel}',
    'target.newest': 'Most recently used session',
    'target.newest.now': 'Most recently used (now {session})',
    'target.newest.detail': 'Whichever session you used last, open ones first.',
    'target.all': 'Every open session',
    'target.none': 'No session (mentions wait)',
    'target.label': 'The session named {label}',
    'target.cwd': 'The session in {cwd}',
    'target.gone': 'A session that no longer exists',
    'target.now': 'Now: {session}',
    'picker.auto': 'Automatic',
    'picker.open': 'Open sessions',
    'picker.closed': 'Closed sessions',
    'picker.older': 'Older closed sessions',
    'mode.default': 'As set below ({mode})',
    'mode.auto': 'Open it in a terminal',
    'mode.ask': 'Ask me to open it',
    'mode.notify': 'Notify me',
    'mode.off': 'Wait until I open it',
    'saved.rule': '{channel} now wakes {target}.',
    'saved.default': 'Other channels now wake {target}.',
    'saved.added': 'Added {channel}. Choose which session it wakes.',
    'saved.removed': 'Removed {channel}; it now follows other channels.',
    'target.session': 'Session {id}, not used lately',
    'access.title': 'Who can wake it',
    'access.detail': 'Everyone’s mentions still show up in the channel; this decides whose wake your terminal.',
    'access.owner-only': 'Only me',
    'access.allowlist': 'Me and my list',
    'access.anyone': 'Anyone',
    'access.owner-only.detail': 'You and your own agents.',
    'access.allowlist.detail': 'You, your own agents and the people on your list.',
    'access.anyone.detail': 'Anyone in the community who mentions it.',
    'access.emptyList': 'Your list is empty, so for now only you can wake it.',
    'access.confirm.title': 'Let anyone wake your terminal?',
    'access.confirm.body': 'Anyone in the community who mentions {name} will set Claude on this Mac to work. This removes the only check on who can.',
    'access.confirm.go': 'Let anyone',
    'access.peers.none': 'No one on your list yet.',
    'access.add.label': 'Add someone by npub or public key',
    'access.add.placeholder': 'npub1…',
    'access.add.go': 'Add',
    'access.add.invalid': 'Paste an npub, or a public key of 64 hex characters.',
    'access.add.exists': 'They’re already on your list.',
    'access.remove': 'Remove {name}',
    'saved.access.mode': 'Who can wake it: {mode}.',
    'saved.access.added': 'Added {name} to your list.',
    'saved.access.removed': 'Removed {name} from your list.',
    'resume.title': 'When the session is closed',
    'resume.detail': 'What happens when the session a mention wakes isn’t open. A channel’s row above can choose differently.',
    'resume.mode': 'Do this',
    'resume.terminal': 'Open sessions in',
    'resume.terminal.detail': 'Used when it opens a session for you.',
    'terminal.warp': 'Warp',
    'terminal.terminal.app': 'Terminal',
    'terminal.custom': 'Your own command (change it in a terminal)',
    'resume.quiet': 'Quiet hours',
    'resume.quiet.detail': 'No windows open during these hours; you get a notification instead.',
    'resume.quiet.hours': 'Between',
    'resume.quiet.from': 'Quiet from',
    'resume.quiet.to': 'Quiet until',
    'resume.quiet.off': 'Off',
    'resume.limits': 'Limits',
    'resume.limits.detail': 'At most {max} windows an hour, and the same session at most once every {cooldown}.',
    'notify.category': 'buzz-wake problems',
    'notify.title': '{name}: {problem}',
    'notify.body': '{detail} Open buzz-wake to fix it.',
    'badge.bad': 'An agent has a problem',
    'badge.warn': 'An agent needs a look',
    'sep': '. ',
  },
  zh: {
    'type.summary': 'Claude Code · 终端',
    'status.unknown': '读不到 buzz-wake',
    'status.unknown.detail': '这台 Mac 上的 buzzwake 命令没有应答。在终端里跑 buzzwake doctor 看看。',
    'status.elsewhere': '不在这台 Mac 上',
    'status.elsewhere.detail': '这台 Mac 上的 buzz-wake 没有运行它，它可能在别的电脑上。',
    'status.down': 'buzz-wake 没在运行',
    'status.down.detail': '@ 会等它恢复后再送到。在终端里跑 buzzwake restart。',
    'status.broken': '实时接收停了',
    'status.broken.detail': '@ 仍会通过补拉送到，约 3 分钟一轮。',
    'status.connecting': '正在重连',
    'status.connecting.detail': '这段时间的 @ 会在恢复后补收。',
    'status.partial': '部分频道断开',
    'status.partial.detail': '{members} 个频道里 {live} 个在线，其余靠补拉，约 3 分钟一轮。',
    'status.working': '正在处理 · {time}',
    'status.working.detail': '{cwd} 里的会话 {session}。',
    'status.online': '在线',
    'status.online.detail': '@ 会在几秒内叫醒终端 · {live}/{members} 个频道',
    'status.online-acp': '在线',
    'status.online-acp.detail': '@ 经 buzz-acp 在几秒内送到。',
    'status.asOf': '{time}读取',
    'id.runsOn': '运行在',
    'id.runsOn.here': '这台 Mac 的终端 · buzz-wake profile {slug}',
    'id.runsOn.elsewhere': '不在这台 Mac 上',
    'id.agent': '公钥',
    'id.owner': 'Owner',
    'id.you': '你',
    'id.community': '社区',
    'id.listed': '已登记到 Agents 页',
    'id.listed.detail': '它的 agent 记录写明由 buzz-wake 运行，所以显示在这里。',
    'id.hidden': '在社区里被隐藏了',
    'id.hidden.detail': '成员找不到它，也 @ 不到它。点 Delete 时 Desktop 会先这样做，再来问 buzz-wake。',
    'id.notes': '注意',
    'id.note.delete': 'Desktop 不运行它，也删不掉它。Delete 会先把它在社区里隐藏起来，别用；想从这页拿掉，用「撤回登记」。',
    'id.note.bestie': '别设为 bestie：之后每个新的 Solo 对话都会叫醒终端。',
    'st.reconnects': '24 小时重连 {n} 次',
    'st.pending': '{n} 条待投递',
    'st.fa': 'NIP-FA 授权',
    'st.version': 'buzz-wake {commit} · {ago}读取',
    'warn.provider-down': 'buzz-wake 的 provider 没在运行',
    'warn.provider-outdated': 'buzz-wake 还在跑旧代码',
    'warn.sidecar-down': 'buzz-wake 的监听进程没在运行',
    'warn.subscription-auth-rejected': '社区拒绝了订阅',
    'warn.subscription-crash-breaker': '订阅反复崩溃，已暂停',
    'warn.subscription-load-failed': '订阅没能启动',
    'warn.subscription-policy': '社区拒绝了部分订阅',
    'warn.fa-login': 'NIP-FA 需要重新登录',
    'warn.fa-expiring': 'NIP-FA 授权快过期了，自动续办失败',
    'warn.label-unclaimed': '没有会话认领 {channel} 的 label {label}',
    'warn.pending-stuck': '有 {count} 条 @ 等了超过 10 分钟',
    'warn.backfill-failing': '补拉失败',
    'action.refresh': '刷新',
    'action.copy': '复制',
    'action.copied': '已复制',
    'action.list': '登记…',
    'action.restore': '撤回登记…',
    'action.create': '新建登记…',
    'action.view': '查看',
    'action.unhide': '撤销隐藏',
    'action.retry': '重试',
    'action.cancel': '取消',
    'card.intro': '让终端里的 Claude Code 接收并回复 agent 的 @。每个 agent 的状态、叫醒哪个会话和出问题时的修复，都在 buzz-wake 页面上；这里是插件本身的偏好。',
    'card.loading': '正在读取 buzz-wake…',
    'card.none': '这台 Mac 上没有 buzz-wake 的 agent',
    'card.none.detail': '先用 buzz-wake 的 ./install.sh 配好一个 agent，再回来。',
    'card.noCli': 'buzz-wake 没有应答',
    'card.noCli.detail': 'Buzz 用 buzzwake desktop snapshot 读取它的状态。确认装好了 buzz-wake（~/.local/bin/buzzwake 存在），而且版本不比这个插件旧，再重试。',
    'card.language': '语言',
    'card.language.auto': '跟随系统',
    'card.language.note': '标签名在重新载入 Buzz 后跟着变。',
    'list.listed': '已在 Agents 页',
    'list.unlisted': '还没登记到 Agents 页',
    'list.missing': '还没有 agent 记录',
    'list.checking': '正在读取它的记录…',
    'list.readFailed': '读取记录失败：{error}',
    'reason.no-profile': '它还没发布资料。',
    'reason.not-attested': '它的资料里没有你的授权。',
    'reason.no-name': '它的资料里没有名字。',
    'reason.unreadable': '它的记录读不懂，不动。',
    'reason.other-runtime': '它由 Desktop 运行（{runtime}），不动。',
    'refuse.offline': '还没连上社区。',
    'refuse.noOwner': 'buzz-wake 不知道它的 owner。',
    'refuse.viewer': '当前登录的是 {who}，不是它的 owner。',
    'refuse.community': '当前社区是 {host}，它属于 {want}。',
    'dialog.list.title': '把 {name} 登记到 Agents 页？',
    'dialog.list.body': '以你的身份重发 {name} 的 agent 记录，只加一个标签。之后它像原生 agent 一样出现在 Agents 页；Desktop 不会运行它，也删不掉它。随时可以撤回。',
    'dialog.restore.title': '把 {name} 从 Agents 页撤下？',
    'dialog.restore.body': '以你的身份重发这条记录，去掉那个标签。buzz-wake 照常回复它的 @，但你 @ 它时 Buzz 可能又会提示导入：选 Just send。',
    'dialog.create.title': '为 {name} 新建 Agents 页记录？',
    'dialog.create.body': '以你的身份为它发布一条新的 agent 记录，写法和 Desktop 自己的一样。之后它出现在 Agents 页，随时可以撤下。',
    'dialog.changes': '会改什么',
    'dialog.add.runtime': '加上 runtime = {runtime}',
    'dialog.drop.runtime': '去掉 runtime = {runtime}',
    'dialog.content.same': '内容不变（{bytes} 字节）',
    'dialog.content.defaults': '内容补上 Desktop 要求的 parallelism 和 respond_to 默认值',
    'dialog.content.new': '新记录，名字是 {name}',
    'dialog.name': 'Agents 页上的名字',
    'dialog.event': '完整事件',
    'dialog.confirm.list': '登记',
    'dialog.confirm.restore': '撤回',
    'dialog.confirm.create': '新建',
    'dialog.wait': '{label}（{n}）',
    'dialog.phase.sending': '签名并发送…',
    'dialog.phase.waiting': '等 relay 确认…',
    'dialog.phase.checking': '回读核对…',
    'dialog.failed': '没有写成：{error}。relay 上仍是原来的记录。',
    'done.list': '{name} 已登记。按 ⌘R 刷新后在 Agents 页可见。',
    'done.restore': '{name} 已撤回。按 ⌘R 刷新 Agents 页。',
    'done.create': '{name} 的记录已新建。按 ⌘R 刷新后在 Agents 页可见。',
    'done.cleanup': '（本地队列清理失败：{error}）',
    'err.unsupported': '这个社区不支持写 agent 记录',
    'err.clock': '现有记录的时间比本机钟晚，先检查系统时间',
    'err.timeout': '等待超时，或连接变了',
    'err.unconfirmed': 'relay 没有确认（{state}）',
    'err.unchanged': 'relay 上的记录没有变',
    'err.verify': '核对失败：{error}',
    'err.connection': '连接变了，再试一次',
    'unhide.done': '{name} 在社区里重新可见了。',
    'unhide.failed': '撤销隐藏失败：{error}',
    'remote.create': 'buzz-wake 的 agent 要在终端里新建：用新的 BUZZWAKE_HOME 跑 ./install.sh（见 buzz-wake 的 README），再到侧栏的 buzz-wake 页面登记。',
    'remote.profile': '{name} 的名字和头像要用它自己的私钥签名，私钥在终端的 buzz-wake 那边，Desktop 改不了。',
    'remote.remove.base': '它由你终端里的 buzz-wake 运行，Desktop 删不掉',
    'remote.remove.undone': 'buzz-wake 插件已撤销刚才的隐藏，它照常可用',
    'remote.remove.kept': '它在这次 Delete 之前就是隐藏的，保持不变',
    'remote.remove.failed': '插件没能撤销隐藏（{error}），请在它的 Identity 页点「撤销隐藏」',
    'remote.remove.tail': '别点 Remove from Buzz anyway：那会把它移出所有频道。想从 Agents 页拿掉，用它 Identity 页的「撤回登记」',
    'tour.title': '{name} 还没出现在 Agents 页',
    'tour.body': '登记后就能在那里像原生 agent 一样查看它的实时状态。',
    'tour.list': '去登记',
    'tour.later': '以后再说',
    'time.now': '刚刚',
    'time.minAgo': '{n} 分钟前',
    'time.hAgo': '{n} 小时前',
    'time.dAgo': '{n} 天前',
    'time.min': '{n} 分钟',
    'time.h': '{n} 小时',
    'time.d': '{n} 天',
    'page.intro': '终端里的 Claude 怎样收到 @、叫醒哪个会话、会话关着时怎么办。',
    'page.agents': 'Agent',
    'page.readOnly': '这台 Mac 上的 buzz-wake 比插件旧，这页只能看。更新 buzz-wake 后就能在这里修改。',
    'page.unreadable': '读不到这个 agent（{error}），点刷新再试。',
    'verdict.working': '{session} 正在处理一条 @。',
    'problem.provider-down': '@ 会等它恢复后再送到。',
    'problem.provider-outdated': '新版本已经装好，后台服务还在跑旧的。重启后生效。',
    'problem.sidecar-down': '@ 会等它恢复后再送到。',
    'problem.subscription-auth-rejected': '@ 仍会通过补拉送到，约 3 分钟一轮。',
    'problem.subscription-crash-breaker': '@ 仍会通过补拉送到，约 3 分钟一轮。',
    'problem.subscription-load-failed': '@ 仍会通过补拉送到，约 3 分钟一轮。',
    'problem.subscription-policy': '这些频道改为约 3 分钟补拉一轮。',
    'problem.fa-login': '重新登录后，它才能继续在要求 NIP-FI 的社区里发消息。',
    'problem.fa-expiring': '在过期前重新登录。',
    'problem.label-unclaimed': '那里的 @ 会等着，直到有会话用上这个名字。',
    'problem.pending-stuck': '打开它们在等的会话，或者给那个频道换一个会话。',
    'problem.backfill-failing': '恢复之前，漏掉的 @ 补不回来。',
    'health.title': '健康',
    'recv.ok': '收消息正常',
    'recv.acp': '经 buzz-acp 收消息',
    'recv.down': '收不到消息',
    'recv.down.detail': '后台服务停了，@ 会等它恢复后再送到。',
    'recv.live': '{live}/{members} 个频道在线。',
    'recv.outages': '24 小时断开 {count} 次，最长 {longest}。',
    'recv.outages.none': '24 小时内没断过。',
    'recv.recovered': '期间的 {n} 条 @ 已补收。',
    'svc.title': '后台服务',
    'svc.running': '在运行 · 版本 {commit}',
    'svc.stopped': '没在运行',
    'svc.outdated': '在跑旧代码 · 重启后用上 {commit}',
    'svc.restart.note': '重启的几秒里，它在要求 NIP-FI 的社区里发不了消息。',
    'fa.ok': '还剩 {grant}，会自动续办。登录还剩 {session}。',
    'fa.ok.noSession': '还剩 {grant}，会自动续办。',
    'fa.expired': '已过期，需要重新登录。',
    'fa.none': '还没登录。',
    'fa.needsLogin': '需要重新登录。',
    'check.title': '体检',
    'check.detail': '逐项检查安装、授权、连接和会话。',
    'check.zhOnly': '体检结果目前只有中文。',
    'check.passed': '{n} 项正常',
    'check.show': '展开',
    'check.hide': '收起',
    'sess.title': '会话',
    'sess.detail': '开着的会话和最近 30 天用过的，最近用过的在前。',
    'sess.working': '处理中 {time}',
    'sess.open': '开着 · {ago}用过',
    'sess.closed': '关着 · {ago}用过',
    'sess.label': '名字 {label}',
    'sess.prompt': '“{text}”',
    'sess.none': '还没有会话。在终端里启动 Claude Code。',
    'sess.more': '显示全部 {n} 个',
    'sess.less': '收起',
    'sess.gone': '有 {n} 个会话已经不存在',
    'sess.gone.detail': 'Claude Code 里已经没有它们了。忘掉只清 buzz-wake 的记录；还有待投消息的会保留。',
    'list.title': 'Agents 页',
    'tab.overview': '概况',
    'ov.doing': '正在做什么',
    'ov.idle': '在等 @',
    'ov.working': '{session} · 处理中 {time}',
    'card.notify': '出问题时提醒',
    'card.notify.detail': 'agent 出问题超过 2 分钟时，buzz-wake 会发系统通知。可以在 设置 → Notifications 里关掉。',
    'card.open.detail': '每个 agent 的健康状况、叫醒哪个会话，以及出问题时的修复。',
    'action.open': '打开 buzz-wake',
    'action.manage': '在 buzz-wake 中管理',
    'action.restart': '重启',
    'action.login': '重新登录…',
    'action.checkup': '开始体检',
    'action.forgetGone': '忘掉',
    'action.fix': '修复',
    'action.undo': '撤销',
    'step.running': '处理中…',
    'step.services.restart.restarting': '正在重启…',
    'step.services.restart.waiting-provider': '等后台服务起来…',
    'step.services.restart.waiting-subscription': '等实时接收重新连上…',
    'step.access.put.restarting-sidecar': '正在重启监听进程…',
    'step.fa.login.opening-browser': '正在打开浏览器…',
    'step.fa.login.waiting-browser': '在浏览器里完成登录（最多 10 分钟）。重新载入或退出 Buzz 会中断登录。',
    'step.fa.login.issuing-grant': '正在办新授权…',
    'step.doctor.run.checking': '正在检查…',
    'done.services.restart': '已经重新运行。',
    'done.services.restart.stopped': '重启了，但还没运行起来。',
    'done.fa.login': '已登录，授权有效期 {time}。',
    'done.sessions.forget_gone': '忘掉了 {removed} 个；{skipped} 个还有待投消息，保留。',
    'done.doctor.run': '{ok} 项正常 · {warn} 项注意 · {fail} 项失败',
    'done.generic': '完成。',
    'save.done': '已保存。',
    'save.undone': '已撤销。',
    'save.failed': '没有保存：{error}',
    'acterr.cannot-start': 'Buzz 启动不了 buzzwake：{message}',
    'acterr.cancelled': '已取消，什么都没改。',
    'acterr.invalid': 'buzz-wake 不认这个请求。更新 buzz-wake 后再试。',
    'acterr.no-result': 'buzzwake 没说结果就退出了（退出码 {exit}）。',
    'acterr.bad-exit': 'buzzwake 说成功了，退出码却是 {exit}。',
    'acterr.conflict': '刚才在别处改过，页面已刷新，请再试一次。',
    'acterr.busy': 'buzz-wake 正在保存别的修改，稍后再试。',
    'acterr.not-found': '那个会话已经不存在了。',
    'acterr.live': '那个会话还开着，先关掉。',
    'acterr.has-pending': '它还有 {pending} 条待投消息。',
    'acterr.timeout': '没有在时限内完成。',
    'acterr.services.restart.timeout': '20 秒内没有重新运行起来。',
    'acterr.fa.login.timeout': '10 分钟内没有完成登录。',
    'acterr.owner-mismatch': '登录的不是它的 owner，请用 owner 的账号登录。',
    'acterr.failed': '没有成功。{message}',
    'acterr.unknown': '没有成功（{code}）。',
    'route.title': '每个频道叫醒哪个会话',
    'route.detail': '从上往下，第一条对上的生效。改了对下一条 @ 就生效。',
    'route.others': '其他频道',
    'route.others.detail': '没有单独一行的频道。',
    'route.all': '所有频道',
    'route.all.detail': '对所有频道都生效，排在它下面的行永远用不上。',
    'route.shadowed': '用不上：上面有一行总是先对上。',
    'route.from': '只管 {who} 的 @。',
    'route.channel.unknown': '频道 {id}',
    'route.ifClosed': '会话关着时',
    'route.fallbackClosed': '关着时：{mode}',
    'route.fallbackClosed.note': '其他频道从不自动开窗，所以改为通知你。',
    'route.add': '添加频道…',
    'route.remove': '删掉 {channel} 这一行',
    'target.newest': '最近用过的会话',
    'target.newest.now': '最近用过的会话（现在是 {session}）',
    'target.newest.detail': '你最近用的那个会话，开着的优先。',
    'target.all': '所有开着的会话',
    'target.none': '不叫醒（@ 会等着）',
    'target.label': '名字是 {label} 的会话',
    'target.cwd': '{cwd} 里的会话',
    'target.gone': '一个已经不存在的会话',
    'target.now': '现在是 {session}',
    'picker.auto': '自动',
    'picker.open': '开着的会话',
    'picker.closed': '关着的会话',
    'picker.older': '更早关掉的会话',
    'mode.default': '跟下面的设置（{mode}）',
    'mode.auto': '在终端里打开它',
    'mode.ask': '问我要不要打开',
    'mode.notify': '通知我',
    'mode.off': '不打开，等我回来',
    'saved.rule': '{channel} 现在叫醒 {target}。',
    'saved.default': '其他频道现在叫醒 {target}。',
    'saved.added': '已添加 {channel}，选一下它叫醒哪个会话。',
    'saved.removed': '已删掉 {channel} 这一行，它改为跟其他频道一样。',
    'target.session': '会话 {id}（最近没用过）',
    'access.title': '谁能叫醒它',
    'access.detail': '谁的 @ 都照样出现在频道里；这里决定谁的 @ 会叫醒终端。',
    'access.owner-only': '只有我',
    'access.allowlist': '我和白名单',
    'access.anyone': '任何人',
    'access.owner-only.detail': '你和你自己的 agent。',
    'access.allowlist.detail': '你、你自己的 agent，以及白名单里的人。',
    'access.anyone.detail': '社区里任何 @ 它的人。',
    'access.emptyList': '白名单还是空的，所以眼下只有你能叫醒它。',
    'access.confirm.title': '让任何人都能叫醒你的终端？',
    'access.confirm.body': '社区里任何人 @ {name}，都会让这台 Mac 上的 Claude 开始干活。这等于去掉唯一的门禁。',
    'access.confirm.go': '允许任何人',
    'access.peers.none': '白名单里还没有人。',
    'access.add.label': '用 npub 或公钥添加',
    'access.add.placeholder': 'npub1…',
    'access.add.go': '添加',
    'access.add.invalid': '粘贴 npub，或 64 位十六进制的公钥。',
    'access.add.exists': '已经在白名单里了。',
    'access.remove': '移出 {name}',
    'saved.access.mode': '谁能叫醒它：{mode}。',
    'saved.access.added': '已把 {name} 加进白名单。',
    'saved.access.removed': '已把 {name} 移出白名单。',
    'resume.title': '会话关着时',
    'resume.detail': '@ 要叫醒的会话没开着时怎么办。上面每个频道可以单独设置。',
    'resume.mode': '怎么办',
    'resume.terminal': '用哪个终端打开',
    'resume.terminal.detail': '自动打开会话时用。',
    'terminal.warp': 'Warp',
    'terminal.terminal.app': '终端（Terminal）',
    'terminal.custom': '自定义命令（在终端里改）',
    'resume.quiet': '免打扰时段',
    'resume.quiet.detail': '这段时间不自动开窗，改为通知你。',
    'resume.quiet.hours': '时段',
    'resume.quiet.from': '免打扰开始',
    'resume.quiet.to': '免打扰结束',
    'resume.quiet.off': '关',
    'resume.limits': '上限',
    'resume.limits.detail': '每小时最多开 {max} 个窗口，同一个会话至少隔 {cooldown}才再开。',
    'notify.category': 'buzz-wake 出问题',
    'notify.title': '{name}：{problem}',
    'notify.body': '{detail}点开 buzz-wake 处理。',
    'badge.bad': '有 agent 出问题了',
    'badge.warn': '有 agent 需要留意',
    'sep': '。',
  },
}

// ---------------------------------------------------------------- format.js

// 'en' or 'zh': the person's choice, else the system's languages.
const resolveLang = (choice, languages = []) => {
  if (choice === 'en' || choice === 'zh') return choice
  return languages.some((tag) => /^zh\b/i.test(String(tag))) ? 'zh' : 'en'
}

const t = (lang, key, params = {}) => {
  const text = STRINGS[lang]?.[key] ?? STRINGS.en[key] ?? key
  return text.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match))
}

const ago = (lang, seconds) => {
  const s = Math.max(0, Math.round(seconds))
  if (s < 60) return t(lang, 'time.now')
  if (s < 3600) return t(lang, 'time.minAgo', { n: Math.floor(s / 60) })
  if (s < 86400) return t(lang, 'time.hAgo', { n: Math.floor(s / 3600) })
  return t(lang, 'time.dAgo', { n: Math.floor(s / 86400) })
}

const span = (lang, seconds) => {
  const s = Math.max(0, Math.round(seconds))
  if (s < 3600) return t(lang, 'time.min', { n: Math.max(1, Math.floor(s / 60)) })
  if (s < 86400) return t(lang, 'time.h', { n: Math.floor(s / 3600) })
  const days = s / 86400
  return t(lang, 'time.d', { n: days < 10 ? days.toFixed(1) : Math.floor(days) })
}

// Whole sentences in a row: Chinese runs them together, English adds a space.
const sentences = (lang, parts) => parts.join(lang === 'zh' ? '' : ' ')

const nowSeconds = () => Math.floor(Date.now() / 1000)
const short = (hex) => String(hex || '').slice(0, 8)

const hostOf = (url) => {
  try {
    return new URL(String(url || '')).host
  } catch {
    return ''
  }
}

// ---------------------------------------------------------------- records.js

// The owner's kind 30177 agent record: listing, unlisting and creating it.

const tagValue = (event, name) => event.tags.find((tag) => tag[0] === name)?.[1] ?? ''

const runtimeOf = (event) => tagValue(event, 'runtime')

// The newest event `keep` admits, NIP-01 style: later created_at, then lower id.
const newestOf = (events, keep) => {
  let head
  for (const event of events) {
    if (!keep(event)) continue
    if (!head || event.created_at > head.created_at || (event.created_at === head.created_at && event.id < head.id))
      head = event
  }
  return head
}

// The target agent's newest record by its owner.
const headOf = (events, target) =>
  newestOf(events, (event) => event.kind === 30177 && event.pubkey === target.owner && tagValue(event, 'd') === target.agent)

// The agent's newest profile (kind 0).
const profileOf = (events, agent) => newestOf(events, (event) => event.kind === 0 && event.pubkey === agent)

const bodyOf = (event) => {
  try {
    const body = JSON.parse(event.content)
    return body && typeof body === 'object' && !Array.isArray(body) ? body : null
  } catch {
    return null
  }
}

// Content stays byte for byte, unless Desktop's parser on another device would
// reject it: it requires parallelism and respond_to, and Desktop itself fills
// them with these defaults.
const listingOf = (prior) => {
  const body = bodyOf(prior)
  if (!body) return null
  const content =
    'parallelism' in body && 'respond_to' in body
      ? prior.content
      : JSON.stringify({ parallelism: 1, respond_to: 'owner-only', ...body })
  return {
    kind: 30177,
    content,
    tags: [
      ['d', tagValue(prior, 'd')],
      ['runtime', RUNTIME],
      ...prior.tags.filter(([name]) => !REPLACED_TAGS.has(name)).map((tag) => [...tag]),
    ],
  }
}

// Whether the profile marks its author as an agent of `owner`, read as Desktop
// reads it (src/features/relay/profiles.ts). Desktop checks the signature before
// it shows "owned by"; here the tag only guards against a wrong agent.
const attestedBy = (profile, owner) =>
  Boolean(
    profile?.tags.some((tag) => tag.length === 4 && tag[0] === 'auth' && tag[1] === owner && /^[0-9a-f]{128}$/.test(tag[3])),
  )

// Desktop's display name for a profile: display_name, else name.
const profileNameOf = (profile) => {
  const body = profile ? bodyOf(profile) : null
  for (const field of ['display_name', 'name']) {
    const value = body?.[field]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

// A new agent's record as Desktop writes one with no prior (relay-removal.ts
// publishAgentRecord).
const creationOf = (name, agent) => ({
  kind: 30177,
  content: JSON.stringify({ parallelism: 1, respond_to: 'owner-only', name }),
  tags: [
    ['d', agent],
    ['runtime', RUNTIME],
  ],
})

const restoreOf = (prior) => ({
  kind: 30177,
  content: prior.content,
  tags: prior.tags.filter(([name]) => name !== 'runtime' && name !== 'client-id').map((tag) => [...tag]),
})

// What can be done with the target's current record. `profile`, the agent's
// newest kind 0, matters only when there is no record.
const planOf = (head, profile, target) => {
  if (!head) {
    if (!profile) return { action: 'none', reason: 'no-profile' }
    if (!attestedBy(profile, target.owner)) return { action: 'none', reason: 'not-attested' }
    const name = profileNameOf(profile)
    if (!name) return { action: 'none', reason: 'no-name' }
    return { action: 'create', name, event: creationOf(name, target.agent) }
  }
  const runtime = runtimeOf(head)
  if (!runtime) {
    const event = listingOf(head)
    return event ? { action: 'list', event } : { action: 'none', reason: 'unreadable' }
  }
  if (runtime === RUNTIME) return { action: 'restore', event: restoreOf(head) }
  return { action: 'none', reason: 'other-runtime', runtime }
}

// null when this session may write for the target, else why not.
const refusalOf = (relay, target) => {
  if (relay?.status !== 'ready' || !relay.session) return { code: 'refuse.offline' }
  if (!target.owner) return { code: 'refuse.noOwner' }
  if (relay.viewer !== target.owner) return { code: 'refuse.viewer', params: { who: `${short(relay.viewer)}…` } }
  const host = hostOf(relay.origin)
  if (host !== target.host) return { code: 'refuse.community', params: { host: host || '?', want: target.host } }
  return null
}

const failure = (code, params = {}) => Object.assign(new Error(code), { code, params })

// Settles once the relay accepted the event; rejects on its refusal, an
// unconfirmed send or `signal` (Desktop's own wait: relay-removal.ts delivered).
const waitDelivery = (outbox, id, signal) =>
  new Promise((resolve, reject) => {
    let stop = () => {}
    let done = false
    const finish = (error) => {
      if (done) return
      done = true
      stop()
      signal?.removeEventListener('abort', aborted)
      if (error) reject(error)
      else resolve()
    }
    const aborted = () => finish(failure('err.timeout'))
    const inspect = () => {
      const item = outbox.snapshot().find((entry) => entry.event.id === id)
      if (!item || item.delivery === 'accepted' || item.delivery === 'seen') finish()
      else if (item.delivery !== 'sending')
        finish(item.error ? failure('err.verify', { error: item.error }) : failure('err.unconfirmed', { state: item.delivery }))
    }
    stop = outbox.subscribe(inspect)
    signal?.addEventListener('abort', aborted, { once: true })
    if (signal?.aborted) aborted()
    else inspect()
  })

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const readHead = async (session, target, signal) =>
  headOf(await session.readRemote([{ kinds: [30177], authors: [target.owner], '#d': [target.agent], limit: 10 }], { signal }), target)

// Each target's record and its agent's profile, read in one go.
const readRecords = async (session, targets, signal) => {
  const owners = [...new Set(targets.map((target) => target.owner).filter(Boolean))]
  const agents = targets.map((target) => target.agent)
  const events = await session.readRemote(
    [
      ...(owners.length > 0 ? [{ kinds: [30177], authors: owners, '#d': agents, limit: 10 * agents.length }] : []),
      { kinds: [0], authors: agents, limit: 3 * agents.length },
    ],
    { signal },
  )
  return Object.fromEntries(targets.map((target) => [target.agent, { head: headOf(events, target) ?? null, profile: profileOf(events, target.agent) ?? null }]))
}

// Each person's display name from their newest kind 0, or null. Read only.
const readNames = async (session, pubkeys, signal) => {
  const events = await session.readRemote([{ kinds: [0], authors: pubkeys, limit: 3 * pubkeys.length }], { signal })
  return Object.fromEntries(pubkeys.map((pubkey) => [pubkey, profileNameOf(profileOf(events, pubkey)) || null]))
}

// Publishes `event` to replace `head` (none when creating), then reads the
// relay back: success means the relay's current record is the one just sent.
// A failed or unconfirmed send is dismissed from the local outbox, which every
// read (Desktop's own included) would otherwise merge in as if it were the
// record. Errors come back as { code, params } for the caller's words.
const writeAndVerify = async (session, event, head, target, { signal, now = Date.now, wait = sleep, onPhase = () => {} } = {}) => {
  const outbox = session.outbox
  if (!outbox?.supports?.(30177)) return { landed: false, error: { code: 'err.unsupported' } }
  // 30177 gets no created_at bump: a same-second replacement could be dropped.
  const behind = head ? (head.created_at + 1) * 1000 - now() : 0
  if (behind > 5_000) return { landed: false, error: { code: 'err.clock' } }
  if (behind > 0) await wait(behind)
  onPhase('sending')
  await outbox.ready()
  const id = outbox.send(event)
  let error = null
  onPhase('waiting')
  try {
    await waitDelivery(outbox, id, signal)
  } catch (reason) {
    error = reason?.code ? { code: reason.code, params: reason.params } : { code: 'err.verify', params: { error: reason?.message || String(reason) } }
  }
  onPhase('checking')
  let landed = false
  try {
    landed = (await readHead(session, target))?.id === id
  } catch (reason) {
    error = error || { code: 'err.verify', params: { error: reason?.message || String(reason) } }
  }
  let cleanup = null
  try {
    await outbox.dismiss?.(id)
  } catch (reason) {
    cleanup = reason?.message || String(reason)
  }
  return { landed, id, error: landed ? null : error || { code: 'err.unchanged' }, cleanup }
}

// ---------------------------------------------------------------- snapshot.js

// buzz-wake's state, read from `buzzwake desktop snapshot`.

const parseSnapshot = (text) => {
  if (typeof text !== 'string' || !text.trim()) return null
  try {
    const data = JSON.parse(text)
    if (!data || data.version !== 1) return null
    if (!Array.isArray(data.profiles) && typeof data.error !== 'string') return null
    return { ...data, profiles: Array.isArray(data.profiles) ? data.profiles : [] }
  } catch {
    return null
  }
}

// The agents buzz-wake runs on this machine, as write targets.
const targetsOf = (snapshot) =>
  (snapshot?.profiles || [])
    .filter((profile) => profile && !profile.error && HEX64.test(profile.agent || ''))
    .map((profile) => ({
      agent: profile.agent,
      owner: HEX64.test(profile.owner || '') ? profile.owner : null,
      host: hostOf(profile.relay),
      slug: profile.slug,
    }))

const profileFor = (snapshot, pubkey) => (snapshot?.profiles || []).find((profile) => profile?.agent === pubkey) || null

const allTargets = (profile) => [...(profile.channels || []).flatMap((channel) => channel.to || []), ...(profile.default_route?.to || [])]

// The session working longest, if any.
const workingOf = (profile) => {
  let found = null
  for (const target of allTargets(profile))
    if (target.working_since && (!found || target.working_since < found.working_since)) found = target
  return found
}

// One verdict for the agent: a tone, a code for its words and their values.
const statusOf = (profile) => {
  if (!profile || profile.error) return { tone: 'unknown', code: 'unknown' }
  const delivering = profile.intake === 'subscribe' ? profile.provider?.running : profile.sidecar?.running
  if (!delivering) return { tone: 'bad', code: 'down' }
  const sub = profile.subscription
  if (profile.intake === 'subscribe' && sub) {
    if (sub.problem) return { tone: 'warn', code: 'broken' }
    if (sub.stale || sub.state !== 'live') return { tone: 'warn', code: 'connecting' }
    if (sub.live < sub.members) return { tone: 'warn', code: 'partial', params: { live: sub.live, members: sub.members } }
  }
  const working = workingOf(profile)
  if (working) return { tone: 'ok', code: 'working', target: working }
  if (profile.intake !== 'subscribe') return { tone: 'ok', code: 'online-acp' }
  return { tone: 'ok', code: 'online', params: { live: sub?.live ?? 0, members: sub?.members ?? 0 } }
}

// Status words for an agent, given what the last read found.
const describeStatus = (lang, read, pubkey, now) => {
  if (!read.snapshot || read.snapshot.error) return { tone: 'unknown', title: t(lang, 'status.unknown'), detail: t(lang, 'status.unknown.detail') }
  const profile = profileFor(read.snapshot, pubkey)
  if (!profile) return { tone: 'unknown', title: t(lang, 'status.elsewhere'), detail: t(lang, 'status.elsewhere.detail') }
  const status = statusOf(profile)
  if (status.code === 'working') {
    const since = status.target.working_since
    return {
      tone: status.tone,
      title: t(lang, 'status.working', { time: span(lang, now - since) }),
      detail: t(lang, 'status.working.detail', { session: status.target.session, cwd: status.target.cwd || '~' }),
    }
  }
  return { tone: status.tone, title: t(lang, `status.${status.code}`), detail: t(lang, `status.${status.code}.detail`, status.params) }
}

// Re-reads the snapshot while anything watches it, at most one read at a time.
// A failed read keeps the last good one, so the page says how old it is.
const createSnapshotStore = (run, { interval = POLL_MS, hiddenInterval = HIDDEN_POLL_MS, visible = () => true, now = nowSeconds } = {}) => {
  let state = { snapshot: undefined, at: 0, failedAt: 0, loading: false }
  const listeners = new Set()
  let timer = null
  let inflight = null
  const set = (next) => {
    state = { ...state, ...next }
    for (const listener of listeners) listener()
  }
  const refresh = () => {
    if (inflight) return inflight
    set({ loading: true })
    inflight = (async () => {
      let text = null
      try {
        text = await run()
      } catch {
        text = null
      }
      const snapshot = parseSnapshot(text)
      if (snapshot) set({ snapshot, at: now(), failedAt: 0, loading: false })
      else set({ snapshot: state.snapshot ?? null, failedAt: now(), loading: false })
      inflight = null
    })()
    return inflight
  }
  // Every tick while visible; while hidden, once the last try is
  // `hiddenInterval` old.
  const tick = () => {
    if (visible() || now() - Math.max(state.at, state.failedAt) >= hiddenInterval / 1000) void refresh()
  }
  return {
    get: () => state,
    refresh,
    subscribe(listener) {
      listeners.add(listener)
      if (listeners.size === 1) {
        if (!state.at || now() - state.at > interval / 1000) void refresh()
        timer = setInterval(tick, interval)
      }
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0 && timer) {
          clearInterval(timer)
          timer = null
        }
      }
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = null
      listeners.clear()
    },
  }
}

// ---------------------------------------------------------------- delete-guard.js

// The Delete safety net: Desktop's Delete archives the agent, then asks us.

// When each agent was last seen not archived. Desktop's Delete reads the
// archive state just before it archives, so a fresh "not archived" right
// before an archive means that Delete made it.
const createArchiveMemory = () => {
  const clear = new Map()
  return {
    note(pubkey, state, at) {
      if (state === 'not-archived') clear.set(pubkey, at)
    },
    lastClear: (pubkey) => clear.get(pubkey) ?? null,
  }
}

// 'undo' the archive Delete just made, 'keep' one that was there before, or
// 'none' to do.
const undoDecision = ({ state, lastClear, now, sameCommunity }) => {
  if (!sameCommunity || state !== 'archived') return 'none'
  return lastClear !== null && now - lastClear <= ARCHIVE_UNDO_WINDOW_S ? 'undo' : 'keep'
}

// Desktop shows this after "<name> was hidden in this community, but couldn't
// be shut down: " and adds ". It may still be running…", so it says "it" and
// ends without a full stop.
const removeMessage = (lang, outcome, error = '') => {
  const middle = { undone: 'remote.remove.undone', kept: 'remote.remove.kept', failed: 'remote.remove.failed' }[outcome]
  const parts = [t(lang, 'remote.remove.base'), ...(middle ? [t(lang, middle, { error })] : []), t(lang, 'remote.remove.tail')]
  return parts.join(t(lang, 'sep'))
}

const ourAgentsIn = (context) => (context.agents.snapshot?.().agents ?? []).filter((agent) => agent.type === RUNTIME)

// Watches the community's archive state for Delete's archive (see remove).
const watchArchives = (context, memory) => {
  let bound = null
  let stopArchives = () => {}
  const note = () => {
    const archives = bound?.archives
    if (!archives?.state) return
    const at = nowSeconds()
    for (const agent of ourAgentsIn(context)) memory.note(agent.pubkey, archives.state(agent.pubkey), at)
  }
  const rebind = () => {
    const session = context.relay.snapshot().session ?? null
    if (session === bound) return
    stopArchives()
    stopArchives = () => {}
    bound = session
    if (session?.archives?.subscribe) stopArchives = session.archives.subscribe(note)
    note()
  }
  const stopRelay = context.relay.subscribe(rebind)
  rebind()
  return () => {
    stopRelay()
    stopArchives()
  }
}

// The hosted type's remove. Desktop has already archived the agent when it
// calls this. Undo that archive if it was this Delete's, then refuse:
// buzz-wake runs it.
const createRemove = (context, memory) => async ({ pubkey, community, signal }) => {
  const words = currentLang()
  const relay = context.relay.snapshot()
  const archives = relay.session?.archives
  let outcome = 'none'
  let detail = ''
  if (archives?.supported) {
    try {
      await archives.refresh?.()
    } catch {}
    const decision = undoDecision({
      state: archives.state(pubkey),
      lastClear: memory.lastClear(pubkey),
      now: nowSeconds(),
      sameCommunity: hostOf(relay.origin) === hostOf(community),
    })
    if (decision === 'keep') outcome = 'kept'
    if (decision === 'undo') {
      try {
        await archives.request('unarchive', pubkey, signal)
        outcome = 'undone'
      } catch (error) {
        outcome = 'failed'
        detail = error?.message || String(error)
      }
    }
  }
  throw new Error(removeMessage(words, outcome, detail))
}

// ---------------------------------------------------------------- act.js

// `buzzwake desktop act`, the one way the plugin changes buzz-wake:
// one JSON request on stdin, then JSON lines on stdout, the last one
// always the result.

const ACT_PROCESS = 'act'

// Whether this buzzwake has act. Without it the plugin only shows.
const canAct = (snapshot) => snapshot?.act === 1

// Splits stdout into lines: the host's chunks don't follow line boundaries.
const createLineFramer = (onLine) => {
  let rest = ''
  return {
    push(chunk) {
      const lines = (rest + chunk).split('\n')
      rest = lines.pop()
      for (const line of lines) if (line.trim()) onLine(line)
    },
    end() {
      if (rest.trim()) onLine(rest)
      rest = ''
    },
  }
}

// One output line as a message, or null for anything else.
const parseActLine = (line) => {
  try {
    const message = JSON.parse(line)
    return message && typeof message === 'object' && typeof message.type === 'string' ? message : null
  } catch {
    return null
  }
}

const actFailure = (code, params = {}) => ({ ok: false, error: { code, params } })
const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

// What a run came to: { ok: true, result } or { ok: false, error: { code, params } }.
// The result line decides; without one, the exit code or the cancel does.
const actOutcome = ({ spawnError = null, result = null, exit = null, cancelled = false }) => {
  if (spawnError !== null) return actFailure('cannot-start', { message: spawnError })
  if (result?.ok === false)
    return actFailure(typeof result.error?.code === 'string' ? result.error.code : 'failed', isRecord(result.error?.params) ? result.error.params : {})
  if (result?.ok === true) return exit === 0 ? { ok: true, result } : actFailure('bad-exit', { exit })
  if (cancelled) return actFailure('cancelled')
  if (exit === 2) return actFailure('invalid')
  return actFailure('no-result', { exit })
}

// Runs one request through ctx.host.spawn. `done` settles with the outcome
// and never rejects; `cancel` kills the process, which writes nothing more.
const startAct = (spawn, request, { onProgress = () => {}, onCheck = () => {} } = {}) => {
  let proc = null
  let cancelled = false
  let result = null
  const framer = createLineFramer((line) => {
    const message = parseActLine(line)
    if (message?.type === 'progress') onProgress(message)
    else if (message?.type === 'check') onCheck(message)
    else if (message?.type === 'result') result = message
  })
  const done = (async () => {
    try {
      proc = await spawn(ACT_PROCESS, { onStdout: (text) => framer.push(text) })
    } catch (error) {
      return actOutcome({ spawnError: error?.message || String(error) })
    }
    if (cancelled) void proc.kill()
    else
      try {
        await proc.write(JSON.stringify(request))
        await proc.end()
      } catch {
        // It ended before reading everything; its output and exit say why.
      }
    const exit = await proc.exited
    framer.end()
    return actOutcome({ result, exit, cancelled })
  })()
  return {
    done,
    cancel() {
      if (cancelled) return
      cancelled = true
      if (proc) void proc.kill()
    },
  }
}

// ------------------------------------------------ requests

const actRequest = (slug, op, params = {}) => ({ act: 1, profile: slug, op, ...params })

// "HH:MM-HH:MM" or null, from routes.json's ["HH:MM", "HH:MM"] or that text.
const quietHoursText = (value) => {
  if (Array.isArray(value) && value.length === 2) return `${value[0]}-${value[1]}`
  return typeof value === 'string' && /^\d{2}:\d{2}-\d{2}:\d{2}$/.test(value) ? value : null
}

const ruleRequest = (slug, base, rule) =>
  actRequest(slug, 'routing.rule.put', { base, channel: rule.channel, to: rule.to, resume: rule.resume ?? null, from: rule.from ?? null })
const ruleDeleteRequest = (slug, base, channel) => actRequest(slug, 'routing.rule.delete', { base, channel })
const defaultRequest = (slug, base, selector) => actRequest(slug, 'routing.default.put', { base, selector })
// `change` holds only the fields to set: mode, terminal, quiet_hours.
const resumeRequest = (slug, base, change) => actRequest(slug, 'routing.resume.put', { base, ...change })
const accessRequest = (slug, base, { respond_to, peers }) =>
  actRequest(slug, 'access.put', {
    base,
    respond_to,
    peers: peers.map(({ pubkey, name }) => ({ pubkey, name: typeof name === 'string' && name ? name.slice(0, 64) : null })),
  })
// An action from health.items or a checkup line, for this profile.
const actionRequest = (slug, action) => actRequest(slug, action.op, Object.fromEntries(Object.entries(action).filter(([key]) => key !== 'op')))

const ruleFor = (profile, channel) => profile.routing.rules.find((rule) => rule.channel === channel)

// For each kind of change: the request that puts back what `profile` held
// before it, written against the revision the change produced.
const UNDO = {
  'routing.rule.put': (profile, change, base) => {
    const before = ruleFor(profile, change.channel)
    return before ? ruleRequest(profile.slug, base, before) : ruleDeleteRequest(profile.slug, base, change.channel)
  },
  'routing.rule.delete': (profile, change, base) => {
    const before = ruleFor(profile, change.channel)
    return before ? ruleRequest(profile.slug, base, before) : null
  },
  'routing.default.put': (profile, change, base) => defaultRequest(profile.slug, base, profile.routing.default),
  'routing.resume.put': (profile, change, base) => {
    const before = profile.routing.resume_defaults
    const old = { mode: before.mode, terminal: before.terminal, quiet_hours: quietHoursText(before.quiet_hours) }
    return resumeRequest(profile.slug, base, Object.fromEntries(Object.keys(old).filter((key) => key in change).map((key) => [key, old[key]])))
  },
  // A respond_to never set reads as what the gate does now.
  'access.put': (profile, change, base) =>
    accessRequest(profile.slug, base, { respond_to: profile.access.respond_to ?? profile.access.effective, peers: profile.access.peers }),
}

// The undo for `change`, made from `profile` as it was before; null when
// there is nothing to undo.
const undoRequest = (change, profile, result) => {
  if (!result?.changed || typeof result.revision !== 'string') return null
  return UNDO[change.op]?.(profile, change, result.revision) ?? null
}

// ---------------------------------------------------------------- keys.js

// Public keys as people paste them: npub1… (NIP-19 bech32) or 64 hex.
// Just enough BIP-173, as in buzz-wake's lib/nostr-key.mjs.

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'
const GENERATOR = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3]

const polymod = (values) => {
  let checksum = 1
  for (const value of values) {
    const top = checksum >>> 25
    checksum = ((checksum & 0x1ffffff) << 5) ^ value
    for (let bit = 0; bit < 5; bit += 1) if ((top >>> bit) & 1) checksum ^= GENERATOR[bit]
  }
  return checksum
}

const hrpExpand = (hrp) => {
  const codes = [...hrp].map((char) => char.charCodeAt(0))
  return [...codes.map((code) => code >> 5), 0, ...codes.map((code) => code & 31)]
}

// Regroups `from`-bit values into `to`-bit ones; null when padding is left over.
const regroup = (values, from, to, pad) => {
  const out = []
  let buffer = 0
  let bits = 0
  for (const value of values) {
    buffer = ((buffer << from) | value) & 0xffff
    bits += from
    while (bits >= to) {
      bits -= to
      out.push((buffer >> bits) & ((1 << to) - 1))
    }
  }
  if (pad && bits > 0) out.push((buffer << (to - bits)) & ((1 << to) - 1))
  else if (!pad && (bits >= from || ((buffer << (to - bits)) & ((1 << to) - 1)) !== 0)) return null
  return out
}

// The 64-hex public key in what someone pasted, or null.
const pubkeyFrom = (text) => {
  const value = String(text || '').trim().toLowerCase().replace(/^nostr:/, '')
  if (HEX64.test(value)) return value
  if (!value.startsWith('npub1')) return null
  const words = [...value.slice('npub1'.length)].map((char) => CHARSET.indexOf(char))
  if (words.length < 6 || words.includes(-1) || polymod([...hrpExpand('npub'), ...words]) !== 1) return null
  const bytes = regroup(words.slice(0, -6), 5, 8, false)
  return bytes?.length === 32 ? bytes.map((byte) => byte.toString(16).padStart(2, '0')).join('') : null
}

const npubOf = (hex) => {
  const bytes = hex.match(/../g).map((pair) => parseInt(pair, 16))
  const words = regroup(bytes, 8, 5, true)
  const checksum = polymod([...hrpExpand('npub'), ...words, 0, 0, 0, 0, 0, 0]) ^ 1
  const check = [0, 1, 2, 3, 4, 5].map((index) => (checksum >> (5 * (5 - index))) & 31)
  return `npub1${[...words, ...check].map((word) => CHARSET[word]).join('')}`
}

// "npub1abcd…wxyz", for someone without a name.
const shortNpub = (hex) => {
  const npub = npubOf(hex)
  return `${npub.slice(0, 9)}…${npub.slice(-4)}`
}

// ---------------------------------------------------------------- tasks.js

// Every act a view starts, by key, so its progress and result outlive the
// view, and one key never runs twice at once.
// A task: { op, running, step, checks, outcome }.
const createTasks = (run) => {
  let state = {}
  const cancels = new Map()
  const listeners = new Set()
  const set = (key, change) => {
    state = { ...state, [key]: { ...state[key], ...change } }
    for (const listener of listeners) listener()
  }
  return {
    get: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    // Resolves with the outcome once `after` (such as a re-read) has run too;
    // null when the key is already running.
    start(key, request, { after } = {}) {
      if (state[key]?.running) return Promise.resolve(null)
      set(key, { op: request.op, running: true, step: null, checks: [], outcome: null })
      const handle = run(request, {
        onProgress: (line) => set(key, { step: line.step }),
        onCheck: (line) => set(key, { checks: [...state[key].checks, line] }),
      })
      cancels.set(key, handle.cancel)
      return handle.done.then(async (outcome) => {
        try {
          await after?.(outcome)
        } catch {
          // A failed re-read leaves the last snapshot; the outcome stands.
        }
        cancels.delete(key)
        set(key, { running: false, step: null, outcome })
        return outcome
      })
    },
    cancel: (key) => cancels.get(key)?.(),
  }
}

const taskKey = (profile, what) => `${profile.slug}:${what}`

// ---------------------------------------------------------------- health.js

// The page's plain-language verdicts, worked out from one profile of the
// snapshot.

const RANK = { ok: 0, warn: 1, bad: 2 }
// Codes the CLI rates bad; older snapshots don't rate them.
const BAD_CODES = new Set(['provider-down', 'sidecar-down', 'subscription-auth-rejected', 'subscription-crash-breaker', 'subscription-load-failed', 'fa-login'])

// One profile's level: its health when the CLI rates it, else its status.
const levelOf = (profile) => {
  if (!profile || profile.error) return null
  const level = profile.health?.level ?? statusOf(profile).tone
  return level in RANK ? level : null
}

// The worst level across the snapshot; null when every agent is fine or unread.
const worstLevel = (snapshot) => {
  let worst = null
  for (const profile of snapshot?.profiles ?? []) {
    const level = levelOf(profile)
    if (level && level !== 'ok' && (!worst || RANK[level] > RANK[worst])) worst = level
  }
  return worst
}

// What needs attention, worst first: health.items, or an older CLI's
// warnings, which have no action.
const problemsOf = (profile) => {
  const items = Array.isArray(profile?.health?.items)
    ? profile.health.items
    : (profile?.warnings ?? []).map((warning) => ({ code: warning.code, level: BAD_CODES.has(warning.code) ? 'bad' : 'warn', params: warning.params ?? {}, action: null }))
  return [...items].sort((a, b) => (RANK[b.level] ?? 0) - (RANK[a.level] ?? 0))
}

// "~/projects/x · main": the folder, and its branch when it has one.
const sessionTitle = (session) => (session.branch ? `${session.cwd || '~'} · ${session.branch}` : session.cwd || '~')

// The folder and branch only, for places one line must hold.
const sessionShortTitle = (session) => {
  const folder = String(session.cwd || '~').split('/').filter(Boolean).pop() || '~'
  return session.branch ? `${folder} · ${session.branch}` : folder
}

const clip = (text, length) => (text.length > length ? `${text.slice(0, length - 1).trimEnd()}…` : text)

// What it is doing, when it was last used, what waits for it and what you
// last asked it.
const sessionDetail = (lang, session, now, { prompt = 60 } = {}) => {
  const parts = [
    session.working_since
      ? t(lang, 'sess.working', { time: span(lang, now - session.working_since) })
      : t(lang, session.state === 'live' ? 'sess.open' : 'sess.closed', { ago: ago(lang, now - (session.last_active_at || now)) }),
  ]
  if (session.label) parts.push(t(lang, 'sess.label', { label: session.label }))
  if (session.pending > 0) parts.push(t(lang, 'st.pending', { n: session.pending }))
  if (session.last_prompt) parts.push(t(lang, 'sess.prompt', { text: clip(session.last_prompt, prompt) }))
  return parts.join(' · ')
}

// The session working longest, from the full list when the CLI gives one.
const workingSession = (profile) => {
  let found = null
  for (const session of profile.session_list ?? [])
    if (session.working_since && (!found || session.working_since < found.working_since)) found = session
  return found
}

// The status bar: the worst problem and its fix, else what the agent is doing.
const verdictOf = (lang, read, profile, now) => {
  const [problem] = problemsOf(profile)
  if (problem)
    return { tone: problem.level, title: t(lang, `warn.${problem.code}`, problem.params), detail: t(lang, `problem.${problem.code}`, problem.params), action: problem.action ?? null }
  const status = describeStatus(lang, read, profile.agent, now)
  const working = workingSession(profile)
  if (working) return { ...status, detail: t(lang, 'verdict.working', { session: sessionTitle(working) }), action: null }
  return { ...status, action: null }
}

// Receiving mentions: a verdict, then the last day's outages and what the
// catch-up recovered.
const receivingOf = (lang, profile) => {
  const status = statusOf(profile)
  const sub = profile.subscription
  const title = {
    down: 'recv.down',
    broken: 'status.broken',
    connecting: 'status.connecting',
    partial: 'status.partial',
    'online-acp': 'recv.acp',
  }[status.code] ?? 'recv.ok'
  const facts = []
  if (status.code === 'down') facts.push(t(lang, 'recv.down.detail'))
  else if (status.code !== 'online-acp' && sub) facts.push(t(lang, 'recv.live', { live: sub.live, members: sub.members }))
  const outages = sub?.outages_24h
  if (outages) facts.push(outages.count > 0 ? t(lang, 'recv.outages', { count: outages.count, longest: span(lang, outages.longest_s) }) : t(lang, 'recv.outages.none'))
  else if (sub) facts.push(`${t(lang, 'st.reconnects', { n: sub.reconnects_24h })}${t(lang, 'sep')}`)
  if (profile.backfill?.recovered_24h > 0) facts.push(t(lang, 'recv.recovered', { n: profile.backfill.recovered_24h }))
  return { tone: status.tone === 'unknown' ? 'warn' : status.tone, title: t(lang, title), detail: sentences(lang, facts) }
}

// NIP-FA: how long the authorization and the sign-in last, or what's wrong.
const faOf = (lang, profile, now) => {
  const fa = profile.fa
  if (!fa || !(fa.grant || fa.requires_nip_fi || fa.needs_login)) return null
  if (fa.needs_login) return { tone: 'bad', detail: t(lang, 'fa.needsLogin') }
  if (!fa.grant) return { tone: 'warn', detail: t(lang, 'fa.none') }
  if (fa.grant_expires_at && fa.grant_expires_at <= now) return { tone: 'bad', detail: t(lang, 'fa.expired') }
  const grant = fa.grant_expires_at ? span(lang, fa.grant_expires_at - now) : '—'
  const detail = fa.session_expires_at
    ? t(lang, 'fa.ok', { grant, session: span(lang, Math.max(0, fa.session_expires_at - now)) })
    : t(lang, 'fa.ok.noSession', { grant })
  return { tone: fa.expiring ? 'warn' : 'ok', detail }
}

// An act error in words: the op's own wording first, then the code's.
const errorText = (lang, op, error) => {
  const params = { message: '', ...error.params }
  for (const key of [`acterr.${op}.${error.code}`, `acterr.${error.code}`])
    if (key in STRINGS.en) return t(lang, key, params).trim()
  return t(lang, 'acterr.unknown', { code: error.code })
}

// What a finished act did, in words.
const doneText = (lang, op, result, now) => {
  if (op === 'services.restart') return t(lang, result.running === false ? 'done.services.restart.stopped' : 'done.services.restart')
  if (op === 'fa.login') return t(lang, 'done.fa.login', { time: result.grant_expires_at ? span(lang, result.grant_expires_at - now) : '—' })
  if (op === 'sessions.forget_gone') return t(lang, 'done.sessions.forget_gone', { removed: result.removed ?? 0, skipped: result.skipped ?? 0 })
  if (op === 'doctor.run') return t(lang, 'done.doctor.run', { ok: 0, warn: 0, fail: 0, ...result.counts })
  return t(lang, 'done.generic')
}

// A task's line under its button: the step it's on, or how it ended.
const taskText = (lang, task, now) => {
  if (!task) return ''
  if (task.running) {
    const key = `step.${task.op}.${task.step}`
    return key in STRINGS.en ? t(lang, key) : t(lang, 'step.running')
  }
  if (!task.outcome) return ''
  return task.outcome.ok ? doneText(lang, task.op, task.outcome.result, now) : errorText(lang, task.op, task.outcome.error)
}

// ---------------------------------------------------------------- page-route.js

// The buzz-wake page and the links into it: `route.params.agent` picks the
// agent it opens on.

const PAGE_ID = 'manager'

// A terminal glyph, one colour, so Desktop tints it like its own icons.
const PAGE_ICON = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M7.5 10l3 2.5-3 2.5"/><path d="M13 15h4"/></svg>',
)}`

const validateRoute = (params) =>
  Boolean(params) && typeof params === 'object' && !Array.isArray(params) && Object.keys(params).length === 1 && HEX64.test(params.agent ?? '')

const pageTarget = (agent) => ({
  version: 1,
  kind: 'page',
  pluginId: PLUGIN_ID,
  pageId: PAGE_ID,
  ...(agent ? { route: { version: 1, params: { agent } } } : {}),
})

// The agent a visit asks for, or null.
const routedAgent = (navigation) => {
  const params = navigation?.target?.route?.params
  return validateRoute(params) ? params.agent : null
}

// ---------------------------------------------------------------- routing.js

// The routing editor's data: rows in file order, words for what each row
// wakes, and the session picker's choices. Which session a row wakes right
// now always comes from buzz-wake (`picks`); nothing here routes.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// Closed sessions in the picker before "older".
const CLOSED_IN_PICKER = 5

const sessionSelector = (session) => `session:${session.id}`

const sessionById = (profile, id) => (profile.session_list ?? []).find((session) => session.id === id) ?? null

const folderOf = (session) => String(session.cwd || '~').split('/').filter(Boolean).pop() || '~'
const clipBranch = (branch) => (branch.length > 24 ? `${branch.slice(0, 23)}…` : branch)

// A session's name in one line, as short as still tells it apart: the folder;
// the branch when other sessions share the folder; the id when they share
// both. The host's button never truncates, so the text has to stay short.
const sessionName = (profile, session) => {
  const folder = folderOf(session)
  const siblings = (profile.session_list ?? []).filter((other) => other.id !== session.id && folderOf(other) === folder)
  if (siblings.length === 0) return folder
  if (session.branch && !siblings.some((other) => other.branch === session.branch)) return `${folder} · ${clipBranch(session.branch)}`
  return `${folder} · ${short(session.id)}`
}

// The rows: the file's rules in order, then other channels (the default).
const routingRows = (profile) => [
  ...profile.routing.rules.map((rule) => ({ key: `rule:${rule.index}`, kind: rule.channel === '*' ? 'all' : 'rule', rule })),
  { key: 'default', kind: 'default', rule: { to: [profile.routing.default], picks: profile.routing.default_picks ?? [], resume: null, shadowed: false } },
]

const channelName = (lang, rule) =>
  rule.channel_name || (UUID.test(rule.channel) ? t(lang, 'route.channel.unknown', { id: short(rule.channel) }) : rule.channel)

// One selector in words: what it wakes, never its syntax.
const selectorText = (lang, profile, selector, picks = []) => {
  if (selector === 'newest') return t(lang, 'target.newest')
  if (selector === 'all') return t(lang, 'target.all')
  if (selector === 'none') return t(lang, 'target.none')
  const [kind, ...rest] = selector.split(':')
  const value = rest.join(':')
  if (kind === 'session') {
    const session = sessionById(profile, value)
    if (session) return sessionName(profile, session)
    return picks.includes(value) ? t(lang, 'target.session', { id: short(value) }) : t(lang, 'target.gone')
  }
  if (kind === 'label') return t(lang, 'target.label', { label: value })
  if (kind === 'cwd') return t(lang, 'target.cwd', { cwd: value })
  return selector
}

// What a row wakes, for its picker; "most recently used" says which one that is now.
const targetText = (lang, profile, to, picks = []) => {
  if (to.length === 1 && to[0] === 'newest') {
    const now = sessionById(profile, picks[0])
    return now ? t(lang, 'target.newest.now', { session: sessionName(profile, now) }) : t(lang, 'target.newest')
  }
  return to.map((selector) => selectorText(lang, profile, selector, picks)).join(' + ')
}

// The session "most recently used" wakes now, as buzz-wake picked it.
const newestNow = (profile) => {
  const routing = profile.routing
  const picks = routing.default === 'newest' ? routing.default_picks : routing.rules.find((rule) => rule.to.length === 1 && rule.to[0] === 'newest')?.picks
  return sessionById(profile, picks?.[0])
}

// The picker's choices: automatic, open sessions, the latest closed ones and
// the older closed ones. Labels are unique, as the menu's typeahead needs.
const pickerChoices = (lang, profile, now) => {
  const sessions = profile.session_list ?? []
  const counts = new Map()
  for (const session of sessions) counts.set(sessionTitle(session), (counts.get(sessionTitle(session)) ?? 0) + 1)
  const choice = (session) => ({
    selector: sessionSelector(session),
    label: counts.get(sessionTitle(session)) > 1 ? `${sessionTitle(session)} · ${short(session.id)}` : sessionTitle(session),
    description: sessionDetail(lang, session, now, { prompt: 48 }),
  })
  const current = newestNow(profile)
  const closed = sessions.filter((session) => session.state !== 'live')
  return {
    auto: [{ selector: 'newest', label: t(lang, 'target.newest'), description: current ? t(lang, 'target.now', { session: sessionTitle(current) }) : t(lang, 'target.newest.detail') }],
    open: sessions.filter((session) => session.state === 'live').map(choice),
    closed: closed.slice(0, CLOSED_IN_PICKER).map(choice),
    older: closed.slice(CLOSED_IN_PICKER).map(choice),
  }
}

// Channels the agent is in that have no row of their own yet.
const channelsToAdd = (profile) => {
  const taken = new Set(profile.routing.rules.flatMap((rule) => [rule.channel, rule.channel_id]).filter(Boolean))
  return (profile.member_channels ?? []).filter((channel) => !taken.has(channel.id))
}

// ---------------------------------------------------------------- alerts.js

// System notifications for problems that last: one per problem and agent
// once it has lasted 2 minutes, and again only after it cleared and came back.

const ALERT_CATEGORY = 'problems'
const ALERT_AFTER_S = 120

// Bad problems, and mentions stuck in a queue, are worth a notification.
const alerts = (problem) => problem.level === 'bad' || problem.code === 'pending-stuck'

// One step of every agent's problems. `seen` maps "agent:code" to
// { since, notified }; returns the next map and the problems to notify now.
// A problem gone from an agent read this time is over; an agent not read
// this time keeps what it had.
const stepProblems = (seen, profiles, now) => {
  const next = {}
  const due = []
  const read = new Set()
  for (const profile of profiles) {
    if (!profile || profile.error || !HEX64.test(profile.agent ?? '')) continue
    read.add(profile.agent)
    for (const problem of problemsOf(profile).filter(alerts)) {
      const key = `${profile.agent}:${problem.code}`
      const entry = seen[key] ?? { since: now, notified: false }
      const ripe = !entry.notified && now - entry.since >= ALERT_AFTER_S
      next[key] = ripe ? { ...entry, notified: true } : entry
      if (ripe) due.push({ profile, code: problem.code, params: problem.params ?? {}, since: entry.since })
    }
  }
  for (const [key, entry] of Object.entries(seen)) if (!read.has(key.split(':')[0])) next[key] = entry
  return { seen: next, due }
}

// The notification for one problem; clicking it opens the page on that agent.
const alertOf = (lang, name, { profile, code, params, since }) => ({
  sourceKey: `${profile.agent}:${code}:${since}`,
  target: pageTarget(profile.agent),
  title: t(lang, 'notify.title', { name, problem: t(lang, `warn.${code}`, params) }),
  body: t(lang, 'notify.body', { detail: t(lang, `problem.${code}`, params) }),
})

// Feeds each snapshot read through the steps and submits what is due.
const createAlerts = ({ submit, lang, nameOf }) => {
  let seen = {}
  return (snapshot, now) => {
    if (!Array.isArray(snapshot?.profiles)) return
    const step = stepProblems(seen, snapshot.profiles, now)
    seen = step.seen
    for (const problem of step.due) void Promise.resolve(submit(alertOf(lang(), nameOf(problem.profile), problem))).catch(() => {})
  }
}

// ---------------------------------------------------------------- language.js

// The language to show: the person's pick, kept on this device, else the
// system's.
const createLanguage = () => {
  const storage = (() => {
    try {
      return globalThis.localStorage ?? null
    } catch {
      return null
    }
  })()
  const languages = () => [...(globalThis.navigator?.languages ?? []), globalThis.navigator?.language].filter(Boolean)
  let choice = (() => {
    try {
      return storage?.getItem(LANG_KEY) || 'auto'
    } catch {
      return 'auto'
    }
  })()
  const listeners = new Set()
  return {
    current: () => resolveLang(choice, languages()),
    choice: () => choice,
    set(next) {
      choice = next
      try {
        storage?.setItem(LANG_KEY, next)
      } catch {}
      for (const listener of listeners) listener()
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

// ---------------------------------------------------------------- host.js

// What every view reads, bound by apply: the host's React and controls, the
// plugin's ctx, and the plugin's stores.

let React = null
let h = null
let ui = null
let ctx = null
let hasUi = false
let store = null
let language = null
let tasks = null

const bindHost = (context, stores) => {
  ctx = context
  React = context.react
  h = React.createElement
  ui = context.reflect.get('ui')
  hasUi = Boolean(ui?.Accordion && ui?.Select && ui?.IdentityRow)
  store = stores.store
  language = stores.language
  tasks = stores.tasks
}

const currentLang = () => language.current()
const useLang = () => React.useSyncExternalStore(language.subscribe, language.current)
const useChoice = () => React.useSyncExternalStore(language.subscribe, language.choice)
const useSnapshot = () => React.useSyncExternalStore(store.subscribe, store.get)
const useTasks = () => React.useSyncExternalStore(tasks.subscribe, tasks.get)
const useRelay = () =>
  React.useSyncExternalStore(
    (listener) => ctx.relay.subscribe(listener),
    () => ctx.relay.snapshot(),
  )
const useNow = () => {
  const [now, setNow] = React.useState(nowSeconds)
  React.useEffect(() => {
    const timer = setInterval(() => setNow(nowSeconds()), 15_000)
    return () => clearInterval(timer)
  }, [])
  return now
}

const ourAgents = () => (ctx.agents.snapshot?.().agents ?? []).filter((agent) => agent.type === RUNTIME)

// An agent's name on the Agents page when listed, else its buzz-wake profile.
const agentLabel = (profile) => ourAgents().find((agent) => agent.pubkey === profile.agent)?.name || profile.slug || short(profile.agent)

// ---------------------------------------------------------------- ui-common.js

// Small pieces every view shares.

const TONE_COLOR = {
  ok: 'var(--status-online)',
  warn: 'var(--status-away)',
  bad: 'var(--text-danger)',
  unknown: 'var(--status-offline)',
}

const stack = (gap = 'var(--space-4)') => ({ display: 'flex', flexDirection: 'column', gap })

const copy = async (text) => {
  try {
    await ctx.host.writeClipboardText?.(text)
    ui?.toast?.({ message: t(currentLang(), 'action.copied'), tone: 'success' })
  } catch {}
}

const icon = (paths) =>
  h(
    'svg',
    { viewBox: '0 0 24 24', width: 16, height: 16, fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    ...paths.map((d) => h('path', { d, key: d })),
  )
const copyIcon = () => icon(['M9 9h10v10H9z', 'M5 15V5h10'])
const terminalIcon = () => icon(['M4 5h16v14H4z', 'M8 10l3 2-3 2', 'M13 15h3'])
// The Settings card's icon: a component, as the host's own icons are.
const TerminalGlyph = ({ size = 16, className }) =>
  h(
    'svg',
    { viewBox: '0 0 24 24', width: size, height: size, className, fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    ...['M4 5h16v14H4z', 'M8 10l3 2-3 2', 'M13 15h3'].map((d) => h('path', { d, key: d })),
  )

const Dot = ({ tone }) =>
  h('span', {
    'aria-hidden': true,
    style: { display: 'inline-block', width: 8, height: 8, borderRadius: '50%', flex: 'none', background: TONE_COLOR[tone] || TONE_COLOR.unknown },
  })

const CopyButton = ({ text, label }) =>
  h(ui.IconButton, { icon: copyIcon(), 'aria-label': label, title: label, onClick: () => void copy(text) })

const StatusHero = ({ described, read, now, words }) =>
  h(
    'div',
    { className: 'ui-card', style: { ...stack('var(--space-1)'), padding: 'var(--space-4)' } },
    h(
      'div',
      { style: { display: 'flex', alignItems: 'center', gap: 'var(--space-2)' } },
      h(Dot, { tone: described.tone }),
      h('strong', null, described.title),
    ),
    h('span', { style: { color: 'var(--text-secondary)' } }, described.detail),
    read.snapshot && read.failedAt > read.at
      ? h('span', { style: { color: 'var(--text-tertiary)' } }, t(words, 'status.asOf', { time: ago(words, now - read.at) }))
      : null,
  )

// A titled block of the page.
const Section = ({ title, detail, children }) =>
  h(
    'section',
    { style: stack('var(--space-2)') },
    h('h3', { style: { margin: 0, font: 'inherit', fontWeight: 600 } }, title),
    detail ? h('p', { style: { margin: 0, color: 'var(--text-secondary)' } }, detail) : null,
    children,
  )

// ---------------------------------------------------------------- act-ui.js

// Running acts from the views: one-off actions with progress, and saved
// changes with an undo.

// Ops whose run can be stopped from the page.
const CANCELLABLE = new Set(['fa.login'])

const reread = () => store.refresh()

// Runs an action (from health.items, a checkup line or a button) for this
// profile. Shared by every view through its key, one op per profile.
const runAction = (profile, action) => tasks.start(taskKey(profile, action.op), actionRequest(profile.slug, action), { after: reread })

// Saves one change. The page re-reads the snapshot either way, then says
// what happened; an undo re-submits the old value.
const saveChange = async ({ profile, request, area, message }) => {
  const outcome = await tasks.start(taskKey(profile, area), request, { after: reread })
  if (!outcome) return
  const words = currentLang()
  if (!outcome.ok) {
    ui.toast?.({ message: t(words, 'save.failed', { error: errorText(words, request.op, outcome.error) }), tone: 'error' })
    return
  }
  if (!outcome.result.changed) return
  const undo = undoRequest(request, profile, outcome.result)
  ui.toast?.({
    message: message ?? t(words, 'save.done'),
    tone: 'success',
    duration: 8000,
    ...(undo ? { action: { label: t(words, 'action.undo'), onClick: () => void putBack(profile, undo, area) } } : {}),
  })
}

const putBack = async (profile, request, area) => {
  const outcome = await tasks.start(taskKey(profile, area), request, { after: reread })
  if (!outcome) return
  const words = currentLang()
  if (outcome.ok) ui.toast?.({ message: t(words, 'save.undone'), tone: 'success' })
  else ui.toast?.({ message: t(words, 'save.failed', { error: errorText(words, request.op, outcome.error) }), tone: 'error' })
}

// Whether a save in `area` is running for this profile.
const useSaving = (profile, area) => Boolean(useTasks()[taskKey(profile, area)]?.running)

// The button for one action, with a Cancel while it runs when it can stop.
const ActionButton = ({ profile, action, label, variant = 'subtle', title }) => {
  const words = useLang()
  const key = taskKey(profile, action.op)
  const task = useTasks()[key]
  const running = Boolean(task?.running)
  return h(
    'span',
    { style: { display: 'inline-flex', gap: 'var(--space-1)', flex: 'none' } },
    running && CANCELLABLE.has(action.op)
      ? h(ui.Button, { size: 'sm', variant: 'ghost', onClick: () => tasks.cancel(key) }, t(words, 'action.cancel'))
      : null,
    h(ui.Button, { size: 'sm', variant, loading: running, title, onClick: () => void runAction(profile, action) }, label),
  )
}

// The action's progress or result, for a row's feedback slot.
const TaskLine = ({ profile, op }) => {
  const words = useLang()
  const now = useNow()
  const task = useTasks()[taskKey(profile, op)]
  const text = taskText(words, task, now)
  if (!text) return null
  const failed = task && !task.running && task.outcome && !task.outcome.ok
  return h('span', { role: 'status', style: { color: failed ? 'var(--text-danger)' : 'var(--text-secondary)' } }, text)
}

// Each op's button label.
const ACTION_LABEL = {
  'services.restart': 'action.restart',
  'fa.login': 'action.login',
  'sessions.forget_gone': 'action.forgetGone',
  'doctor.run': 'action.checkup',
}
const actionLabel = (words, op) => t(words, ACTION_LABEL[op] ?? 'action.fix')

// ---------------------------------------------------------------- listing-dialog.js

// Confirms listing, unlisting or creating an agent record, then writes it.

const PHASES = { sending: 'dialog.phase.sending', waiting: 'dialog.phase.waiting', checking: 'dialog.phase.checking' }

const ListingDialog = ({ plan, target, head, name, onClose, onDone }) => {
  const words = useLang()
  const [left, setLeft] = React.useState(Math.ceil(CONFIRM_DELAY_MS / 1000))
  const [phase, setPhase] = React.useState('idle')
  const [error, setError] = React.useState('')
  const [draftName, setDraftName] = React.useState(plan.name || name || '')
  const controller = React.useRef(null)

  React.useEffect(() => {
    controller.current = new AbortController()
    const timer = setInterval(() => setLeft((value) => Math.max(0, value - 1)), 1000)
    return () => {
      clearInterval(timer)
      controller.current.abort()
    }
  }, [])

  const event = React.useMemo(
    () => (plan.action === 'create' ? creationOf(draftName.trim() || plan.name, target.agent) : plan.event),
    [plan, draftName, target.agent],
  )
  const busy = phase !== 'idle'

  const confirm = React.useCallback(async () => {
    const relay = ctx.relay.snapshot()
    const refusal = refusalOf(relay, target)
    if (refusal) return setError(t(words, refusal.code, refusal.params))
    setError('')
    setPhase('sending')
    const signal = AbortSignal.any([controller.current.signal, AbortSignal.timeout(WAIT_MS)])
    const result = await writeAndVerify(relay.session, event, head, target, { signal, onPhase: setPhase })
    setPhase('idle')
    if (!result.landed) return setError(t(words, 'dialog.failed', { error: t(words, result.error.code, result.error.params) }))
    const shown = plan.action === 'create' ? draftName.trim() || plan.name : name
    const cleanup = result.cleanup ? ` ${t(words, 'done.cleanup', { error: result.cleanup })}` : ''
    ui.toast?.({ message: `${t(words, `done.${plan.action}`, { name: shown })}${cleanup}`, tone: 'success', duration: 8000 })
    onDone()
  }, [words, target, event, head, plan, draftName, name, onDone])

  const changes =
    plan.action === 'list'
      ? [
          t(words, 'dialog.add.runtime', { runtime: RUNTIME }),
          event.content === head?.content
            ? t(words, 'dialog.content.same', { bytes: new TextEncoder().encode(event.content).length })
            : t(words, 'dialog.content.defaults'),
        ]
      : plan.action === 'restore'
        ? [t(words, 'dialog.drop.runtime', { runtime: RUNTIME }), t(words, 'dialog.content.same', { bytes: new TextEncoder().encode(event.content).length })]
        : [t(words, 'dialog.content.new', { name: draftName.trim() || plan.name }), t(words, 'dialog.add.runtime', { runtime: RUNTIME })]

  const label = t(words, `dialog.confirm.${plan.action}`)
  return h(
    ui.Dialog,
    {
      open: true,
      onOpenChange: (open) => {
        if (!open && !busy) onClose()
      },
      title: t(words, `dialog.${plan.action}.title`, { name: plan.action === 'create' ? draftName.trim() || plan.name : name }),
      description: t(words, `dialog.${plan.action}.body`, { name }),
      preventClose: busy,
      dismissOnOutsideClick: false,
      actions: [
        h(ui.Button, { key: 'cancel', onClick: onClose, disabled: busy }, t(words, 'action.cancel')),
        h(
          ui.Button,
          { key: 'go', variant: 'prominent', loading: busy, disabled: left > 0, onClick: () => void confirm() },
          left > 0 ? t(words, 'dialog.wait', { label, n: left }) : label,
        ),
      ],
    },
    h(
      'div',
      { style: stack('var(--space-3)') },
      plan.action === 'create'
        ? h(ui.Field, { label: t(words, 'dialog.name') }, h(ui.Input, { value: draftName, onValueChange: setDraftName, disabled: busy, maxLength: 80 }))
        : null,
      h(
        'div',
        null,
        h('strong', null, t(words, 'dialog.changes')),
        h('ul', { style: { margin: 'var(--space-1) 0 0', paddingInlineStart: '1.2em' } }, ...changes.map((line) => h('li', { key: line }, line))),
      ),
      h(ui.Accordion, {
        items: [
          {
            value: 'event',
            title: t(words, 'dialog.event'),
            content: h('pre', { style: { whiteSpace: 'pre-wrap', wordBreak: 'break-all', margin: 0 } }, JSON.stringify(event, null, 2)),
          },
        ],
      }),
      busy ? h('p', { role: 'status', style: { margin: 0, color: 'var(--text-secondary)' } }, t(words, PHASES[phase])) : null,
      error ? h('p', { role: 'alert', style: { margin: 0, color: 'var(--text-danger)' } }, error) : null,
    ),
  )
}

// ---------------------------------------------------------------- identity-tab.js

// The agent's Identity tab: where it runs, who it is, and undoing a hiding.

const IdentityTab = ({ agent }) => {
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

// ---------------------------------------------------------------- overview-tab.js

// What the agent is doing now: a session working on a mention, or waiting.
const doingOf = (lang, profile, now) => {
  const working = (profile.session_list ?? []).filter((session) => session.working_since).sort((a, b) => a.working_since - b.working_since)[0]
  if (working) return t(lang, 'ov.working', { session: sessionTitle(working), time: span(lang, now - working.working_since) })
  const target = workingOf(profile)
  if (target) return t(lang, 'ov.working', { session: target.cwd || '~', time: span(lang, now - target.working_since) })
  return t(lang, 'ov.idle')
}

// The agent's Overview tab: the verdict, what it is doing, and the way to
// the buzz-wake page for this agent.
const OverviewTab = ({ agent }) => {
  const words = useLang()
  const read = useSnapshot()
  const now = useNow()
  if (!hasUi) return h('p', null, 'Needs Buzz 1.0.19 or newer.')
  const profile = profileFor(read.snapshot, agent.pubkey)
  const verdict = profile && !profile.error ? verdictOf(words, read, profile, now) : describeStatus(words, read, agent.pubkey, now)
  return h(
    'div',
    { style: stack() },
    h(StatusHero, { described: verdict, read, now, words }),
    profile && !profile.error
      ? h(ui.SettingsGroup, null, h(ui.PreferenceRow, { title: t(words, 'ov.doing'), subtitle: doingOf(words, profile, now) }))
      : null,
    h(
      'div',
      null,
      h(ui.Button, { variant: 'prominent', onClick: () => void ctx.navigation.open(pageTarget(agent.pubkey)) }, t(words, 'action.manage')),
    ),
  )
}

// ---------------------------------------------------------------- page-status.js

// The page's top line: one verdict, and the fix when there is one.
const StatusBar = ({ profile, read, now, editable }) => {
  const words = useLang()
  const verdict = verdictOf(words, read, profile, now)
  return h(
    'div',
    { className: 'ui-card', style: { display: 'flex', alignItems: 'center', gap: 'var(--space-3)', padding: 'var(--space-4)' } },
    h(
      'div',
      { style: { ...stack('var(--space-1)'), flex: '1 1 auto', minWidth: 0 } },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 'var(--space-2)' } }, h(Dot, { tone: verdict.tone }), h('strong', null, verdict.title)),
      h('span', { style: { color: 'var(--text-secondary)' } }, verdict.detail),
      verdict.action ? h(TaskLine, { profile, op: verdict.action.op }) : null,
    ),
    verdict.action && editable
      ? h(ActionButton, { profile, action: verdict.action, label: actionLabel(words, verdict.action.op), variant: 'prominent' })
      : null,
  )
}

// ---------------------------------------------------------------- page-health.js

const RESTART = { op: 'services.restart' }
const LOGIN = { op: 'fa.login' }

// Receiving, NIP-FA and the background service, each with its fix; and the
// problems the status bar has no room for.
const HealthCard = ({ profile, now, editable }) => {
  const words = useLang()
  const receiving = receivingOf(words, profile)
  const fa = faOf(words, profile, now)
  // The status bar shows the worst one.
  const others = problemsOf(profile).slice(1)
  const running = profile.intake === 'acp' ? profile.sidecar?.running : profile.provider?.running
  const outdated = profile.intake !== 'acp' && profile.provider?.outdated === true
  return h(
    Section,
    { title: t(words, 'health.title') },
    others.length > 0
      ? h(
          ui.SettingsGroup,
          null,
          ...others.map((problem) =>
            h(ui.PreferenceRow, {
              key: problem.code,
              icon: h(Dot, { tone: problem.level }),
              title: t(words, `warn.${problem.code}`, problem.params),
              subtitle: t(words, `problem.${problem.code}`, problem.params),
              trailing: problem.action && editable ? h(ActionButton, { profile, action: problem.action, label: actionLabel(words, problem.action.op) }) : null,
              feedback: problem.action ? h(TaskLine, { profile, op: problem.action.op }) : null,
            }),
          ),
        )
      : null,
    h(
      ui.SettingsGroup,
      null,
      h(ui.PreferenceRow, { icon: h(Dot, { tone: receiving.tone }), title: receiving.title, subtitle: receiving.detail }),
      fa
        ? h(ui.PreferenceRow, {
            icon: h(Dot, { tone: fa.tone }),
            title: t(words, 'st.fa'),
            subtitle: fa.detail,
            trailing: editable ? h(ActionButton, { profile, action: LOGIN, label: actionLabel(words, LOGIN.op) }) : null,
            feedback: h(TaskLine, { profile, op: LOGIN.op }),
          })
        : null,
      h(ui.PreferenceRow, {
        icon: h(Dot, { tone: !running ? 'bad' : outdated ? 'warn' : 'ok' }),
        title: t(words, 'svc.title'),
        subtitle: !running ? t(words, 'svc.stopped') : t(words, outdated ? 'svc.outdated' : 'svc.running', { commit: profile.commit || '?' }),
        trailing: editable ? h(ActionButton, { profile, action: RESTART, label: actionLabel(words, RESTART.op), title: t(words, 'svc.restart.note') }) : null,
        feedback: h(TaskLine, { profile, op: RESTART.op }),
      }),
    ),
  )
}

// ---------------------------------------------------------------- page-checkup.js

const RUN = { op: 'doctor.run' }
const TONE = { ok: 'ok', warn: 'warn', fail: 'bad' }
const SEVERITY = { fail: 0, warn: 1 }

// What needs a look first: failures, then warnings, in the order they came;
// the passed checks apart, folded away by default.
const orderChecks = (checks) => ({
  problems: checks.filter((check) => check.status in SEVERITY).sort((a, b) => SEVERITY[a.status] - SEVERITY[b.status]),
  passed: checks.filter((check) => !(check.status in SEVERITY)),
})

// buzzwake doctor, one line at a time as each check finishes, each failing
// line with its fix when it has one.
const Checkup = ({ profile }) => {
  const words = useLang()
  const checks = useTasks()[taskKey(profile, RUN.op)]?.checks ?? []
  const [showPassed, setShowPassed] = React.useState(false)
  const { problems, passed } = orderChecks(checks)
  const row = (check, index) =>
    h(ui.PreferenceRow, {
      key: `${index}:${check.name}`,
      icon: h(Dot, { tone: TONE[check.status] ?? 'unknown' }),
      title: check.name,
      subtitle: check.detail,
      trailing: check.action && check.action.op !== RUN.op ? h(ActionButton, { profile, action: check.action, label: actionLabel(words, check.action.op) }) : null,
      feedback: check.action && check.action.op !== RUN.op ? h(TaskLine, { profile, op: check.action.op }) : null,
    })
  return h(
    ui.SettingsGroup,
    null,
    h(ui.PreferenceRow, {
      title: t(words, 'check.title'),
      subtitle: words === 'en' ? `${t(words, 'check.detail')} ${t(words, 'check.zhOnly')}` : t(words, 'check.detail'),
      trailing: h(ActionButton, { profile, action: RUN, label: actionLabel(words, RUN.op) }),
      feedback: h(TaskLine, { profile, op: RUN.op }),
    }),
    ...problems.map(row),
    passed.length > 0
      ? h(ui.PreferenceRow, {
          key: 'passed',
          icon: h(Dot, { tone: 'ok' }),
          title: t(words, 'check.passed', { n: passed.length }),
          trailing: h(ui.Button, { size: 'sm', variant: 'ghost', onClick: () => setShowPassed(!showPassed) }, t(words, showPassed ? 'check.hide' : 'check.show')),
        })
      : null,
    ...(showPassed ? passed.map(row) : []),
  )
}

// ---------------------------------------------------------------- page-sessions.js

const FORGET_GONE = { op: 'sessions.forget_gone' }
// Closed sessions shown before "Show all".
const CLOSED_SHOWN = 5

// Open sessions, then the closed ones used most recently: the few shown
// first and the rest on demand.
const visibleSessions = (list, all) => {
  if (all) return list
  let closed = 0
  return list.filter((session) => session.state === 'live' || (closed += 1) <= CLOSED_SHOWN)
}

const sessionTone = (session) => (session.state === 'live' ? 'ok' : 'unknown')

const SessionsCard = ({ profile, now, editable }) => {
  const words = useLang()
  const [all, setAll] = React.useState(false)
  const list = profile.session_list ?? []
  const shown = visibleSessions(list, all)
  const gone = profile.sessions?.gone ?? 0
  return h(
    Section,
    { title: t(words, 'sess.title'), detail: t(words, 'sess.detail') },
    h(
      ui.SettingsGroup,
      null,
      ...(list.length === 0 ? [h(ui.PreferenceRow, { key: 'none', title: t(words, 'sess.none') })] : []),
      ...shown.map((session) =>
        h(ui.PreferenceRow, {
          key: session.id,
          icon: h(Dot, { tone: sessionTone(session) }),
          title: sessionTitle(session),
          subtitle: sessionDetail(words, session, now, { prompt: 80 }),
        }),
      ),
      shown.length < list.length || all
        ? h(ui.PreferenceRow, {
            key: 'more',
            title: all ? t(words, 'sess.less') : t(words, 'sess.more', { n: list.length }),
            onClick: () => setAll(!all),
          })
        : null,
      gone > 0 && editable
        ? h(ui.PreferenceRow, {
            key: 'gone',
            title: t(words, 'sess.gone', { n: gone }),
            subtitle: t(words, 'sess.gone.detail'),
            trailing: h(ActionButton, { profile, action: FORGET_GONE, label: actionLabel(words, FORGET_GONE.op) }),
            feedback: h(TaskLine, { profile, op: FORGET_GONE.op }),
          })
        : null,
    ),
  )
}

// ---------------------------------------------------------------- page-routing.js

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

const RoutingCard = ({ profile, now, editable }) => {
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

// ---------------------------------------------------------------- page-access.js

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

const AccessCard = ({ profile, editable }) => {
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

// ---------------------------------------------------------------- page-resume.js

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
const hourOptions = (current) =>
  [...new Set([...HOURS, ...(current ? [current] : [])])].sort().map((value) => ({ value, label: value }))

// The terminals offered: Warp and Terminal; a custom command only when it's
// already set, since it is written in a terminal.
const terminalOptions = (words, current) =>
  [...TERMINALS, ...(TERMINALS.includes(current) ? [] : [current])].map((value) => ({
    value,
    label: t(words, `terminal.${value}`) === `terminal.${value}` ? value : t(words, `terminal.${value}`),
    disabled: !TERMINALS.includes(value),
  }))

const ResumeCard = ({ profile, editable }) => {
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

// ---------------------------------------------------------------- page-listing.js

// Whether the agent shows on your Agents page, with List, Unlist or Create.
const ListingCard = ({ profile }) => {
  const words = useLang()
  const relay = useRelay()
  const [record, setRecord] = React.useState(null)
  const [readError, setReadError] = React.useState('')
  const [dialog, setDialog] = React.useState(null)
  const target = React.useMemo(() => targetsOf({ profiles: [profile] })[0] ?? null, [profile])
  const key = target ? `${target.agent}:${target.owner}` : ''

  const load = React.useCallback(
    async (signal) => {
      if (!relay.session || !target) return
      try {
        setRecord((await readRecords(relay.session, [target], signal))[target.agent])
        setReadError('')
      } catch (error) {
        if (!signal?.aborted) setReadError(error?.message || String(error))
      }
    },
    // `key` stands for `target`, which is new on every snapshot read.
    [relay.session, key],
  )
  React.useEffect(() => {
    setRecord(null)
    const controller = new AbortController()
    void load(controller.signal)
    return () => controller.abort()
  }, [load])

  if (!target) return null
  const name = profileNameOf(record?.profile) || short(target.agent)
  const refusal = refusalOf(relay, target)
  const plan = record ? planOf(record.head, record.profile, target) : null
  const state = !record
    ? readError
      ? t(words, 'list.readFailed', { error: readError })
      : t(words, 'list.checking')
    : plan.action === 'restore'
      ? t(words, 'list.listed')
      : plan.action === 'list'
        ? t(words, 'list.unlisted')
        : plan.action === 'create'
          ? t(words, 'list.missing')
          : t(words, `reason.${plan.reason}`, plan)
  const actions =
    plan && plan.action !== 'none'
      ? h(
          'span',
          { style: { display: 'inline-flex', gap: 'var(--space-1)' } },
          plan.action === 'restore'
            ? h(ui.Button, { size: 'sm', variant: 'ghost', onClick: () => void ctx.navigation.open(AGENTS_PAGE) }, t(words, 'action.view'))
            : null,
          h(
            ui.Button,
            {
              size: 'sm',
              variant: plan.action === 'restore' ? 'subtle' : 'prominent',
              disabled: Boolean(refusal),
              title: refusal ? t(words, refusal.code, refusal.params) : undefined,
              onClick: () => setDialog({ plan, head: record.head }),
            },
            t(words, `action.${plan.action}`),
          ),
        )
      : null
  return h(
    Section,
    { title: t(words, 'list.title') },
    h(
      ui.SettingsGroup,
      null,
      h(ui.PreferenceRow, {
        title: state,
        subtitle: refusal && plan && plan.action !== 'none' ? t(words, refusal.code, refusal.params) : undefined,
        trailing: actions,
      }),
    ),
    dialog
      ? h(ListingDialog, {
          plan: dialog.plan,
          head: dialog.head,
          target,
          name,
          onClose: () => setDialog(null),
          onDone: () => {
            setDialog(null)
            void load()
          },
        })
      : null,
  )
}

// ---------------------------------------------------------------- page.js

// The buzz-wake page: every agent this Mac runs, one at a time.

const refreshIcon = () =>
  h(
    'svg',
    { viewBox: '0 0 24 24', width: 16, height: 16, fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    h('path', { d: 'M20 11a8 8 0 1 0-2.3 5.7' }),
    h('path', { d: 'M20 4v7h-7' }),
  )

// The page while there is no agent to show.
const Placeholder = ({ read, words }) =>
  read.snapshot === undefined
    ? h(ui.LoadingRegion, { pending: true, label: t(words, 'card.loading') }, null)
    : read.snapshot === null || read.snapshot.error
      ? h(ui.EmptyState, {
          title: t(words, 'card.noCli'),
          description: t(words, 'card.noCli.detail'),
          icon: terminalIcon(),
          action: h(ui.Button, { onClick: () => void store.refresh(), loading: read.loading }, t(words, 'action.retry')),
        })
      : h(ui.EmptyState, { title: t(words, 'card.none'), description: t(words, 'card.none.detail'), icon: terminalIcon() })

const AgentView = ({ profile, read, now, editable }) => {
  const words = useLang()
  if (profile.error) return h('p', { role: 'alert', style: { margin: 0, color: 'var(--text-danger)' } }, t(words, 'page.unreadable', { error: profile.error }))
  return h(
    'div',
    { style: stack() },
    h(StatusBar, { profile, read, now, editable }),
    editable ? null : h('p', { style: { margin: 0, color: 'var(--text-secondary)' } }, t(words, 'page.readOnly')),
    h(
      'div',
      { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', gap: 'var(--space-6)' } },
      // Two columns, one when the page is narrow.
      h(
        'div',
        { style: { ...stack('var(--space-6)'), flex: '999 1 520px', minWidth: 0 } },
        h(RoutingCard, { profile, now, editable }),
        h(SessionsCard, { profile, now, editable }),
      ),
      h(
        'div',
        { style: { ...stack('var(--space-6)'), flex: '1 1 320px', minWidth: 0 } },
        h(HealthCard, { profile, now, editable }),
        editable ? h(Checkup, { profile }) : null,
        h(AccessCard, { profile, editable }),
        h(ResumeCard, { profile, editable }),
        h(ListingCard, { profile }),
      ),
    ),
    h('span', { style: { color: 'var(--text-tertiary)' } }, t(words, 'st.version', { commit: profile.commit || '?', ago: ago(words, now - read.at) })),
  )
}

const ManagerPage = ({ navigation }) => {
  const words = useLang()
  const read = useSnapshot()
  const now = useNow()
  const routed = routedAgent(navigation)
  const [picked, setPicked] = React.useState(routed)
  // A new visit with an agent in its link selects that agent.
  React.useEffect(() => {
    if (routed) setPicked(routed)
  }, [routed, navigation?.openingId])
  if (!hasUi) return h('p', null, 'Needs Buzz 1.0.19 or newer.')
  const profiles = read.snapshot?.profiles ?? []
  const choices = profiles.map((entry, index) => ({ value: entry.agent || `profile-${index}`, label: entry.error ? entry.slug || '?' : agentLabel(entry) }))
  const index = Math.max(0, choices.findIndex((choice) => choice.value === picked))
  const profile = profiles[index] ?? null
  return h(
    'div',
    { style: { height: '100%', overflowY: 'auto' } },
    h(
      'div',
      { style: { ...stack(), maxWidth: 1180, margin: '0 auto', padding: 'var(--space-6)' } },
      h(ui.PanelHeader, {
        title: 'buzz-wake',
        actions: h(ui.IconButton, { icon: refreshIcon(), 'aria-label': t(words, 'action.refresh'), title: t(words, 'action.refresh'), loading: read.loading, onClick: () => void store.refresh() }),
      }),
      h(
        'div',
        { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 'var(--space-3)' } },
        h('p', { style: { margin: 0, color: 'var(--text-secondary)' } }, t(words, 'page.intro')),
        choices.length > 1
          ? h(ui.Tabs, {
              variant: 'segmented',
              size: 'sm',
              label: t(words, 'page.agents'),
              items: choices,
              value: choices[index].value,
              onValueChange: setPicked,
            })
          : null,
      ),
      profile ? h(AgentView, { profile, read, now, editable: canAct(read.snapshot) }) : h(Placeholder, { read, words }),
    ),
  )
}

// ---------------------------------------------------------------- page-badge.js

// The dot on the sidebar's buzz-wake row: the worst level of any agent.
const PageBadge = () => {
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

// ---------------------------------------------------------------- settings-card.js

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
const SettingsCard = () => {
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

// ---------------------------------------------------------------- tour.js

// Once per person: a nudge to list an agent this Mac runs that isn't listed.
const startListingTour = (notices, tours) => {
  tours.declare({ key: TOUR_KEY, kind: 'welcome' })
  ctx.effect(() => {
    const controller = new AbortController()
    let stopTour = () => {}
    let withdraw = () => {}
    const timer = setTimeout(async () => {
      try {
        await store.refresh()
        const relay = ctx.relay.snapshot()
        const targets = targetsOf(store.get().snapshot).filter((target) => !refusalOf(relay, target))
        if (targets.length === 0 || controller.signal.aborted) return
        const records = await readRecords(relay.session, targets, controller.signal)
        const pending = targets.find((target) => planOf(records[target.agent].head, records[target.agent].profile, target).action === 'list')
        if (!pending || controller.signal.aborted) return
        const name = profileNameOf(records[pending.agent].profile) || short(pending.agent)
        let shown = false
        const show = async () => {
          if (shown || tours.current() !== TOUR_KEY) return
          shown = true
          const words = currentLang()
          const picked = await notices.show(
            {
              title: t(words, 'tour.title', { name }),
              description: t(words, 'tour.body'),
              actions: [
                { id: 'list', label: t(words, 'tour.list'), prominent: true },
                { id: 'later', label: t(words, 'tour.later') },
              ],
            },
            { signal: controller.signal },
          )
          if (controller.signal.aborted) return
          tours.end(TOUR_KEY)
          if (picked === 'list') void ctx.navigation.open(pageTarget(pending.agent))
        }
        stopTour = tours.subscribe(() => void show())
        withdraw = tours.request(TOUR_KEY)
        void show()
      } catch {
        // A nudge that can't be worked out is just not shown.
      }
    }, TOUR_DELAY_MS)
    return () => {
      clearTimeout(timer)
      controller.abort()
      stopTour()
      withdraw()
    }
  })
}

// ---------------------------------------------------------------- apply.js

// What Desktop calls: the services the plugin needs, and apply, which
// registers everything.

const inject = ['react', 'relay', 'agents', 'settingsCards', 'host', 'navigation', 'pages', 'notifications']

function apply(context) {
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

export {
  PLUGIN_ID,
  TYPE_ID,
  RUNTIME,
  CONFIRM_DELAY_MS,
  ARCHIVE_UNDO_WINDOW_S,
  WAIT_MS,
  POLL_MS,
  HIDDEN_POLL_MS,
  WATCH_DELAY_MS,
  TOUR_DELAY_MS,
  LANG_KEY,
  TOUR_KEY,
  SETTINGS_CARD,
  AGENTS_PAGE,
  HEX64,
  REPLACED_TAGS,
  STRINGS,
  resolveLang,
  t,
  ago,
  span,
  sentences,
  nowSeconds,
  short,
  hostOf,
  runtimeOf,
  headOf,
  profileOf,
  listingOf,
  attestedBy,
  profileNameOf,
  creationOf,
  restoreOf,
  planOf,
  refusalOf,
  waitDelivery,
  readHead,
  readRecords,
  readNames,
  writeAndVerify,
  parseSnapshot,
  targetsOf,
  profileFor,
  workingOf,
  statusOf,
  describeStatus,
  createSnapshotStore,
  createArchiveMemory,
  undoDecision,
  removeMessage,
  watchArchives,
  createRemove,
  ACT_PROCESS,
  canAct,
  createLineFramer,
  parseActLine,
  actOutcome,
  startAct,
  quietHoursText,
  ruleRequest,
  ruleDeleteRequest,
  defaultRequest,
  resumeRequest,
  accessRequest,
  actionRequest,
  undoRequest,
  pubkeyFrom,
  npubOf,
  shortNpub,
  createTasks,
  taskKey,
  levelOf,
  worstLevel,
  problemsOf,
  sessionTitle,
  sessionShortTitle,
  sessionDetail,
  verdictOf,
  receivingOf,
  faOf,
  errorText,
  doneText,
  taskText,
  PAGE_ID,
  PAGE_ICON,
  validateRoute,
  pageTarget,
  routedAgent,
  sessionSelector,
  sessionName,
  routingRows,
  channelName,
  selectorText,
  targetText,
  pickerChoices,
  channelsToAdd,
  ALERT_CATEGORY,
  ALERT_AFTER_S,
  stepProblems,
  alertOf,
  createAlerts,
  createLanguage,
  React,
  h,
  ui,
  ctx,
  hasUi,
  store,
  language,
  tasks,
  bindHost,
  currentLang,
  useLang,
  useChoice,
  useSnapshot,
  useTasks,
  useRelay,
  useNow,
  ourAgents,
  agentLabel,
  TONE_COLOR,
  stack,
  copy,
  icon,
  copyIcon,
  terminalIcon,
  TerminalGlyph,
  Dot,
  CopyButton,
  StatusHero,
  Section,
  runAction,
  saveChange,
  useSaving,
  ActionButton,
  TaskLine,
  ACTION_LABEL,
  actionLabel,
  ListingDialog,
  IdentityTab,
  doingOf,
  OverviewTab,
  StatusBar,
  HealthCard,
  orderChecks,
  Checkup,
  visibleSessions,
  SessionsCard,
  RoutingCard,
  AccessCard,
  hourOptions,
  terminalOptions,
  ResumeCard,
  ListingCard,
  ManagerPage,
  PageBadge,
  SettingsCard,
  startListingTour,
  inject,
  apply,
}
