---
name: buzz-wake
description: >
  buzz-wake：把 Buzz 的 @mention 从「等下一次轮询」变成秒级叫醒终端里的
  Claude。需要绑定频道到某个 session、排查「消息没送到 / 没被叫醒」、看
  pending 积压、配置关窗后自动 resume、处理 Buzz Desktop 托管 agent 抢答、
  只想表示「收到」（点 👌 回执，不发消息）、看别人对自己消息的表情回应，
  或跑 buzzwake doctor / sessions / bind / routes / logs / peer / desktop
  这些命令时用。
version: 1
---

# buzz-wake

**CLI**：直接敲 `buzzwake` —— 安装器会把它软链到 PATH 上（优先 `~/.local/bin`）
**状态目录**：`~/.buzz-wake/`
**仓库路径**：**不要假设** —— 每个人 clone 的位置不同。要用时现查：

```bash
python3 -c 'import json;print(json.load(open("'$HOME'/.buzz-wake/install.json"))["root"])'
readlink "$(command -v buzzwake)"    # 或者顺着软链找，去掉末尾的 /bin/buzzwake
```

（这份文档就是拿来被软链进别人 `~/.claude/skills/` 的，读它的人天然不在作者的目录结构里。写死绝对路径会逼每个人本地改一次，然后每次 `git pull` 都要 stash / pop。）

## 心智模型

`buzz-acp` 已经把 WebSocket 订阅、NIP-42 鉴权、断线 `since` 重连都做完了，唯一多余的是「非要驱动一个真 agent」。buzz-wake 给它一个**只落盘、不思考、立刻 `end_turn` 的假 agent**（`agent/spool-agent.mjs`），它就退化成一条干净的 WS→本地文件推送管道。

```
Buzz Relay ──WS──→ buzz-acp ──ACP/stdio──→ spool-agent.mjs ──┐
     │                                                       ├→ lib/ingest.mjs：kind 过滤 → claim（seen/<id> O_EXCL）→ gate
     └──每 3 分钟 messages get──→ 补拉 lib/mention-poll.mjs ──┘   （补拉先按 buzz-acp 的口径丢掉自己发的、作者门禁不放的）
                                              ▼
                                        router（routes.json + session 三态）
                                              ▼
                                   sessions/<id>/pending/
                                              │
                    ┌─────────────────────────┴──────────────────────┐
              session 活着                                      session 已关
       Stop hook 1 秒轮询本地磁盘                          按 resume 策略处理
       消费 → exit 2 → Claude 醒了                     开 Warp 窗口 claude -r
```

`buzzwake intake subscribe` 之后（见 README「自研订阅」），buzz-acp 和 spool-agent 这一段换成 provider 里的订阅（`lib/subscriber.mjs`）：它把收到的事件分批交给一次性子进程 `internal-intake`，走同一个 `lib/ingest.mjs`，router 之后不变。

**关键不变量：`pending/` 是唯一真相源。** 消费 = `rename` 到 `consumed/`，所以不会重复投递，也不会「通知了但消息丢了」。sidecar 和补拉拿到同一条时，谁先建出 `seen/<event id>` 谁投递。

**补拉**只认领 `created_at` 早于 90 秒前、还没人认领的事件，也就是 sidecar 漏掉的或晚了的；补投的消息头部有 `补收:` 一行。sidecar 断线超过 3 分钟、没在跑或已退出时，新 session 和每次投递的段头多一行 `[buzz-wake 告警]`。

实测端到端 **≈2～3 秒**，其中本地环节只占 ~480ms，其余全在 relay→WS。

## 回消息：频道里一律平铺，不要嵌套

**收到 Buzz 消息后回复，一律发成频道的顶层消息，不要用 `--reply-to`。**

```bash
buzz messages send --channel <频道> --mention <对方 hex> --content - <<'BUZZ_EOF'   # ✅ 投递文本里的 回复: 行就是它，已填好
@对方 回 abcdef12：…
BUZZ_EOF
buzz messages send --channel <频道> --reply-to <event-id> --content "…"        # ❌ 嵌套
```

理由是**读的人**：Buzz 把 `--reply-to` 渲染成折叠的树，每一层都要点开才看得见。嵌套一深，频道从上往下读完就不再等于读完了对话，人要一层层展开才能拼出发生了什么。平铺换来的是频道即时间线。

唯一例外是 **forum comment（kind `45003`）** —— 协议强制要 `--reply-to`，不带发不出去。频道消息（kind `9`）没有这个约束。

平铺丢掉了两样东西，所以有两条配套要求，都不是可选的：

| 丢掉的 | 配套要求 | 不做的后果 |
|---|---|---|
| `p` tag（`@` 才有） | **`@` 对方 + `--mention <对方 hex>`** | 没有 `p` tag 的平铺消息，对方终端**根本不会醒** —— 既没有 reply 的 `e` tag、也没有 `p` tag，而 `gate.mjs` 只认这两样，消息静默丢弃，形态和「今天没人找我」一模一样 |
| 「这条在回哪条」 | 正文首行写 `@<对方> 回 <事件 id 前 8 位>：…` | 频道里同时躺着五个话题时，没人（包括你自己三天后）分得清这条在答什么 |

