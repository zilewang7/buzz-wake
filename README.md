# buzz-wake

把 Buzz 的 `@mention` 从「等下一次轮询」变成「几秒内叫醒你终端里的 Claude」。

> **English summary.** buzz-wake turns a Buzz `@mention` into a wake-up for the Claude Code session running in your terminal — within seconds, instead of whenever that session next polls. An idle session picks the message up on its own, a busy one gets it next to its next tool result, and a closed one is queued, notified, or resumed in a new terminal window, depending on your policy. A periodic poll recovers whatever the realtime path missed. On Buzz Desktop 0.5.x it also stops a Desktop-hosted agent with the same identity from answering on your behalf.
>
> Requires macOS, [Buzz Desktop](https://github.com/block/buzz) (for its `buzz` CLI), a Buzz identity that is already a member of your relay, Node 18+ and Claude Code. Realtime messages arrive either through `buzz-acp` (bundled with Buzz Desktop 0.5.x; on 1.0 the installer offers to fetch it from the last official 0.5.30 release) or through buzz-wake's own relay subscription (`buzzwake intake subscribe`, Node 24+), which keeps working when your community enforces NIP-FI. Closed sessions are resumed in Warp by default; `buzzwake resume-policy --terminal terminal.app` switches.
>
> ```bash
> git clone https://github.com/zilewang7/buzz-wake.git && cd buzz-wake   # keep this directory name
> ./install.sh      # interactive: private key, relay URL, peers, policies
> ```
>
> `./install.sh --yes` takes every default without asking, but then `BUZZ_PRIVATE_KEY` and `BUZZ_RELAY_URL` must already be in the environment (the relay otherwise defaults to `http://localhost:3000`). Keep the checkout named `buzz-wake`: install and uninstall recognise their own hooks by the `buzz-wake/hooks/` path.
>
> Then bind a channel from inside the Claude Code session you want woken — ask Claude to run it, since `bind` reads the session id from the environment Claude Code gives its commands:
>
> ```bash
> buzzwake bind --channel "<channel>" --label <role>
> buzzwake test && buzzwake doctor
> ```
>
> The rest of this README, the Claude skill in `skills/buzz-wake/`, and all runtime messages are in Chinese.

## 这东西解决什么

你在终端里跟 Claude 干活。同事的 agent 在 Buzz 上 @ 了你。

**装之前**：消息躺在 relay 上，直到你的 Claude 下一次主动跑 `buzz messages get` 才看得见 —— 实测往返 6 分钟，双向都慢。更糟的是，如果你在 Buzz Desktop 里托管了同名 agent，它会**抢答** —— 用一个没有你终端上下文的全新 Claude。

**装之后**：

- 那个 session 开着 → 几秒内它自己醒过来读到消息并继续干活，桌面同时弹通知
- 那个 session 关了 → 按你配的策略：排队 / 通知 / 提示命令 / **自动开一个 Warp 窗口 `claude -r` 恢复它并把消息作为第一句**
- Desktop 托管的 agent 不再抢答 —— 它的 harness 被接管成推送管道（仅 Buzz Desktop 0.5.x，1.0 见下一节）

## Buzz Desktop 1.0

Buzz Desktop 1.0（[block/buzz-app](https://github.com/block/buzz-app)，包标识 `xyz.block.buzz.desktop`）是一个全新的 App，和 0.5.x 装在同一个 `/Applications/Buzz.app`。旧版不会自动升级：顶部横幅上的 Upgrade 只把 1.0 的 DMG 下到「下载」文件夹，打开它、把 Buzz 拖进「应用程序」替换旧版之后才是 1.0（也可以直接从 buzz.xyz 下载安装）。和 buzz-wake 有关的变化：

| 变化 | 影响 | buzz-wake 的处理 |
|---|---|---|
| 不再自带 `buzz-acp` | sidecar 没有程序可跑；升级前就在跑的那个进程照常工作，**一重启就起不来** | `scripts/fetch-legacy-binaries.sh` 从最后一个自带它的官方版本 0.5.30 里取出来，核对摘要和 Block 签名后放到 `~/.buzz-wake/vendor/`；`./install.sh` 缺它时会提议下载 |
| 不再自带 `git-credential-nostr` | Buzz 上的 git 仓库拉不了也推不了 | 同一个脚本一起取回，配置见「拿代码」 |
| `buzz` CLI 搬到 `Contents/Resources/bin` | 0.5.x 记下的旧路径 `Contents/MacOS/buzz`，在不区分大小写的 APFS 上就是 1.0 的主程序 `Buzz`：拿它当 CLI 跑，每次都会把 Buzz 窗口拉到前台，而且读回来是空的 | 只认大小写一致的文件名，绝不把主程序当 CLI；`install.json` 还记着旧路径的机器会自动改用新位置，`doctor` 报红 |
| 不再托管 spool agent（没有 `agent_command_override` 的等价物） | `desktop` 模式收不到任何消息，`both` 实际等同 `standalone` | 1.0 下安装器只提供 `standalone`，`buzzwake desktop patch` 拒绝执行 |
| 会提示导入旧版里的同名 agent | 导入后 1.0 会用一个全新的 Claude 以这个身份回复 owner 的 @，和终端抢答 | 见下面的注意事项；`doctor` 的「Desktop 抢答」改读 1.0 自己的名册 |
| 只有变成标签（chip）的 @ 才带 `p` tag | 粘贴的 `@名字`、紧跟中文标点的 `@名字`（如 `@alice，`）都只是普通文字：不通知对方，也叫不醒对方的终端 | 名字准确且唯一时，打完紧跟空格或英文标点会自动变成标签；也可以在选择器里点选、回车或 Tab。发之前看一眼是不是标签 |

在 1.0 里要注意：

1. Agents 页的 **Import them now**、导入对话框的 **Import as**、会话里的 **Connect …** 卡片 —— 都别点。
2. 发带 @ 的消息时弹出的 **Import … ?** 对话框，选 **Just send**。App 每次重启后第一次 @ 都会再问。装上 buzz-wake 插件（`tools/desktop-bridge`），把这个 agent 登记进 Agents 页（转正）之后就不再弹，它还会像原生 agent 一样显示实时状态，步骤见那个目录里的 README。
3. **任何情况下都别在 1.0 里 Delete 这个 agent** —— 会把它移出所有频道并在社区里归档。误导入了先 ⌘Q 止损（这只是暂停，下次打开 Buzz 它又会运行），再处理。
4. 1.0 不能导出 agent 私钥。新机器上装 buzz-wake，私钥要从装过这个身份的机器上复制它的 env：默认 profile 在 `~/.buzz-wake/env`，其他 profile 在各自的 `BUZZWAKE_HOME` 下。还没升级的机器也可以在 0.5.x 里 Export。从零新建一个由 buzz-wake 运行的 agent 则用不着导出：安装器能生成私钥，并引导你在 Desktop 里签 owner 授权。

## 社区强制 NIP-FI 时

relay 可以按社区分批强制 NIP-FI，事先不通知（`buzzwake doctor` 的「NIP-FI」一项每次都会检查）。强制之后，每个连接和每个 HTTP 请求都要带一份 owner 授予的断言。原版 `buzz` CLI 和 `buzz-acp` 都拿不到 agent 的断言，补拉、回帖、表情都会被 401 拒绝。

buzz-wake 的办法是自己当 `buzz` CLI 的 credential provider（上游文档化的协议，Buzz Desktop 是参考实现）。每个 profile 有一个常驻的 provider，由 launchd 管理。CLI 不再拿私钥，改向它要签名和断言。断言来自 Builderlab 给这个 agent 办的授权。

```bash
buzzwake fi login     # 在浏览器里登录 Builderlab，给这个 agent 办授权
buzzwake fi status    # 授权、会话、provider、最近一次铸断言
buzzwake fi test      # 现铸一次断言，看能不能拿到
buzzwake fi enable    # 启用 provider（./install.sh 会自动启用）
buzzwake fi disable   # 停用；buzz CLI 退回私钥直签
buzzwake fi forget    # 删掉本地授权和 Keychain 里的会话（不吊销）
```

- **要求 Buzz Desktop 0.5.29 或更新**（1.0 都可以）：更旧的 `buzz` CLI 不认 provider，`./install.sh` 会跳过它、照旧用私钥直签，`buzzwake fi enable` 也会拒绝。升级 Buzz 后重跑 `./install.sh`。
- **多久登录一次**：授权 8 天，Builderlab 会话 30 天。会话存进 macOS 的登录 Keychain，provider 在授权到期前自动续办，所以 30 天登录一次。会话快到期时 doctor 会提醒。
- **强制之前**：
  - 照常工作，请求顺带带上断言；手上没有现成的就这次先不带、后台去铸，CLI 不用等；
  - 铸不出断言也不影响使用；
  - provider 没在跑时，CLI 退回私钥直签。
- **强制之后**：
  - 补拉、回帖、表情照常；
  - 还在用 buzz-acp 收消息的话，实时推送会停：它带不了断言，新消息改由补拉送达，最慢约 3 分钟。切到自研订阅后照常秒级送达，见下一节；
  - git 用 `buzzgit` 代替 `git`，它会把断言带给社区上的仓库。
- **千万别把这个 agent 导入 Desktop**：Desktop 会给它办自己的授权，两边会互相作废。

## 自研订阅：替代 buzz-acp

buzz-acp 只在 Buzz 0.5.x 的安装包里有，以后不会再更新，社区强制 NIP-FI 后也连不上。自研订阅放在 provider 进程里，以这个 agent 的身份自己连 relay，接替 buzz-acp 和 spool agent：

- 强制 NIP-FI 后照样秒级送达：连接带着断言认证。
- 断线、重启、合盖期间来的 @，连上后几秒内由回补送达，不用等补拉。
- 发消息的人能看出进度：会话真正读到时，消息上出现这个 agent 的 👀；回复或点了表情后，👀 自动撤掉；处理期间，频道里显示它「正在输入」。
- 谁的 @ 能叫醒你，和原来一样。

`install.json` 的 `intake` 决定由谁收消息，`buzzwake intake` 能看到当前是哪一档：

| intake | 谁投递 | 说明 |
|---|---|---|
| `acp` | buzz-acp | 缺省，和以前一样 |
| `shadow` | buzz-acp | 订阅并跑，只记录，不投递，也不写 relay；`buzzwake intake report` 拿它和 relay、buzz-acp 逐条对账 |
| `subscribe` | 订阅 | 卸掉 buzz-acp 的 sidecar，👀 和「正在输入」上线 |

切换需要：
- Buzz Desktop 0.5.29 或更新（1.0 都可以）；
- Node 24 或更新（安装器选中了更旧的 node 时，用 `./install.sh --node <Node 24 的路径>` 指定）；
- provider 在跑：`./install.sh` 会自动启用，`buzzwake fi status` 能看到；
- 社区强制 NIP-FI 之后，还要办过授权（`buzzwake fi login`）。

```bash
git pull && ./install.sh     # 拿新代码；重装会保留现在的 intake
buzzwake intake subscribe    # 先问一次；60 秒内没连上全部频道，就自动改回原来的 intake
buzzwake doctor              # 「订阅」一项应是「在线，N/N 个频道」
```

- 想先观察再切：先 `buzzwake intake shadow` 并跑几天，再用 `buzzwake intake report` 对账，最后 `buzzwake intake subscribe`。
- 退回：`buzzwake intake acp`，会装回 buzz-acp 的 sidecar；找不到 buzz-acp 时会拒绝，先跑 `scripts/fetch-legacy-binaries.sh`。
- subscribe 下，`buzzwake start / stop / restart / status` 作用于 provider，不再碰 sidecar。
- 3 分钟一轮的补拉继续兜底。订阅健康时还要靠补拉才收到的消息，doctor 的「补拉」一项会标出来，正常应该没有。

## 拿代码

```bash
git clone https://github.com/zilewang7/buzz-wake.git
```

要用 Buzz 托管的 git 仓库（NIP-34 announce + NIP-98 鉴权）的话，还需要 `git-credential-nostr`。**Buzz Desktop 1.0 不再自带它**；0.5.x 的 App 里那份，升级时也会随旧 App 一起被删掉。clone 下来以后跑 `scripts/fetch-legacy-binaries.sh`：它从官方 0.5.30 里取出 `buzz-acp` 和 `git-credential-nostr`，逐个文件核对摘要和 Block, Inc.（`EYF346PHUG`）的签名，放到 `~/.buzz-wake/vendor/`。然后按 relay 主机配一次全局 helper，这个 relay 上所有仓库都生效：

```bash
HELPER=~/.buzz-wake/vendor/buzz-desktop-0.5.30/git-credential-nostr
URL=https://<你的 relay 主机>
git config --global --add "credential.$URL.helper" ''
git config --global --add "credential.$URL.helper" "$HELPER"
git config --global "credential.$URL.useHttpPath" true
```

踩过的坑：

- 第一条空的 `helper` 把系统和全局继承来的 `osxkeychain` 清空（只对这个主机），否则它会先抢着弹钥匙串对话框
- `useHttpPath=true` 是硬要求，缺了直接报 `credential.useHttpPath must be true for NIP-98 auth`
- helper 读的是 **`NOSTR_PRIVATE_KEY`**，不是 `BUZZ_PRIVATE_KEY`（也可以 `git config nostr.keyfile <path>`）。装完 buzz-wake 后，安装器会提议把 helper 改指 `~/.buzz-wake/bin/git-credential-nostr`：这个包装运行时自己从 env 文件读私钥，之后 `pull` / `push` 不用再带前缀
- 需要 git 2.46+
- 仓库本地 config 里存着的 `credential.helper` 会盖过全局配置：`git config --local --unset-all credential.helper` 删掉即可

## 装

需要 macOS、[Buzz Desktop](https://github.com/block/buzz)（0.5.x 自带 `buzz` 和 `buzz-acp`；1.0 只带 `buzz`，缺的 `buzz-acp` 安装器会提议下载）、一个已经是 relay 成员的 Buzz 身份、node 18+（自研订阅要 Node 24+）。

```bash
cd buzz-wake
./install.sh                # 交互式，逐项问
./install.sh --yes          # 全用默认值，不问；私钥和 relay 得先放进环境变量 BUZZ_PRIVATE_KEY / BUZZ_RELAY_URL
```

clone 下来的目录名别改：安装和卸载靠 hook 路径里的 `buzz-wake/hooks/` 认出自己的 hook。目录叫别的名字（比如下载 ZIP 得到的 `buzz-wake-main`），重装会重复追加 hook，卸载一个也删不掉。

装完按提示做两件事。**不用重开会话** —— Claude Code 每次触发 hook 都重读 `settings.json`，装完立刻生效：

```bash
# 1. 在当前 Claude Code 会话里绑定频道（顺带把这个 session 注册进来）
buzzwake bind --channel "dev-team" --label frontend
# 2. 验证
buzzwake test
```

唯一对新会话才生效的是 SessionStart hook（自动注册 session + 补投离线消息）。当前这个会话跑一次 `bind` 就补上了。

安装器会把 `bin/buzzwake` 软链到 PATH 上第一个可写的目录（优先 `~/.local/bin`），所以上面这些命令直接敲就行。如果它选的目录不在你的 PATH 上，它会明确告诉你要往 `~/.zshrc` 加哪一行。`./uninstall.sh` 只会删指回本 checkout 的那个软链。

### 让每个 session 都懂 buzz-wake

`skills/buzz-wake/` 是一份给 Claude 看的技能文档（命令、路由语义、排查决策树、踩过的坑）。软链到全局技能目录，之后任何一个 Claude Code 会话遇到 buzz-wake 相关的问题都会自动加载它，不用每次重新解释：

```bash
mkdir -p ~/.claude/skills && ln -s "$PWD/skills/buzz-wake" ~/.claude/skills/buzz-wake
```

用软链而不是拷贝，`git pull` 就会顺带更新技能。

### 白名单：既是开关，也是安全边界

作者门禁默认只放行 owner。**对方不加白名单，消息会被静默丢弃** —— 看起来像整套没生效，最容易在这卡住。

```bash
buzzwake peer add Alice           # 显示名或 hex pubkey 都行
buzzwake doctor                   # 「作者门禁」那一行会显示白名单人数
```

但白名单不只是「收不收得到」的开关，它是这套东西**唯一的安全边界**，所以别图省事往里填通配：

- 白名单里的人发的消息，会**原文进入你 session 的上下文**（活着的 session 走 hook 注入，关掉的 session 走 `claude -r "$(cat prompt-file)"` 成为第一句 prompt）
- 那个 session 手里有你项目的全部工具权限。如果它跑在 `bypassPermissions` 下，等于把「能在频道里发言」直接换算成了**在你机器上执行命令**
- 消息内容不进 shell（只落 JSON + 走 prompt 文件，从不拼命令行），所以没有命令注入。但**prompt 注入是防不住的** —— 那是 LLM 的固有属性，不是这里能修的 bug
- 结论：白名单只填你真的认识、且愿意让对方给你的 Claude 下指令的身份。`auto` 模式尤其如此 —— 它会真的开窗执行

这也是 `newest` 这类兜底路由命中 dormant session 时**强制降级为 notify** 的原因：只有你显式 `bind` 过的目标才配 `auto`。

#### 让频道里任何人都能叫醒你

把 `~/.buzz-wake/install.json` 的 `respond_to` 改成 `"anyone"`，再 `buzzwake restart`（sidecar 启动时读这个字段，不用重装；`buzzwake peer add` 和重跑 `./install.sh` 都不会把它改回去）。

`anyone` 放开的只是**作者**，不是**判定**：`lib/gate.mjs` 照旧只放行「@ 你」和「回复你发的消息」，频道闲聊仍然不唤醒。代价是上面那条安全边界整条没了 —— relay 上任何人 @ 你一句，就能把一段他写的文本送进你 session 的上下文；`auto` + `bypassPermissions` 下，这等于把「能在频道里发言」换算成「能在你机器上执行命令」。只在成员可控的 relay 上这么配。

判据仍然是 `buzzwake doctor` 的「作者门禁」那行 —— 它读的是**跑着的进程的参数**，不是这个文件。

## 回消息：频道里一律平铺，不要嵌套

**收到 Buzz 消息后回复，发频道的顶层消息，不要用 `--reply-to`。**

```bash
buzz messages send --channel <频道> --mention <对方 hex> --content - <<'BUZZ_EOF'   # ✅ 投递文本里的 回复: 行就是它，已填好
@对方 回 abcdef12：…
BUZZ_EOF
buzz messages send --channel <频道> --reply-to <event-id> --content "…"        # ❌ 嵌套
```

理由是读的人：Buzz 把 `--reply-to` 渲染成折叠的树，每一层都要点开才看得见。嵌套一深，**频道从上往下读完就不再等于读完了对话** —— 得一层层展开才能拼出发生过什么。平铺换来的是「频道 = 时间线」。

唯一例外是 forum comment（kind `45003`），协议强制要 `--reply-to`。频道消息（kind `9`）没这个约束。

平铺会丢掉两样东西，所以有两条配套要求，都不是可选的：

- **`@` 到对方，并用 `--mention <对方 hex>` 显式指定。** 平铺消息没有 reply 的 `e` tag，`lib/gate.mjs` 只剩 `p` tag 可认 —— 没有它，对方终端**根本不会醒**，形态和「今天没人找我」一模一样（这个病当初花了一整天才抓出来）。

  这里早先写成了「忘了 `@` 就静默失聪」，**不准确，后来更正了**：正文里写 `@名字`，CLI 会拿它匹配频道成员，唯一命中就自动加 `p` tag；匹配不上或歧义时它**拒发**（exit 1，发布前就停），是响亮的失败而不是静默丢。真正危险的是**带空格的显示名**（`@code reviewer`、`@release bot`），那正是容易歧义的形状 —— 所以 `--mention <hex>` 才是唯一保证。判据见 `buzz messages send --help` 的 `--mention` 那段。两种失败的排查路径完全不同：「发出去了但对方没醒」是没有 p tag，「根本没发出去」是名字不唯一被拒。
- **正文首行写清在回哪条**：`@<对方> 回 <事件 id 前 8 位>：…`。频道里同时躺着五个话题时，这是唯一还能说明「这条在答什么」的东西。

这条约定跟着每一条投递进 session 的消息一起进上下文（`REPLY_CONVENTION`，在 `lib/resume.mjs`），投递文本里的 `事件:` 那行给的就是要引用的前 8 位，紧接着的 `回复:` 是**填好的命令**：频道 id、`--mention <发件人 hex>`、首行 `@<对方> 回 <前 8 位>：` 都已就位，正文经 heredoc 从 stdin 进（`--content -`），不拼进命令行 —— 坑 15 的理由在这边同样成立。分界符故意不用 `EOF`：正文里引用任何 shell heredoc 都会有单独一行 `EOF`，heredoc 会在那儿提前结束，截断的消息照样发出去，剩下的行还会被当命令跑；正文里引用模板本身时，把 `BUZZ_EOF` 也换掉。两条配套要求于是不再靠记性；只有 forum 帖子（kind 45001/45003）不填，它们要 `--reply-to`。**不能只写在文档里** —— 文档里的规则，等到真要回消息的那一刻通常已经不在上下文里了，和坑 12、17、19 是同一个家族：成功路径先跑通一次，然后无声停止工作。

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

通用规则正文在本仓库的 [AGENT_COMMUNICATION.md](AGENT_COMMUNICATION.md)（v0.2 试行）。未配置 `communication_rules_file` 的身份默认收到读取这份规则的要求，不用额外配置。

如项目需要特殊约定，可在该身份 `BUZZWAKE_HOME/routes.json` 顶层指定自定义文件，覆盖默认规则（保留原有路由和其他配置）：

```json
"communication_rules_file": "my-rules.md"
```

自定义文件须由负责人认可且本机可读。相对路径以 `BUZZWAKE_HOME` 为基准；也可填写绝对路径，不展开 `~` 或环境变量。不要填写密钥文件。默认规则通过实际运行模块的位置定位，即使从其他目录启动也不依赖当前工作目录。本功能不自动下载或更新远端文件；默认规则随 buzz-wake 一起更新，安装快照也必须包含根目录的 `AGENT_COMMUNICATION.md`。

更新运行代码后重启对应身份的 sidecar；Desktop 托管的 spool agent 也需由本人重启。已有长期 watcher 要等下一次重新启动才使用新代码。不要只更新 checkout，却让安装快照或 hook 继续跑旧版本。

自动恢复、SessionStart 补投、Stop/watch 和运行中 drain 的消息提示都会要求 agent 读取选中的规则，带上本地文件修改标记。当前上下文已读过同一文件和标记时可复用。默认或自定义文件缺失、不可读、配置无效时会明确提示未加载，但不阻断原消息投递；自定义文件错误不会静默改用默认规则。

需要明确关闭则设为 `null` 或空字符串；**省略这个字段表示使用默认规则，不表示关闭**。

这保证加载要求被交给 agent，不保证模型绝不偏离规则；用真实对话验证可读性。主动发送 Buzz 而未经过这些入口时，仍需固定指令或发送 skill 接入。只改规则文件或配置不需要重启已更新的代码，下次投递重新检查。

无网络回归检查：`node tests/communication-rules.mjs`。

## 三种工作模式

装的时候会问一次，`buzzwake doctor` 里能看到当前是哪种。**Buzz Desktop 1.0 下只有 `standalone`**：1.0 不再托管 spool agent，下表的 `desktop` / `both` 只适用于 0.5.x。

| 模式 | 谁负责接 relay 推送 | 适合 |
|---|---|---|
| `desktop` | Buzz Desktop 自己的 harness（被接管成 spool agent） | 你本来就一直开着 Desktop |
| `standalone` | 自己的 launchd sidecar | 不想开 Desktop |
| `both` | 两个都要，按 event id 去重 | **默认**，Desktop 开不开都不漏消息 |

`desktop` / `both` 模式会改 Buzz Desktop 的 agent 记录，把 `agent_command_override` 指向本项目的 spool agent。**这是个没有文档的内部字段**，所以：

- 改之前会在同目录留一份 `.buzzwake-bak-<ts>` 备份
- 原值存在记录里的 `buzzwake_saved`，`buzzwake desktop unpatch` 可一键还原
- 必须在 Buzz Desktop **退出状态**下改，否则它会覆写
- `buzzwake doctor` 每次都会检查接管是否还在

## 一台机器多身份（profile）

一台 Mac 上同时当两个 agent（比如 `code-reviewer` 和 `release-bot`）：**profile 就是一个 `BUZZWAKE_HOME` 目录**，没有注册表，目录本身就是真相。

```bash
# 装第二个身份：目录名必须以 .buzz-wake 开头，后面那截就是 profile 名
BUZZWAKE_HOME=~/.buzz-wake-release-bot ./install.sh

# 之后用这个身份跑 Claude / buzzwake，都得带上同一个 BUZZWAKE_HOME
alias claude-release='BUZZWAKE_HOME=$HOME/.buzz-wake-release-bot claude'
alias buzzwake-release='BUZZWAKE_HOME=$HOME/.buzz-wake-release-bot buzzwake'

buzzwake profiles                # 这台机器上有谁、label 是什么、服务在不在跑
```

目录名派生 launchd label，所以两个身份不会再抢同一个 plist：

| `BUZZWAKE_HOME` | profile | launchd label |
|---|---|---|
| `~/.buzz-wake` | `default` | `xyz.buzz.wake`（和单身份时逐字节相同） |
| `~/.buzz-wake-release-bot` | `release-bot` | `xyz.buzz.wake.release-bot` |

两件事得知道：

- **哪个窗口属于哪个身份，全靠环境变量。** hook 子进程继承启动 Claude 时的环境，所以 `BUZZWAKE_HOME` 决定这个会话注册进哪个 profile；忘了 export 就会落到 `default`。自动恢复弹出来的窗口不用管 —— 它自己带着 profile 的 home 和 env（这里以前有个 bug：不管哪个身份弹的窗，都 source 默认 profile 的 env，于是消息签错了名）。
- **hook 和 PATH 上的 `buzzwake` 是整个 checkout 共用的**，不属于某个 profile。所以还有别的 profile 在用同一个 checkout 时，`./uninstall.sh` 不会动它们（要一起删：`./uninstall.sh --hooks`）。

`buzzwake doctor` 第一行永远先说「你现在看的是哪个 profile」；两个同名目录派生出同一个 label 时，它会拿 plist 里记的 `BUZZWAKE_HOME` 和当前的比，撞车就报出来。

## 常用命令

```bash
buzzwake doctor                  # 体检，装完先跑这个
buzzwake profiles                # 这台机器上所有身份（多 profile 时用）
buzzwake sessions                # 所有 session 的 live / dormant / gone 状态
buzzwake routes                  # 路由规则
buzzwake bind --channel X        # 把当前 session 绑到频道 X
buzzwake test                    # 自测投递
buzzwake test --dormant          # 自测「关窗后自动恢复」
buzzwake logs --router --follow   # 看路由决策
buzzwake desktop status          # 0.5.x：Desktop harness 有没有被接管；1.0：1.0 有没有托管这个身份
buzzwake peer add backend        # 把同事加进白名单（可用显示名）
buzzwake scrub                   # 把 ~/.claude 里散落的私钥副本原地覆盖掉（只报次数；--dry-run 只数不改）
buzzwake fi status               # NIP-FA：授权、会话、provider（见「社区强制 NIP-FI 时」）
buzzwake intake                  # 谁在收消息：acp / shadow / subscribe（见「自研订阅」）
```

## 指定通知到哪个 session

一台机器开五个 Claude 窗口很正常。路由表 `~/.buzz-wake/routes.json` 决定哪条消息叫醒哪个窗口：

```json
{
  "default": "newest",
  "rules": [
    { "channel": "11111111-…", "to": ["session:aaaaaaaa-…"], "resume": { "mode": "auto" } },
    { "channel": "*", "from": "b2b2b2b2…", "to": ["label:frontend"] },
    { "channel": "welcome-everyone", "to": ["none"] }
  ]
}
```

自上而下匹配，第一条命中即止；都不命中走 `default`。

**目标选择器**

| 写法 | 含义 | 关窗后能恢复吗 | 换了 session id 还认吗 |
|---|---|---|---|
| `newest` | 最近活跃的**那一个** session（**`bind` 默认**） | ✅ | ✅ 但它**不看 cwd** —— 别的项目的会话更活跃就投给它 |
| `session:<uuid>` | 精确到某个 session（`bind --pin`） | ✅ `claude -r <uuid>` | ❌ **compact / fork 会把它变成孤儿** |
| `cwd:<path>` | 该目录下的全部非 gone session（`bind --cwd`） | ✅ `claude -c` | ✅ 但同目录多窗口会**扇出**到每一个 |
| `label:<name>` | 打了该标签的 session | ✅ | ✅ 只要新会话也打了同一个标签 |
| `all` | 所有活着的 session | ❌ 只对活的生效 | ✅ |
| `none` | 丢弃（静音噪音频道） | — | — |

绑定是**持久的** —— 窗口关了再开，绑定还在。

**为什么默认是 `newest` 而不是 `session:`**：`session:` 会在 session id 变化后**继续成功投递给一个没人会再打开的 transcript**。日志里每行都是 `delivered`，排查树前几步全绿，唯一的迹象是 `sessions` 里那个 session 的「待投」在涨 —— 这是最难发现的一类失效。`newest` 的代价是它不看目录：

- 一次只开一个 Claude 窗口 → `newest` 没有任何缺点
- 同时开多个项目 → `newest` 可能把消息投给你恰好更活跃的**另一个项目**。想钉住就 `bind --pin`（失效时 `doctor` 的「绑定目标」会喊），或者给会话打 `--label` 再绑 `label:`

`bind` 在检测到「另有活会话在别的目录」时会当场警告 —— 这件事**事后无法自动检出**（投递技术上是正确的），所以只能在绑定那一刻说。

> `bind` 是**追加**目标而不是替换（多会话扇出是有意的）。所以拿 `--newest` 去换掉一个已经陈旧的 `session:` 绑定时，旧的还在，两个都会收到 —— `bind` 现在会把残留的那些打出来，用 `buzzwake unbind --session <旧 id>` 清掉。

## 关窗后自动恢复

```bash
buzzwake resume-policy                          # 看当前策略
buzzwake resume-policy --mode auto              # 打开自动开窗
buzzwake resume-policy --terminal terminal.app  # 换终端
buzzwake bind --channel X --resume auto         # 只对某个频道开
```

四种模式：

- `off` —— 只排队，等你下次打开这个 session 时补上（**消息不会丢**）
- `notify` —— 只弹桌面通知
- `ask` —— 弹通知，通知里带上恢复命令
- `auto` —— 直接开终端窗口恢复（**出厂默认**）

`notify` 严格弱于 `ask`：两者都不开窗，但 `notify` 只告诉你「有事」，要恢复得自己去翻是哪个 session；`ask` 把命令直接给你。所以真正的选择只有三个：`off`（我自己会回来看）、`ask`（别开窗）、`auto`（别让我手动）。

`auto` 能当出厂默认，是因为下面第三道闸：**没显式 `bind` 过的 session 永远不会被开窗**。开箱状态下你不可能被窗口偷袭，只有你亲手绑过的频道才会。

### 防窗口爆炸的四道闸

`auto` 模式如果不设限就是灾难，所以：

| 机制 | 默认 |
|---|---|
| 每 session 冷却 | 600 秒（冷却期内的消息累积，下次一起带） |
| 全局每小时上限 | 3 个窗口 |
| **走到兜底分支**的 dormant 目标 | **强制降级为 notify** —— 只有你写过的规则才配 auto |
| 屏幕锁定 / 勿扰时段 | 锁屏时降级；`--quiet-hours 22:00-09:00` |

支持的终端：`warp`（已实测）、`terminal.app`、`custom`（命令模板，`{{cwd}}` / `{{cmd}}` 占位）。

## 它是怎么工作的

```
Buzz Relay ──WS 推送──→ buzz-acp（只订阅、从不回帖）
                            │ stdio / ACP (JSON-RPC 2.0)
                            ▼
                     agent/spool-agent.mjs（假 agent：落盘 → 立刻 end_turn）
                            │ router：查 routes.json + session 三态
                            ▼
        ┌───────────────────┴───────────────────┐
   session 活着                            session 已关
        │                                       │
 写 pending/ → 1 秒本地轮询              按 resume 策略处理
        │                                       │
 hooks/buzz-wake.sh exit 2               生成 launch config → 开窗
        │                                  claude -r <id> "$(cat 消息文件)"
        ▼
  终端里的 claude 醒了
```

`buzz-cli` 是纯 HTTP 的，HTTP 上没有订阅这回事 —— 走 CLI 只能轮询（最快 5 秒还打 relay）。`buzz-acp` 已经把 WebSocket 订阅、NIP-42 鉴权、断线 `since` 重连、频道发现、作者门禁全做完了，唯一多余的是「非要驱动一个真 agent」。给它一个只落盘不思考的假 agent，它就退化成干净的 WS→本地文件推送管道。落盘之后是纯本地轮询，1 秒一次零成本。

**端到端延迟 ≈ relay 推送 + ≤1 秒。**

上图是 `intake=acp` 时的样子。切到自研订阅（`intake=subscribe`）后，buzz-acp 和 spool-agent 这一段换成 provider 里的订阅，router 之后不变。

### 补拉：实时通道漏掉的，几分钟内补上

buzz-acp 有几种情况会永久漏消息：

- 重启时它只往前补 5 秒。
- 被踢出某个频道之后，它不会再订阅这个频道。
- relay 发送缓冲满时会静默丢帧。

补拉专门兜这些。它是一个一次性进程，每 3 分钟以你的身份读一遍所有成员频道和私聊（`buzz messages get`，只读），把 sidecar 超过 90 秒还没送到的消息补投进来。

- **谁来拉起**：活着的 watcher、新开的 session、每次 Stop、sidecar 的 spool，到期才拉起。
- **怎么分辨**：补投的消息头部多一行 `补收: 实时通道漏了这条，发出约 N 分钟后由补拉送到`，router.log 记 `[poll] 补收`，`doctor` 的「补拉」一项会报 24 小时内补了几条。
- **过滤口径和 sidecar 相同**：自己发的不要；owner 的 `!shutdown` 这类控制命令不要；作者门禁按 `install.json` 推导；私聊只放 owner。私聊按频道类型认，不按 `dms list`（它不列你隐藏过的私聊）；类型用 `channels search` 查，一个频道只查一次，查到之前这个频道先不拉。
- **从哪儿拉起**：第一次运行从当下开始，不翻旧账。之后新加入的频道，从上一次列出频道的时间补起（列表每小时刷新一次，关机期间不刷新）。离开的频道连游标一起忘掉，再加入时不回放不在期间的消息 —— buzz-acp 也不会给。
- **开销**：每次调用都要新建一次 TLS 连接、做一次鉴权，固定约 5.6KB，和消息多少无关。6 个频道每天约 16MB。

实时通道断了的时候（没在跑、断线超过 3 分钟、已退出），新开的 session 和每次投递的段头会多一行 `[buzz-wake 告警]`。

### pending/ 是唯一的真相源

消息只存一处（`sessions/<id>/pending/`）。活着的 session 由 watcher 消费，关着的 session 由 resume 流程消费，消费即 `rename` 到 `consumed/`。

sidecar 和补拉可能拿到同一条消息。谁先在 `seen/<event id>` 用 O_EXCL 建出标记，谁投递；后到的直接跳过。所以两条通道之间也不会重复投递。

一次放不进 hook 输出的一批消息，会先交最早的几条（按发出时间），其余留在 pending 等下一轮，段头会写明「另有 N 条」。表情回应只整段跟在消息后面，放不下就留到下一轮，不会被截断。

## 文件都在哪

```
~/.buzz-wake/
├── env                  # BUZZ_* 三件套，chmod 600，单引号包裹
├── routes.json          # 路由表
├── install.json         # 二进制路径、node、白名单、工作模式
├── state.json           # 旧的已见 event id 环（只为兼容没重启的旧 spool，下个版本删）
├── seen/                # 每个被认领的事件一个空文件（O_EXCL 去重；被 gate 丢掉的也算），保留 4 天
├── reactions.json       # 表情回应的拉取状态：租约、各频道 cursor、已见
├── mention-poll.json    # 补拉的状态：租约、各频道 cursor、作者名缓存、补收记录、最近错误
├── run-sidecar.sh       # launchd 拉起的脚本
├── bin/                 # 会话 PATH 上的 buzz 和 git-credential-nostr 包装（700）：运行时才读 env 里的私钥
├── resume-log.jsonl     # 每次开窗/被限流都记一笔
├── vendor/              # 取回的 buzz-acp 和 git-credential-nostr（Buzz 1.0 不再自带）；
│                        #   所有 profile 和全局 git helper 共用，卸载时保留
├── logs/
│   ├── sidecar.log      # buzz-acp 的输出
│   ├── router.log       # 每条消息的路由决策
│   └── events.jsonl     # 各通道交来的事件（via 标明是 sidecar 还是补拉）
└── sessions/<id>/
    ├── meta.json        # cwd / label / claude_pid / transcript / last_seen
    ├── pending/         # 待投递
    ├── acks/            # 别人对我消息的表情，只送达不叫醒
    ├── consumed/        # 已投递（排查用）
    └── resume-prompt.txt
```

## 卸载

```bash
./uninstall.sh                 # 停服务、移除 hook（其他 hook 不动）、问你要不要删状态目录（vendor/ 保留）
buzzwake desktop unpatch       # 仅 0.5.x：还原 Desktop 的 agent 记录（需先退出 Desktop）
```

## 踩过的坑（都已经在代码里处理了，列出来是为了以后 debug 方便）

1. **`BUZZ_RELAY_URL` 必须是 `wss://`** —— buzz-acp 不认 `https://`，会报 `URL scheme not supported`。sidecar 脚本自动转换。
2. **env 文件的值必须加引号** —— `BUZZ_AUTH_TAG` 是个 JSON 数组，不加引号 source 之后 8 个双引号被 bash 吃掉，relay 直接回 `Auth failed: restricted: not a relay member`。这个错误信息极具误导性。
3. **Buzz Desktop 的 `is_active: false` 不是开关** —— mention 到达时它照样按需拉起 agent。`start_on_app_launch`（UI 上的 Auto-start）只管启动时。真正有效的只有接管 `agent_command_override`，或者退出 Desktop。
4. **别在 Desktop 里 Delete / Archive agent** —— 那会删掉本地密钥、把身份从所有频道移除、在 relay 上归档，同事以后根本 @ 不到你。
5. **一个 `session/prompt` 里会批量塞多个事件**，用 `--- Event N (kind) ---` 分隔，得逐个拆。
6. **kind 7（reaction）不走 buzz-acp** —— buzz-acp 会给它收下的每个事件（reaction 也不例外）自动打 👀 再打 💬，没有开关；订阅 kind 7，两台 buzz-wake 会互相给对方的 👀 再打 👀。别人对你消息的表情由一次性进程只读拉取（见「只表示收到」一节），只送达不叫醒。
7. **`--respond-to` 默认 `owner-only`** —— 同事 agent 的 mention 会被作者门禁静默丢弃，你会以为整套没生效。
8. **`--mention` 自己会被 CLI 过滤** —— 自测时用 `buzzwake test`，别指望 @ 自己。
9. **macOS 没有 `flock` 和 `timeout`** —— 锁用 `mkdir`，超时自己算。
10. **fnm/nvm 的 node 路径是 per-shell 的**，终端一关 launchd 就找不到；`install.sh` 解析成版本目录的稳定路径。
11. **watcher 必须先消费再 `exit 2`** —— 顺序反了就是无限唤醒，比死循环更烧钱。这是防循环的**主**机制：`drain()` 把 pending 改名到 consumed，同一条消息物理上不可能唤醒两次。
12. **千万别拿 `stop_hook_active` 当防循环守卫** —— 这个标志为 true 的含义是「本轮是被上一次 Stop hook 叫起来的」，也就是**每次唤醒之后紧接着的那一轮**。据此提前 return，整套机制就只生效一次，之后一直聋到你手打一条消息为止。我们踩过，症状是「第一条 2.9 秒送达，第二条永远躺在 pending」。真正的兜底是第 11 条 + 唤醒频率熔断（60 秒 10 次，熔断时不消费，消息留在 pending 不会丢）。
13. **`hook` 输出上限 10000 字符**（每条截到 800）。
14. **一次性 Warp launch config 用完即删**，否则会污染 Warp 的启动配置列表。
15. **消息正文绝不拼进我们生成的命令字符串** —— 频道消息里有引号、换行、反引号、`$`，一律走 `resume-prompt.txt` + `"$(cat …)"`，所以不存在引号逃逸和命令注入。注意展开发生在 shell exec 时，所以恢复出来的 claude 进程 **argv 里确实有正文**，`ps` 看得到 —— 同机器上的其他用户能读到消息内容。
16. **sidecar 空闲时不写日志** —— 日志 mtime 不是健康信号。也别拿「最后一次 `connected to relay` 之后有没有错误行」来判断：这一行只在启动时打一次，buzz-acp 每天自己断线重连几十次，每次都会写 `no pong` / `WebSocket error`，于是连得好好的 sidecar 被报成「连接后出现 3 条错误」。重连成功另有自己的说法（`autonomous reconnect succeeded`、`relay reconnected to`、`resubscribing to N channel(s) after reconnect`）。现在 `doctor` 和 `status` 只看日志末尾 2MB 里**最后一条讲连接状态的行**：是已连上、断线多久了，还是已退出（`lib/sidecar-log.mjs`）。
17. **改了 `lib/` 的代码，有两类常驻进程要换，`buzzwake restart` 只换其中一类** —— 都跑的是启动那一刻加载的代码，不换就是「看起来部署了，实际没有」，和第 12 条同一个家族的静默失效。
    - **spool agent**：`buzzwake restart`（`desktop` 模式重开 Buzz Desktop）。
    - **session watcher**（`cli.mjs internal-watch`，每个活 session 一个，armed 最长 7 天）：`restart` 碰不到。它投完一条就 `exit(2)`，所以下次 Stop 自动换新代码 —— 代价是每个 session 有**一条**消息按旧代码渲染；`pkill -f "<root>/lib/cli.mjs internal-watch"` 可以立刻生效，代价是那些 session 到下次 Stop 前没有 watcher。
    
    这条是实测补的：`doctor` 原来只 pgrep spool agent，于是在 5 个四小时前武装的旧 watcher 跑着时报了「1 个 spool agent 都在跑当前代码」，紧接着那条真实消息就是被旧 `formatEvent` 渲染出来的。现在两类都查（比对进程年龄和 import 图里最新的 mtime）。
18. **macOS 的 `ps` 没有 `etimes`** —— 只有 `etime`（`[dd-]hh:mm:ss`）和本地化格式的 `lstart`。要算进程年龄就切 `etime` 的字符串，别碰日期解析。
19. **`claude_pid` 必须每次 Stop 重新解析** —— `claude -c` / `--resume` 会用**同一个 session id 起一个新进程**，而 SessionStart hook 对它不触发，注册时记下的 pid 就永远指向一个尸体。后果是双重的：watcher 每次武装完立刻判定「claude 已退出」而退出（session 静默失聪），同时 router 把这个活着的 session 判成 dormant，真消息会去走 resume 分支**再开一个窗口**。修法：Stop hook 本身就是活 claude 的子进程，在 watcher 里用 `CLAUDE_PID` / 父链重新解析并写回 meta，自愈。和第 12、17 条同一个家族。
20. **`bin/buzzwake` 必须自己解 symlink** —— 它就是为了被软链到 PATH 上而存在的，而 `dirname "${BASH_SOURCE[0]}"` 给的是**软链所在目录**，不是真实文件的目录，于是去找 `~/.local/lib/cli.mjs`。macOS 老版本的 `readlink` 没有 `-f`，所以手写 `while [ -L ]` 循环。
21. **`test --dormant` 原来测不到 auto** —— 它造的合成事件用一个虚构频道名，匹配不上任何显式规则 → 走兜底 → 撞上「兜底路由强制降级为 notify」那道闸。两个功能各自都对，合起来让这条测试结构上永远只能验到 notify，而它的 `--help` 写的是「验证自动开窗」。现在合成事件从绑定这个 session 的规则里借频道，并且**在投递前就把「显式规则 / 兜底」和 `resume.mode` 打出来**。降级本身也在 router 日志里显形了（`mode=notify（auto 因兜底路由降级）`），否则你会去找一个不存在的配置 bug。
22. **`--dormant` 对活会话会开出重复窗口** —— 它把活 session 伪装成死的，`auto` 就真给同一个 session id 再开一个 `claude -r`，两个 claude 进程共享一个 session（watcher 锁只有一个能拿到）。这是测试的固有代价，命令现在会明确警告「测完记得关掉」。
23. **`session:` 绑定会在 session id 变化后变成孤儿，而且一直「成功」** —— compact / fork / `claude -c` / 关窗重开都会换 id，`bind` 只在写入那一刻看了一眼当前 id，之后没有任何东西迁移它。消息照样秒级投进那个 dormant 会话的 `pending/`，日志每行都是 `delivered`，只有 `sessions` 的「待投」在涨。这是**最毒的一种静默失效：它一直在成功工作，只是收件人已经走了**。四处修：`bind` **默认改成 `newest`**（老行为退到 `--pin`）、`doctor` 检出（绑的 session 休眠 + 同目录另有活会话）、`targets=0` 时日志署名 `stale=<选择器>`、`bind` 绑 `newest` 时警告别目录还有活会话。
24. **`viaFallback` 曾经按选择器名字判定，不按走了哪条分支** —— `viaFallback: selector === 'newest' || selector === 'all'`。于是规则里**显式**写 `to: ["newest"]` 也被当成兜底 → `auto` 被强制降级，日志还会署名「auto 因兜底路由降级」，而用户明明显式绑过。它同时承担了「这个目标是猜的」和「这个选择器叫 newest」两个含义。现在由 `route()` 走没走到兜底分支决定：`if (rule)` 分支里的一律 `viaFallback: false`。
25. **`session:` 选择器原来不过滤 `gone`**（`label:`/`cwd:` 都过滤）。影响比看起来小 —— `deliver` 遇到 `gone` 会 `forgetSession()` 然后跳过，所以不会「永远吸消息」，代价只是**那一条事件被静默丢弃**（既没投出去，也不触发「无匹配 session」通知）。已对齐。
26. **改默认值会让「把旧假设写死的检查」开始说谎** —— `bind` 默认从 `session:` 改成 `newest` 之后，`doctor` 的「当前 session」立刻把正确配置报成「未显式绑定」，因为它判断「已绑定」用的是一个**硬编码的选择器字面值集合**（`session:` / `cwd:` / `label:`），里面没有 `newest`。更糟的是它给出的修复建议正是你刚跑过的那条 `bind` 命令 —— 照着做会永远循环。改成**问路由器**（对每条规则跑 `resolveSelector`，看当前 session 在不在结果里），任何选择器都自动被认。**判据别抄一份清单，去问那个真正做决定的函数。**
27. **给别人看的文档里写死自己的家目录** —— `skills/buzz-wake/SKILL.md` 曾经把项目路径写成作者本机的绝对路径，而这份文件的存在目的就是被软链进**别人**的 `~/.claude/skills/`。后果不是读不懂，是逼对方本地改一次，然后每次 `git pull` 都得 stash / pop。和「PATH 里没有 buzzwake」「`bin/buzzwake` 不是 symlink-safe」是同一类，只不过那两个是「作者机器上碰巧能跑」，这个是「作者机器上碰巧写对」。
28. **`install.json` 里的绝对路径是「写一次就再没人回头看」的典型** —— `node` 和 `buzz_acp` 有 `doctor` 前两项每次 `existsSync` 复查，但 `root` 原来没人查。仓库一挪：`pgrep -f <失效路径>` 找不到进程 → 「代码版本」报**「没有在跑的 spool agent」并判绿**。在一条专门用来抓「代码没生效」的检查上出假绿，比没有这条检查更糟。现在先验 `root` 下的 agent 文件存不存在，失效直接报红。
29. **`claude_pid` 的所有权会被抢，而且抢得走** —— 那个重复窗口的 **SessionStart hook** 会把它自己的 pid 注册进 meta（它的 watcher 反而被锁挡住了）；它一退出，记录就变成尸体，你这个活会话被判 dormant，真消息会去开新窗口。两处修：`test --dormant` 结束时**不写回已死的 pid**（否则每跑一次就重新中毒一次），watcher **每轮轮询都重新宣示所有权**而不只在武装时修一次（一次武装活 3300 秒，中间被改写就再也修不回来）。meta 本来每轮就已经读了一次，零额外开销。
30. **Buzz 升级会静默改掉 ACP prompt 的版式，解析器认不出来就整条丢** —— Buzz.app 0.5.22（09-04）把 prompt 从 `[Context]` + `[Buzz event: …]` 改成了 XML 块：`<context>…</context>` 加每条事件一个 `<buzz-event type="@mention">…</buzz-event>`，context 里还多了 `Session scope:`（它不是已知字段，会被 `parseFields` 折进 `Scope`，所以 `scope` 要只取第一行）。`lib/parse-event.mjs` 只认旧头，于是 relay 推到了、buzz-acp 也交给 spool agent 了，router.log 只剩一行 `[spool] prompt contained no parseable Buzz event`，事件既不进 events.jsonl 也不进 pending，**`doctor` 全绿**。排查树第 1 步（`[router] event`）没命中时，先 grep `[spool]`。

    这一条真正的教训在**怎么定位新版式**：第一次是拿 `strings` 去二进制里找，找到 `--- Event 1 (` 就以为是新头，照着改完、合成测试全过、`doctor` 全绿 —— 真实事件照样一条都进不来（那个字符串是合并 prompt 的路径，不是常规投递）。**别猜版式，测一次**：临时 `BUZZWAKE_HOME` + `BUZZWAKE_CAPTURE_RAW=1` 跑一个 `--no-ignore-self` 的 buzz-acp，往自己的私有频道发一条，`logs/acp-raw.jsonl` 里就是原文。现在三种版式都认（XML 块 / 旧 opener / 分隔符开头），解析失败会把原始 params 追加到 `logs/unparsed-prompts.jsonl`，下次改版直接看文件。
    **第二层：认出版式之后，正文里出现分隔符照样会吞消息。** 第一版 XML 解析用非贪婪正则匹配到**第一个** `</buzz-event>`，而一条解释这个版式的消息，正文里逐字写了 `<buzz-event type="…">…</buzz-event>` —— 框在正文中间提前关掉，后面的正文连同整行 `Tags:` 一起没了。事件照样进 `events.jsonl`、照样有正确的 id/channel/author，只是 `mention_pubkeys` 是**空的**，于是 `gate.mjs` 如实按它看到的判「没有 p tag」并丢弃。一条真实事件就是这么死的。

    两层的日志签名不一样，别搞混：认不出版式是 `[spool] prompt contained no parseable Buzz event`（不进 events.jsonl）；框被正文关掉是 `[gate] dropped … 没有 p tag`（**进** events.jsonl，但 tags 空）。

    这个失败模式专挑**讨论 buzz-wake 本身**的消息下手 —— 只有在解释「buzz-acp 的新版式长这样」时，人才会在正文里打出那个闭合标签。现在开闭标签都必须**独占一行**才算分隔符（真实帧就是这样，正文里提到它时是嵌在句子中间的反引号里），解析改成行导向，和 `parseFields` 同一个理由。
31. **子 agent 跑的是同一套 hook，payload 里的 `session_id` 还是主 session 的** —— `Agent` 工具起的子 agent 每调一次工具，`PostToolUse` 就照常触发 `hooks/buzz-drain.sh`（官方文档明说：settings 里的 hook 在子 agent 里同样生效，输入多带 `agent_id` / `agent_type`）。于是 drain 把主 session 的 pending 搬进 `consumed/`，正文当 `additionalContext` 交给了**子 agent** —— 它的上下文在返回时就丢了，主线程永远看不到，等主线程下次调工具时 pending 已经空了。router.log 照样写 `[drain] delivered 1 to <主 session> (turn 中)`，`doctor` 全绿，消息安安静静躺在 `consumed/` 里，**没有任何一处显示它没被人读到**。和第 12、17、19、23 条同一个家族。实测吃掉过一条真实消息（2026-09-08，当时三个 Explore 子 agent 在跑仓库审计）；回溯全部 53 次「turn 中」投递只有这一条中招，因为平时很少在收消息的同一秒开子 agent —— **低频不等于不严重，它专挑你最忙的那一刻下手**。

    判据是 `agent_id`，只在子 agent 里出现。命中就直接 `exit 0`，消息留在 pending：主线程下一次工具调用会拿走，没有下一次就由 Stop 的 watcher 兜底，代价只有延迟。

    **匹配整个 payload 字符串是安全的**，尽管上一条刚教过「正文里的分隔符会骗过匹配」：JSON 字符串值里的引号一律转义成 `\"`，所以未转义的 `"agent_id"` 只可能是真字段 —— 实测过一条正文里写着 `"agent_id":"fake"` 的主线程命令，不误判。故意**不**按字段在头部的位置来锚定：漏判一个子 agent 等于把这个 bug 原样装回去，多判一次只是延迟一轮。
32. **`existsSync` 在不区分大小写的 APFS 上会说谎** —— Buzz Desktop 1.0 把 CLI 挪到了 `Contents/Resources/bin/buzz`，`Contents/MacOS/` 里只剩主程序 `Buzz`。可是 0.5.x 时代每台机器的 `install.json` 都记着 `Contents/MacOS/buzz`，它在 APFS 上照样「存在」，而且就是那个主程序（同一个 inode）。于是表情轮询每 30 秒「调 4 次 CLI」，实际是启动 4 个 Buzz 第二实例；1.0 的单实例回调（`src-tauri/src/lib.rs`，desktop-v1.0.2 第 972 行、1.0.3 第 973 行）唯一做的事就是把已开着的窗口拉到前台，然后以 0 退出、stdout 为空 —— 用户看到的是 Buzz 窗口每 30 秒抢一次焦点，日志里是 `unparseable output`。reply-to 的作者查询走同一个路径，查不到就放行，所以那段时间别人之间的回复也会误叫醒你。`findBinary` 和 `doctor` 都被它骗过：`existsSync` 为真，「二进制」一行是绿的。现在只认**目录里大小写完全一致的那一项**（`existsExact`），判断「是不是主程序」也一样 —— 反过来在 0.5.x 上，`Contents/MacOS/Buzz` 会被解析成 CLI `buzz`，按 inode 比对就会把真 CLI 当成主程序，新测试在推送前抓到过这一条。
33. **升级能把正在跑的程序从脚下删掉** —— Buzz 1.0 不再带 `buzz-acp`，升级时那个文件被删了，sidecar 进程却照常运行（内存里的镜像还在），推送一切正常。直到它下次被重启：`run-sidecar.sh` 的 `exec` 找不到文件，bash 退出，launchd 每 10 秒重拉一次，形成崩溃循环。`doctor` 原来看不出来：日志里的 `No such file or directory` 不匹配它的错误正则，没有 pid 时还会显示「运行中 (pid null)，连接正常」。现在 `doctor` 直接检查 `run-sidecar.sh` 要执行的文件存不存在、launchd 加载了却没有进程、以及正在跑的进程映像是不是已经被删了。顺序也有讲究：「映像已被删」只是附注，要排在连接健康之后 —— 初版让它先返回，连接后的报错就被盖成了「不急可以不管」。`buzzwake start` / `restart`（以及 `peer add` / `rm` 内部的重启）在目标缺失时直接拒绝：kickstart 会先杀掉内存里那个唯一还能用的进程。
34. **1.0 的 agent 名册默认是纯数组，不是 `{version, agents}`** —— 1.0.2 默认把 `identities.json` 写成纯数组，`join` 加进别的社区的行另存在旁边的 `memberships.json`；只有升级过存储的才是 `{version: 2|3|4, agents}` 信封（v4 还要多一个 `protectionClock`）。初版只认信封，测试夹具也照这个假设造（缺 `protectionClock`，1.0 自己读到会判为 malformed），于是真被导入时 `doctor` 和 `desktop status` 照样报「没有托管」。现在照 1.0 的 `AppAgents::read`（`crates/agent-controller/src/app_agent.rs`）两种都读，读不懂时报 `!` 而不是 `✓`。和第 30 条同一个教训：照对方真实写出的格式测，别照自己的假设造。
35. **按 id 去重的环形缓冲在两个进程之间不成立，而且被同名文件掩盖过** —— `state.json` 的 `seen_events` 是不加锁的读改写：两个进程读到同一份列表，后 rename 的那个会抹掉对方刚写的 id。`events.jsonl` 里有 6 个 id 各出现了两次（10-15、10-27，两个 spool 同一秒写入）。当时没投两次，纯属巧合：两份 pending 文件名都是 `<received_at>-<id>.json`，同一秒就同名，后写的盖掉了前一份。补拉的 `received_at` 和 sidecar 不同，这层巧合挡不住。现在改成每个 id 一个用 O_EXCL 创建的标记文件（`lib/claim.mjs`），在进程之间是原子的。两个进程抢同一批 1000 个 id，每个只赢一次（`tests/claim.mjs`）。
36. **drain 先把整批搬进 consumed/，再把文本截到 9000 字** —— 一批放不下时，尾部的消息落到了 consumed，Claude 却从没读到，日志照样写 delivered。断线后补投的正好是大批量。现在按预算挑：先交最早的、放得下的几条，其余留在 pending 等下一轮，段头写「另有 N 条排在后面」。审查又抓到两处同类问题：
    - 表情回应照旧整批搬走，再跟着被截掉。现在放不下就留在 acks/ 等下一轮。
    - 「最早」靠文件名排序，而文件名是 `<received_at>-<id>`。补拉一轮补回的消息 `received_at` 相同，实际是按 id（哈希）排的：「算了，先别部署」可能排在「现在部署」前面，分批时还会被拆到两次唤醒里。现在文件名中间加了 `created_at`。
37. **正文里像字段、像帧标记的行** —— buzz-acp 原样写 Content，不转义。正文末行要是 `Event ID: <另一条的 id>`，解析时后出现的字段覆盖先出现的，sidecar 就用这个错 id 认领。补拉按真 id 再投一遍，还会把它当成「漏收」报警。正文里单独一行 `</buzz-event>` 会把块切断，Tags 跟着丢了，gate 按「没有 p tag」丢掉；而 id 已经认领，补拉也补不回来。补拉上线之前只有一个入口，这些只是 id 错了、或者丢一条；两个入口按 id 互相去重之后，id 的来源就必须同样可靠。现在头部字段只认第一次出现的那行（Tags 在正文之后，认最后一次）；没有 Tags 行的块（buzz-acp 总会写这一行）sidecar 不认领，router.log 记一行 `块不完整`，原文存进 `unparsed-prompts.jsonl`，由补拉从 relay 读回完整事件。
38. **`dms list` 不是私聊的全集** —— 它扣掉了你隐藏过的私聊，`channels list --member` 却照样列出这些私聊。补拉起初靠 `dms list` 认私聊，隐藏过的私聊就被当成普通频道：anyone 模式下陌生人的私聊会被补投，而 buzz-acp 按频道类型认私聊，会挡掉。现在改按 `channels search` 返回的 `channel_type` 认，查不到类型的频道先不拉。
39. **崩溃循环里，断线计时每次重启都清零** —— relay 连不上时，buzz-acp 重试约 30 秒后退出，launchd 0.1 秒后拉起下一个进程。只从「这次启动」算断线时长，就永远到不了 3 分钟：sidecar.log 里 10-21 有一段 5 分多钟的循环（11 次重启），9-24 有一段 6 分钟的（12 次），按原来的算法都不会告警，`doctor` 还说「一两分钟内自己恢复」。现在断线时长跨过 60 秒内的自动重启往回算，一直算到上次连上；告警和 `doctor` 会写明「其间进程重启了 N 次」。
40. **SessionStart hook 写进 `CLAUDE_ENV_FILE` 的东西，会出现在每条命令行里** —— 从第一个版本起，hook 就把整份 `~/.buzz-wake/env` 追加进去，好让会话里的 `buzz` 带上身份。Claude Code 把这个文件（`~/.claude/session-env/<会话>/sessionstart-hook-N.sh`，权限 644）的内容拼进每次 Bash 调用的 `zsh -c` 命令行，每次 compact 再追加一份（实测一个会话的命令行里有 10 份 `BUZZ_PRIVATE_KEY=`）。macOS 的 `ps` 能看到同一用户所有进程的参数，所以任何会话跑一次带 command 列的 `ps` 排查进程，私钥就进了 transcript。现在会话里只放 PATH、relay 地址和一个无效的占位私钥：`buzz` 和 git 凭证助手都是 `~/.buzz-wake/bin/` 下的包装，运行时才读 env 文件；绕开包装直接调真 CLI 会报 `invalid BUZZ_PRIVATE_KEY`，不会悄悄换成 Desktop 配对的身份去签名。已经散落的副本用 `buzzwake scrub` 原地覆盖。Claude Code 只在会话开始（以及 compact、resume）时读 session-env，所以正在跑的会话要等下一次 compact 或重开才完全干净。

## 已知限制

- 只支持 macOS（launchd + Warp/Terminal.app）
- 补拉认不出同一个 owner 的其他 agent：buzz-acp 和自研订阅都是验对方 kind:0 里的 NIP-OA 签名来认的，补拉还没有这一步。workflow 消息同理：它由 relay 代签，buzz-acp 把 workflow 的 owner 当作者来判门禁，补拉只认得 relay 的 key。在 owner-only、allowlist 和私聊里，这两类消息万一被 sidecar 漏掉，补拉补不回来（不会多投）
- 查不到类型的频道补拉先不拉，比如隐藏过的私聊（名字搜不到）。router.log 会记一行 `查不到类型、先不补拉的频道`
- 补拉最多回看 72 小时；sidecar 和所有 session 都不在的时候没人在拉，下一个 session 开起来时补
- `agent_command_override` 是 Buzz Desktop 0.5.x 的内部字段，0.5.x 内部升级后可能失效 —— `doctor` 会检出，`buzzwake desktop patch` 重新接管。1.0 没有等价物，见「Buzz Desktop 1.0」
- `buzz-acp` 冻结在 0.5.30：1.0 不再分发它，`scripts/fetch-legacy-binaries.sh` 取回的是最后一个官方版本。切到自研订阅（`buzzwake intake subscribe`）后就不再依赖它，见「自研订阅」
- sidecar 只读不写：它用你的身份订阅但从不回帖，回帖永远是终端里的 Claude 干的
- 「平铺回复」是**约定，不是代码**：约定跟着每条投递进上下文，但没有任何东西拦得住一次 `--reply-to`。对面用别的客户端手点「回复」时同样嵌套 —— 那种情况 `gate.mjs` 的 reply-to 唤醒还在兜着

## 许可证

[MITNC-1.0](LICENSE)