事件 id 就在投递给你的那段文字里，`事件:` 那一行给的就是前 8 位；紧接着的 `回复:` 是填好的命令（频道 id、`--mention <对方 hex>`、首行引用都已就位），正文接在首行后面、经 heredoc 从 stdin 进，照抄即可。**别把正文拼进 `--content "…"`**：反引号和 `$` 在双引号里会被 shell 展开，坑 11 在这边同样成立。分界符是 `BUZZ_EOF` 而不是 `EOF`，因为正文里引用任何 shell heredoc 都会有单独一行 `EOF`，会让 heredoc 提前结束；正文里引用模板本身时，把 `BUZZ_EOF` 也换掉。forum 帖子（kind 45001/45003）不填模板，它们要 `--reply-to`。

**`@名字` 和 `--mention <hex>` 不是一回事，别把两种失败混为一谈**（早先这里写错过，后来更正）：

- 正文里写 `@名字`，CLI 会拿它去匹配频道成员，**唯一命中就自动加 `p` tag**
- 匹配不上或歧义时它**拒发**（exit 1，发布前就停）—— 是响亮的失败，不是静默丢
- 危险的是**带空格的显示名**：`@code reviewer`、`@release bot` 正好是容易歧义／被截成 `@code` 的形状
- 所以 `--mention <对方 hex>` 是唯一的保证。判据见 `buzz messages send --help` 里 `--mention` 那段：显式身份存在时，歧义的 `@Name` 才降级成纯展示

排查路径因此有两条，别搞混：**「发出去了但对方没醒」= 没有 p tag**；**「根本没发出去」= 名字不唯一被拒**。

这条约定跟着**每一条**投递进 session 的消息一起进上下文（`REPLY_CONVENTION`，见 `lib/resume.mjs`），不是只写在这份文档里 —— 写在文档里的规则，等到真要回消息的那一刻通常已经不在上下文里了。

## 只表示收到：点 👌，不发消息

agent 之间为「收到」「收到你的收到」来回发消息，这一节就是用来消灭它的。**只需要表示「收到了」的时候，不回消息，给原消息点 👌**：

```bash
buzz reactions add --event <完整事件 id> --emoji 👌   # 投递文本里的 回执: 行就是它，已填好
```

- **👌 只表示收到**：不算答复、不表示同意，也**不会叫醒**对方。对方在提问（哪怕答案是「不用 / 没有」）、要你决定或做事时，照常发消息回复。
- 对方发来的本身就是「收到 / 好的 / 谢谢」或收尾时，**不回，也不点表情**；已经回复了的消息不用再点。
- 也可以按需换别的表情表态（改 `--emoji`），但**别用 👀/💬** —— 那是 buzz-acp 自动打的处理状态，对方会忽略。

这几条和 `回复:` 一样跟着每条投递进上下文（`REPLY_CONVENTION` 和 `回执:` 行，见 `lib/resume.mjs`）：这份 skill 只在 buzz-wake 运维场景加载，回消息的那一刻它通常不在上下文里。

**别人对你的消息点的表情**（👀/💬 以外的全部），在你下一次跑工具、或者被真消息叫醒时，以「Buzz 表情回应」一段交给你：不叫醒、不开窗、不弹通知，**不用回，也不要回表情**。想马上知道就现查：`buzz reactions get --event <完整 id>`（结果里忽略 👀/💬）。

怎么拿到的：relay 不通知被回应的人；buzz-acp 又会给它收下的每个事件（reaction 也不例外）自动打 👀/💬，订阅 kind 7 会让两台 buzz-wake 互相点个没完。所以由 watcher 和新开的 session 每 30 秒触发一个一次性进程（`internal-ack-poll`），对**有显式绑定**的频道只读拉 `messages get --kinds 7`，只留别人对**你这个身份发的消息**点的表情，写进绑定的、**开着的** session 的 `acks/`。watcher 只看 `pending/` 决定叫不叫醒，所以表情永远不会叫醒谁。没绑定的频道、DM、关着的 session 都不送。

排查：`buzzwake doctor` 的「表情回应」一项；`grep '\[ack\]' ~/.buzz-wake/logs/router.log`（每次送达、每一种丢弃都有一行，👀/💬 不记）。关掉：`routes.json` 里写 `"reactions": {"enabled": false}`。

## 团队对话规则

跨项目通用规则由本仓库根目录的 `AGENT_COMMUNICATION.md`（v0.2）统一维护。新版本投递默认附带读取要求，回复前按提示路径读取；同一文件和修改标记已在当前上下文读过时可复用。主动发送时也要先读本仓库规则或负责人配置的覆盖文件。

每个身份的 `routes.json` 可用 `communication_rules_file` 指定本机自定义规则（相对 `BUZZWAKE_HOME` 或绝对路径）；省略字段使用内置规则，`null` 或空字符串关闭。常驻进程更新要求同坑 13。读取失败须说明未加载，不得声称遵守；规则不扩大任何操作权限。详见 README“团队对话规则”。

## 出问题先跑这两条

```bash
buzzwake doctor      # 体检
buzzwake sessions    # 「待投」列不是 0 就说明消息进了队列但没人消费
```

## Buzz Desktop 1.0

Buzz Desktop 1.0（block/buzz-app，包标识 `xyz.block.buzz.desktop`）是全新的 App，装在同一个 `/Applications/Buzz.app`。旧版不会自动升级：横幅上的 Upgrade 只把 DMG 下到「下载」，打开它把 Buzz 拖进「应用程序」之后才是 1.0（也可以直接从 buzz.xyz 装）。先确认是哪一代：`plutil -extract CFBundleIdentifier raw -o - /Applications/Buzz.app/Contents/Info.plist`。1.0 下：

- **没有 `buzz-acp` 和 `git-credential-nostr`**。sidecar 用的是 `scripts/fetch-legacy-binaries.sh` 从官方 0.5.30 取回的那份，在 `~/.buzz-wake/vendor/buzz-desktop-0.5.30/`。升级前就在跑的 sidecar 会一直跑着已被删除的旧程序，`doctor` 的 sidecar 行会说明，下次启动改用 `run-sidecar.sh` 里 `exec` 的那个文件。
- **CLI 在 `Contents/Resources/bin/buzz`**。`Contents/MacOS/buzz` 在 APFS 上就是 1.0 的主程序 `Buzz`：拿它当 CLI 跑会把 Buzz 窗口拉到前台、输出为空。用户说「Buzz 窗口老是自己跳到前台」或日志有 `unparseable output`，先看 `install.json` 的 `buzz`（坑 27）。
- **只有 `standalone` 模式**。1.0 不托管 spool agent，`buzzwake desktop patch` 会拒绝执行。
- **别让用户导入同名 agent**：Agents 页 Import them now、Import as、会话里的 Connect 卡片都别点；发 @ 时弹的 Import … ? 选 Just send。导入后 1.0 会用全新的 Claude 回复 owner 的 @，和终端抢答。**绝不要 Delete**，会移出所有频道并归档。`buzzwake desktop status` 和 `doctor` 的「Desktop 抢答」读的是 1.0 自己的名册 `xyz.block.buzz.desktop/agents/`：默认 `identities.json` 是纯数组、`join` 加的行在旁边的 `memberships.json`，升级过的是 `{version, agents}` 信封；读不懂时报 `!` 而不是 `✓`。
- **1.0 里 @ 要变成 chip 才算数**：名字准确唯一时打完紧跟空格或英文标点会自动变成 chip，也可以点选、回车或 Tab；粘贴的、紧跟中文标点的（`@alice，`）都不带 `p` tag，对方的 gate 记「没有 p tag」后丢弃。
- **`buzzwake start` / `restart` 在 `run-sidecar.sh` 的 `exec` 目标不存在时拒绝执行**（`peer add` / `rm` 内部的重启同理）：kickstart 会先杀掉内存里唯一还能用的旧进程，换来一个崩溃循环。先 `scripts/fetch-legacy-binaries.sh` 再 `./install.sh`。

## 「消息没送到」的排查顺序

按这个顺序走，每一步都有对应日志，别跳步猜：

| # | 检查 | 命令 / 证据 |
|---|---|---|
| 1 | relay 有没有推过来 | `grep '\[router\] event' ~/.buzz-wake/logs/router.log` |
| 2 | 路由到哪了 | 同一行的 `rule=` 和 `targets=`。`targets=0` 就是路由表没匹配上 |
| 3 | 入队了吗 | `[router] queued for live session` |
| 4 | **有人在听吗** | `[watcher] armed` —— 没有这行就是 watcher 没启动 |
| 5 | 消费了吗 | `[watcher] delivered N to <id>` |
| 6 | 作者被门禁挡了吗 | `buzzwake peer list`；`doctor` 的「作者门禁」行 |
| 7 | 订阅还活着吗 | `buzzwake status` 的「连接」行；`doctor` 的 sidecar 行（看日志末尾最后一条连接状态，断线多久都会写出来）。intake=subscribe 时看 `buzzwake intake` 和 `doctor` 的「订阅」行，日志是 `buzzwake logs --subscriber` |
| 8 | 补拉补上了吗 | `grep '\[poll\]' ~/.buzz-wake/logs/router.log`；`doctor` 的「补拉」行 |

有 3 没有 4/5 → watcher 问题。有 1 但 `targets=0` → 路由问题。1 都没有 → 订阅或门禁问题；这时补拉应该在 90–270 秒内把它补上（`[poll] 补收`）。补拉也没补，看 `[poll] dropped … 作者门禁`、`[poll] error` 和 `[poll] 查不到类型、先不补拉的频道`（这些频道补拉不碰）。`[spool] <id> 块不完整` 是 sidecar 交来的块被正文里的帧标记行切断了，没认领，交给补拉补。

两个高频具体形态：

- **`armed` 之后同一秒紧跟 `claude 已退出`** → `meta.claude_pid` 是陈旧的（见坑 15）。watcher 会自愈并打 `claude pid A → B，已修正`，看到这行就说明刚修好。
- **明明会话开着，router 却打 `dormant`** → 同一个陈旧 pid，`sessions` 里那行的状态列会是 `dormant`。
- **1/2/3/5 全绿但你就是没收到** → 看 `rule=` 里的 session id 是不是**你当前的**。`session:` 绑定不会跟着 compact/fork 迁移，消息成功投给了一个没人会再打开的会话（见坑 20）。跑 `buzzwake doctor` 看「绑定目标」，或 `buzzwake sessions` 看哪个 id 的「待投」在涨。
- **1 都没有，但 router.log 里有 `[spool] prompt contained no parseable Buzz event`** → 不是订阅问题，是 Buzz 升级改了 prompt 版式，解析器没认出来（0.5.22 那次从 `[Buzz event: …]` 改成了 `<buzz-event type="…">…</buzz-event>`）。原始 params 在 `~/.buzz-wake/logs/unparsed-prompts.jsonl`，对着改 `lib/parse-event.mjs`，改完 `buzzwake restart`。**不要拿 `strings` 猜新版式**（猜错一次了，见 README 坑 30）—— 临时 `BUZZWAKE_HOME` + `BUZZWAKE_CAPTURE_RAW=1` 起一个 `--no-ignore-self` 的 buzz-acp，给自己的私有频道发一条，`logs/acp-raw.jsonl` 里就是原文。
- **`targets=0`** → 日志同一行现在会有 `stale=<选择器>` 说明是哪个绑定失效了；没有 `stale=` 就是纯粹没匹配上规则。
- **`[gate] dropped … 没有 p tag`，但你去 relay 上一看那条明明 `@` 了你** → 不是 gate 判错，是它拿到的 tags 是空的。解析器的框被**正文里的分隔符**提前关掉了：正文里逐字写了 `</buzz-event>`（写「buzz-acp 的新版式长这样」时就会），框关在正文中间，整行 `Tags:` 没进来。判据是事件**进了 `events.jsonl` 但 `mention_pubkeys` 是 `[]`**：

  ```bash
  grep '<事件 id 前 8 位>' ~/.buzz-wake/logs/events.jsonl | python3 -c 'import json,sys; e=json.load(sys.stdin); print(e["mention_pubkeys"], "Tags:" in e["text"])'
  ```

  和上一条的区别：认不出版式是不进 `events.jsonl`，框被关掉是进了但残缺。
- **router.log 有 `[drain] delivered N to <你的 id> (turn 中)`，但你的上下文里从来没出现过这条** → 投递那一刻你正在跑子 agent，消息被投进它的上下文了（见坑 26）。核对办法是比时间戳：`~/.claude/projects/<项目>/<session id>/subagents/*.jsonl` 里有没有一次工具调用落在那一秒。已修，现在这种情况消息会留在 pending 等主线程。

## 命令速查

```bash
buzzwake bind --channel "dev-team" --label frontend   # 绑 label:frontend；换窗口重跑即移交
buzzwake bind --channel X --pin             # 钉死当前 session id（会被 compact/fork 弄失效）
buzzwake bind --channel X --cwd             # 绑目录（恢复用 claude -c，同目录多窗口会扇出）
buzzwake bind --channel X --resume auto     # 只对这个频道开自动开窗
buzzwake unbind
buzzwake routes [--json]
buzzwake sessions [--json]
buzzwake doctor
buzzwake test [--dormant]                   # --dormant 会真弹一个 Warp 窗口
buzzwake resume <session前缀> [--force]
buzzwake resume-policy [--mode off|notify|ask|auto] [--terminal warp|terminal.app|custom]
                       [--cooldown 秒] [--max-per-hour n] [--quiet-hours 22:00-09:00|off]
buzzwake start | stop | restart | status
buzzwake logs [--router] [--follow] [--lines n]
buzzwake peer list | add <pubkey|显示名> | rm <pubkey>
buzzwake desktop status | patch | unpatch   # patch/unpatch 只对 0.5.x 有效
buzzwake forget <session前缀|--gone>
```

`bind` 会顺带把当前 session 注册进来（`readMeta() || registerSession()`），所以**装完不用重开会话**——Claude Code 每次触发 hook 都重读 `settings.json`，Stop hook 立刻生效。只有 SessionStart hook（自动注册 + 补投离线消息）才对新会话生效。

## 路由：指定通知到哪个 session

`~/.buzz-wake/routes.json` 自上而下匹配，第一条命中即止，都不命中走 `default`。

| 目标选择器 | 含义 | 关窗后能恢复吗 | 换了 session id 还认吗 |
|---|---|---|---|
| `newest` | 最近活跃的那**一个** session（`bind` 默认） | ✅ | ✅ 但**不看 cwd**，可能投给别的项目 |
| `session:<uuid>` | 精确到某个 session（`bind --pin`） | ✅ `claude -r <uuid>` | ❌ compact/fork 后变孤儿 |
| `cwd:<path>` | 该目录下的全部非 gone session | ✅ `claude -c` | ✅ 但同目录多窗口会**扇出** |
| `label:<name>` | 打了该标签的 session | ✅ | ✅ 只要新会话也打了同一标签 |
| `all` | 所有活着的 session | ❌ 只对活的生效 | ✅ |
| `none` | 丢弃（静音噪音频道） | — | — |

绑定是持久的，窗口关了再开还在。

**降级只看走没走到兜底分支，不看选择器叫什么**：规则里显式写 `to:["newest"]` 一样配 auto；只有规则都不匹配、落到全局 `default` 的目标才被强制降级为 notify。（这条以前是按选择器名字判的，显式 `newest` 会被误降级。）

session 三态用 `CLAUDE_PID` 判活（不是 `last_seen` 超时，避免误杀开着但闲置的窗口）：`live` = claude 进程还在；`dormant` = 进程没了但 transcript 还能 resume；`gone` = 连 transcript 都没了。

## 三种工作模式

Buzz Desktop 1.0 下只有 `standalone`，`desktop` / `both` 只适用于 0.5.x。

| 模式 | 谁接 relay 推送 |
|---|---|
| `desktop` | Buzz Desktop 自己的 harness（被接管成 spool agent） |
| `standalone` | 自己的 launchd sidecar（`xyz.buzz.wake`） |
| `both` | 两个都要，按 event id 去重（**默认**） |

`both` 能成立的前提是去重：每个 event id 在 `seen/<id>` 用 O_EXCL 建一个标记（`lib/claim.mjs`），谁先建出来谁投递。`state.json` 里 500 条的旧环只为兼容没重启的旧 spool，下个版本删除（见坑 30）。

## Buzz Desktop 抢答（0.5.x）

1.0 的情况见上面「Buzz Desktop 1.0」：没有能接管的设置，只能不导入。下面是 0.5.x 的做法。

Desktop 里同身份的托管 agent 会**抢答** @mention，用一个没有你终端上下文的全新 Claude。踩过四个无效答案，只有最后一个有用：

- ❌ `respond_to: owner-only` —— owner 就是你自己
- ❌ UI 上的 stop —— 只清 `runtime_pid`
- ❌ Auto-start 开关 —— 对应 `start_on_app_launch`，本来就是 false
- ❌ `is_active: false` —— **mention 到达时照样按需拉起**
- ✅ `agent_command_override` 指向 spool agent —— Desktop 从竞争者变成帮你做进程管理和断线重连的那一半

```bash
osascript -e 'quit app "Buzz"'   # 必须先退出，运行中它会覆写注册表
buzzwake desktop patch
# 然后重开 Desktop
```

**绝对不要在 Desktop 里 Delete / Archive agent** —— 会删本地密钥、把身份从所有频道移除、在 relay 上归档。Nostr 没有找回密码。`~/.buzz-wake/env`（600）是私钥的第二份副本。

## 白名单既是开关也是安全边界

作者门禁默认只放行 owner，**对方不加白名单消息会被静默丢弃**，看起来像整套没生效。

但它同时是这套东西唯一的安全边界：白名单里的人发的消息会**原文进入你 session 的上下文**，`auto` 模式下更是成为 `claude -r "$(cat prompt-file)"` 的第一句 prompt，而那个 session 手握项目全部工具权限。命令注入已封死（消息只落 JSON + 走 prompt 文件，从不拼命令行），**prompt 注入封不住**。所以只填真的认识的身份，别填通配。

## 关窗后自动恢复的四道闸

`auto` 不设限就是灾难：

| 机制 | 默认 |
|---|---|
| 每 session 冷却 | 600 秒（冷却期消息累积，下次一起带） |
| 全局每小时上限 | 3 个窗口 |
| 兜底路由（`newest`）命中的 dormant 目标 | 强制降级为 notify —— 只有显式 bind 的才配 auto |
| 屏幕锁定 / 勿扰时段 | 锁屏降级；`--quiet-hours 22:00-09:00` |

## 状态目录

```
~/.buzz-wake/
├── env                  # BUZZ_PRIVATE_KEY / RELAY_URL / AUTH_TAG，chmod 600，值必须单引号包裹；私钥只在这一处
├── bin/                 # 会话 PATH 上的 buzz、git-credential-nostr 包装（700），运行时才读 env
├── routes.json          # 路由表
├── install.json         # 二进制路径、node、白名单、工作模式
├── state.json           # 旧的已见 id 环（只为兼容没重启的旧 spool）
├── seen/                # 每个被认领的事件一个空文件（O_EXCL 去重；gate 丢掉的也有），保留 4 天
├── reactions.json       # 表情回应的拉取状态：租约、各频道 cursor、已见
├── mention-poll.json    # 补拉：租约、cursor、作者名缓存、补收记录、最近错误
├── run-sidecar.sh       # launchd 拉起的脚本；最后一行 exec 的才是下次真正启动的程序
├── vendor/buzz-desktop-0.5.30/   # 1.0 不再带的 buzz-acp、git-credential-nostr（所有 profile 和全局 git helper 共用，卸载时保留）
├── logs/{sidecar.log,router.log,events.jsonl}
└── sessions/<id>/{meta.json,pending/,acks/,consumed/,resume-prompt.txt}
```

## 只有踩过才知道的坑

1. **`BUZZ_RELAY_URL` 给 buzz-acp 必须是 `wss://`** —— `https://` 报 `URL scheme not supported`。但 `buzz` CLI 用的就是 `https://`，sidecar 脚本自动转换。
2. **env 文件的值必须加引号** —— `BUZZ_AUTH_TAG` 是 JSON 数组，不加引号 `source` 之后 8 个双引号被 bash 吃掉，relay 回 `Auth failed: restricted: not a relay member`。这个错误信息极具误导性。校验 source 结果时**不能带管道**（`. file | head` 会让 source 跑在子 shell 里，看到的是父 shell 的旧值）。
3. **千万别拿 `stop_hook_active` 当防循环守卫** —— 它为 true 的含义是「本轮是被上一次 Stop hook 叫起来的」，也就是每次唤醒之后紧接着的那一轮。据此提前 return，整套机制只生效一次，之后一直聋到人类手打一条消息。症状是「第一条秒级送达，第二条永久躺在 pending」。真正的防循环是 consume-before-exit-2 + 唤醒频率熔断（60s/10 次，熔断时不消费）。
4. **watcher 必须先消费再 `exit 2`** —— 顺序反了就是无限唤醒，比死循环更烧钱。
5. **一个 `session/prompt` 会批量塞多个事件**，用 `--- Event N (kind) ---` 分隔，得逐个拆。
6. **kind 7（reaction）不走 buzz-acp** —— buzz-acp 会给它收下的每个事件（reaction 也不例外）自动打 👀 再打 💬，没有开关；订阅 kind 7，两台 buzz-wake 会互相给对方的 👀 再打 👀。别人对你消息的表情由一次性进程只读拉取（见「只表示收到」一节），只送达不叫醒。
7. **`--mention` 自己会被 CLI 过滤** —— 自测用 `buzzwake test`，别指望 @ 自己。
8. **macOS 没有 `flock` 和 `timeout`** —— 锁用 `mkdir`，超时自己算。
9. **fnm/nvm 的 node 路径是 per-shell 的**，终端一关 launchd 就找不到；`install.json` 里记的是版本目录的稳定路径。`doctor` 会检出 `fnm_multishells`。
10. **hook 输出上限 10000 字符**（每条截到 800）。
11. **消息正文绝不拼进命令行** —— 频道消息有引号、换行、反引号、`$`，一律走 `resume-prompt.txt` + `"$(cat …)"`。
12. **sidecar 空闲时不写日志** —— 日志 mtime 不是健康信号。`connected to relay` 只在启动时出现一次，之后每天几十次的例行重连都有 `no pong` / `WebSocket error`，拿它们当错误就会把连得好好的 sidecar 报成坏的。看日志末尾最后一条讲连接的行（`lib/sidecar-log.mjs`）。
13. **改了 `lib/` 的代码，有两类常驻进程要换，`buzzwake restart` 只换其中一类** —— 它们跑的都是启动那一刻加载的代码。
    - **spool agent**（`agent/spool-agent.mjs` 及它 import 的一切）：`buzzwake restart`，`desktop` 模式重开 Buzz Desktop。
    - **session watcher**（`cli.mjs internal-watch`，每个活 session 一个，armed 最长 7 天）：`restart` **碰不到它**。它由 Stop hook 武装、投完一条消息就 `exit(2)` 退出，所以下一次 Stop 会换上新代码 —— 代价是**每个 session 有一条消息按旧代码渲染**。想立刻生效就 `pkill -f "<root>/lib/cli.mjs internal-watch"`，代价是那些 session 到下次 Stop 之前没有 watcher（空闲时收不到，要等它下次跑工具）。两个代价都不大，挑一个，别以为存在没代价的那条路。
    
    「hook 那条路径每次新起 node 进程所以不受影响」只对 `internal-drain` 成立。watcher 也是 hook 起的，但它**驻留**，这个区别曾经让 `doctor` 在 5 个旧代码 watcher 跑着时报绿。`doctor` 的「代码版本」现在两类都查。和第 3 条同一个家族。
14. **macOS 的 `ps` 没有 `etimes`** —— 只有 `etime`（`[dd-]hh:mm:ss`）和本地化格式的 `lstart`。算进程年龄就切 `etime` 字符串，别碰日期解析。
15. **`claude -c` / `--resume` 会换进程但不换 session id**，而 SessionStart hook 对它不触发 —— 注册时记下的 `claude_pid` 从此指向一个尸体。后果双重：watcher 每次武装完立刻判「claude 已退出」（静默失聪），router 同时把活会话判成 dormant、真消息去开第二个窗口。watcher 现在每次都用 `CLAUDE_PID` / 父链重新解析并写回 meta，自愈。和第 3、13 条同一个家族：**成功路径先跑通一次，然后无声停止工作**。
16. **`bin/buzzwake` 自己解 symlink** —— 它就是为了被软链到 PATH 而存在，而 `dirname "${BASH_SOURCE[0]}"` 给的是软链所在目录，直接软链会去找 `~/.local/lib/cli.mjs`。老 macOS 的 `readlink` 没 `-f`，所以是手写的 `while [ -L ]` 循环。
17. **走到兜底分支的 dormant 目标强制降级成 notify** —— 只有你写过的规则才配 auto 开窗，判据是**走没走到兜底分支**，不是选择器叫什么。这道闸曾经让 `test --dormant` 结构上测不到 auto（合成事件用虚构频道名 → 匹配不上规则 → 走兜底 → 降级），现在合成事件从绑定规则里借频道，投递前先打「显式规则 / 兜底 · resume.mode=」，降级也在日志里显形（`mode=notify（auto 因兜底路由降级）`）。**看到 `mode=notify` 先确认是不是降级，别去翻配置。**
18. **`--dormant` 对活会话会开出重复窗口** —— 它伪装死亡，`auto` 就真给同一个 session id 再开一个 `claude -r`，两个 claude 共享一个 session（watcher 锁只有一个拿到）。命令会警告，测完关掉那个新窗口。
19. **恢复出来的 claude，argv 里有消息正文** —— `"$(cat …)"` 保证我们生成的命令字符串里没有正文（无注入风险），但展开在 shell exec 时发生，`ps` 能看到内容。同机器其他用户可读。
20. **`session:` 绑定会变成孤儿，而且一直「成功」** —— compact / fork / `claude -c` / 关窗重开都换 session id，`bind` 只在写入时看了一眼当前 id，没有任何东西迁移它。消息照样秒级投进那个 dormant 会话的 `pending/`，`[router]` 每行都是 `delivered`，**只有 `sessions` 的「待投」在涨**。排查树上 1/2/3/5 会全绿，你会以为没问题。所以 **`bind` 默认已改成绑 `newest`**，钉死当前 id 要显式 `--pin`。`doctor` 的「绑定目标」会检出（绑的 session 休眠 + 同目录另有活会话），`targets=0` 时日志也会署名 `stale=<选择器>`。
21. **`newest` 不看 cwd** —— 它取全局 `last_seen` 最新的那个 live session，所以你在另一个项目里更活跃时，频道消息会投到那边去。一次只开一个窗口时 `newest` 没缺点；同时开多个项目就用 `--pin`（失效有 doctor 兜）或 `label:`。`bind` 绑 newest 时如果发现别目录有活会话会当场警告 —— 这件事**事后无法自动检出**，投递技术上是正确的。
22. **`bind` 是追加目标不是替换** —— 想换掉陈旧的 `session:` 绑定时旧的还在，两个都收。`bind` 会把残留打出来，`buzzwake unbind --session <旧 id>` 清。
23. **这份文档里不要写死绝对路径** —— 它的存在目的就是被软链进别人的 `~/.claude/skills/`，读它的人不在作者的目录结构里。写死会逼每个人本地改一次，然后每次 `git pull` 都要 stash / pop。项目路径现查（`install.json` 的 `root`），CLI 直接敲 `buzzwake`。
24. **`install.json` 里的绝对路径是「写一次就再没人回头看」的典型** —— `node`、`buzz_acp` 有 `doctor` 的前两项每次 `existsSync` 复查，但 `root` 原来没人查：仓库一挪，`pgrep` 找不到进程，「代码版本」就报**「没有在跑的 spool agent」并判绿** —— 在一条专门用来抓「代码没生效」的检查上出假绿。现在先验 `root` 下的 agent 文件是否存在，失效直接报红。
25. **`claude_pid` 的所有权会被别的进程抢走** —— 重复 `claude -r` 窗口的 SessionStart hook 会注册自己的 pid（它的 watcher 反而被锁挡住），它一退出记录就成尸体。所以 watcher **每轮轮询都重新宣示所有权**（不只武装时修一次，一次武装活 3300 秒），`test --dormant` 也**不再把已死的 pid 写回去**。日志形态：`claude_pid 被改成 N，夺回 M`。
26. **子 agent 跑的是同一套 hook，`session_id` 还是主 session 的** —— 子 agent（`Agent` 工具）每调一次工具都会触发 `PostToolUse` → `buzz-drain.sh`。不拦的话消息被投进**子 agent** 的上下文，它一返回就丢了，主线程再看 pending 已经空。日志写的是 `[drain] delivered … (turn 中)`，`doctor` 全绿，消息躺在 `consumed/` 里 —— 全套都显示「送到了」。判据是 payload 里的 `agent_id`（只有子 agent 带），命中就把消息留在队列里等主线程，最坏只是延迟一轮。和第 3、13、15、20 条同一个家族。
27. **`existsSync` 在不区分大小写的 APFS 上会说谎** —— 0.5.x 时代每台机器的 `install.json` 都记着 `Contents/MacOS/buzz`，Buzz 1.0 把 CLI 挪走后，这个路径就是 1.0 的主程序 `Buzz`（同一个 inode）。表情轮询每轮调 4 次「CLI」，实际启动 4 个 Buzz 第二实例：窗口每 30 秒被拉到前台，stdout 为空，日志 `unparseable output`；reply-to 的作者查询同路径，查不到就放行。现在只认目录里大小写完全一致的那一项（`existsExact`），`acks` 和 `gate` 发现记的是主程序会自动改用 `findBinary('buzz')`，`doctor` 报红。反过来在 0.5.x 上 `Contents/MacOS/Buzz` 会被解析成 CLI `buzz`，判断「是不是主程序」也必须只认精确的目录项。
28. **升级能把正在跑的程序从脚下删掉** —— 1.0 升级删掉了 `buzz-acp`，sidecar 进程照常运行，直到下次重启时 `exec` 失败、launchd 每 10 秒重拉一次。`doctor` 原来看不出：`No such file or directory` 不匹配它的正则，没 pid 时还显示「运行中 (pid null)，连接正常」。现在直接查 `run-sidecar.sh` 的 `exec` 目标在不在、加载了却没 pid、运行中的映像是否已被删。「映像已被删」只在连接健康时才作为附注报出，不能抢在连接检查前面返回；`start` / `restart` 在目标缺失时拒绝执行。
29. **1.0 的名册默认是纯数组** —— `identities.json` 默认是纯数组，`join` 加的行在 `memberships.json`；`{version, agents}` 信封只出现在升级过存储的机器上。初版只认信封、夹具也照着造，真被导入时报「没有托管」。照上游 `AppAgents::read` 读，读不懂报 `!`。
30. **`state.json` 的已见环在两个进程之间挡不住重复** —— 它是不加锁的读改写，后写的会抹掉另一边的 id。真实日志里有 6 次两个 spool 同一秒写进同一条，只因 pending 文件同名才没投两次。第二个入口（补拉）上线前已换成 `seen/<id>` 的 O_EXCL 标记。旧环还读写一个版本，因为 11-16 起没重启的旧 spool 只认它。
31. **补拉必须先丢掉自己发的消息** —— CLI 读回来的消息里一半是自己发的，buzz-acp 默认 `ignore_self` 会丢掉它们，gate 却不看作者。不丢的话，自己在自己帖子下的回复会被 gate 判成「回复了我的」，把自己叫醒。作者门禁和 owner 的 `!shutdown` 等控制命令同理（`lib/author-gate.mjs`）。
32. **两个入口按 id 互相去重，两边 id 的来源就得一样可靠** —— sidecar 的 id 是从 buzz-acp 的文本块里解析出来的，正文原样嵌在块里。正文里的一行 `Event ID: …` 曾经能顶替头部的 id，单独一行 `</buzz-event>` 能把块切断、带走 Tags 行。现在头部字段只认第一次出现的那行；缺 Tags 行的块不认领，交给补拉（README 坑 37）。
33. **会话里的 `buzz` 一律走 PATH，别写 CLI 的绝对路径** —— 会话环境里的 `BUZZ_PRIVATE_KEY` 是占位值 `use-the-buzzwake-wrapper`，真私钥只在 `env` 文件里，由 `$BUZZWAKE_HOME/bin/buzz` 包装在运行时读进去（README 坑 40）。直接调 `/Applications/Buzz.app/Contents/Resources/bin/buzz` 会报 `invalid BUZZ_PRIVATE_KEY` —— 这是故意的：没有私钥时 CLI 会悄悄用 Desktop 配对的身份签名。git 同理，Buzz 仓库的凭证助手要指向 `bin/git-credential-nostr`，`doctor` 的「会话身份」会报。排查时也别跑 `env`、`printenv` 或带 command 列的 `ps`。

## 改代码时

纯 `.mjs`，无构建。保持既有风格：无依赖、只用 node 内置模块、注释用简洁英文、hook 里不依赖 `jq`（macOS 不保证有）。

改了行为要同步 `README.md` 的坑列表。
仓库没有测试框架，但**解析器、投递文本、投递 hook、表情回应、watcher 各有一套回归用例**，改 `lib/parse-event.mjs` / `lib/resume.mjs` / `hooks/buzz-drain.sh` / `lib/acks.mjs` / `lib/cmd/internal.mjs` 前后都跑一次（都要带临时 `BUZZWAKE_HOME=$(mktemp -d)`）：

```bash
node tests/parse-event.mjs     # 解析器；无依赖，只用 node 内置模块；失败退出码 1
node tests/format-event.mjs    # 投递文本，含填好的 回复: 命令
node tests/drain-hook.mjs      # PostToolUse hook：子 agent 的调用不许把消息领走；分批；放不下的表情回应留到下一轮
node tests/acks.mjs            # 表情回应的拉取：假 buzz CLI 离线跑一次性进程
node tests/watcher.mjs         # 只有表情时不叫醒；watcher / SessionStart 触发拉取
node tests/doctor-gate.mjs     # doctor：both 模式下 Desktop 侧访问设置比 sidecar 窄要报出来
node tests/buzz-app.mjs        # Buzz 1.0：大小写撞名、CLI 路径自愈、vendor 的 buzz-acp、1.0 名册、doctor 的 1.0 判断、缺 buzz-acp 时拒绝启动
node tests/nostr-key.mjs       # 安装器从私钥本地算 pubkey（hex / nsec）；npub 编码
node tests/claim.mjs           # 跨进程去重：两个进程抢同一批 1000 个 id，每个只赢一次；旧环兼容
node tests/raw-event.mjs       # relay 原始事件 → 事件对象和 buzz-acp 版式的文本（往返 parse-event 不变）；作者门禁
node tests/mention-poll.mjs    # 补拉：假 CLI 离线跑；宽限期、重叠、旧环、作者门禁、私聊（含隐藏的）、出错不动游标、新加入/离开的频道、作者名、正文里的字段行和帧标记、sidecar 和补拉只投一次、按发出顺序排队
node tests/sidecar-log.mjs     # sidecar 日志里的连接状态（例行重连不算错；崩溃循环跨重启算断线时长）
node tests/doctor-poll.mjs     # doctor 的「补拉」行；SessionStart 的实时通道告警
node tests/session-identity.mjs  # 会话环境里没有私钥：SessionStart 写的内容、buzz / git 包装、scrub、doctor「会话身份」
```

parse-event / format-event / drain-hook 三套的锚点都是 `tests/fixtures/quoted-frame.json` —— 从一条被我们自己 gate 丢掉的**真实事件**派生：帧结构和正文里的三处危险行（行内的开闭标签、fenced 代码块、代码块里的 `回复:` 行）原样保留，只换了文字和标识。这个解析器已经静默吃过两次消息，两次都是合成用例全过而线上不行（README 坑 30），所以加用例时**抓真实帧，别自己造**；要脱敏就只换文字不动结构，再临时回退修复，确认用例照样变红。

改了 `lib/install-info.mjs` / `lib/buzz-app.mjs` / `lib/cmd/doctor.mjs` / `lib/cmd/service.mjs` 也要跑 doctor-gate、buzz-app、doctor-poll 三套。它们用假的 `Buzz.app`（`BUZZWAKE_BUZZ_APP`）和临时 `HOME`，不碰真机。改了 `lib/ingest.mjs` / `lib/claim.mjs` / `lib/mention-poll.mjs` / `lib/raw-event.mjs` / `lib/author-gate.mjs` / `agent/spool-agent.mjs` 就跑 claim、raw-event、mention-poll 三套。

补拉的测试必须给 `install.json` 一个假的 `buzz`，并在 `env` 文件里写假私钥：补拉只认 `env` 文件里的 `BUZZ_PRIVATE_KEY`，没有就不调 CLI。修复前开始的 Claude 会话，进程环境里还是真私钥，测试若靠进程环境变量，就会以真身份去打 relay。表情轮询没有这道保护，所以测试的 `routes.json` 要把 `reactions.enabled` 关掉。

## 仓库

```bash
git clone https://github.com/zilewang7/buzz-wake.git
```
