# buzz-wake 插件（Buzz Desktop）

让终端里由 buzz-wake 运行的 agent，像原生 agent 一样出现在 Buzz 1.0 的 Agents 页，并能随时看到它的实时状态。

## 装上之后

- **侧栏 Plugins 区的「buzz-wake」页面**：这台 Mac 上 buzz-wake 运行的所有 agent 都在这里管，顶部切换 agent。
  - 状态条：一句结论；有问题时说问题本身，带修复按钮。
  - 健康：收消息正不正常（24 小时断开几次、最长多久、补收了几条）、NIP-FA 授权还剩多久、后台服务在不在运行，带「重新登录…」「重启」。
  - 每个频道叫醒哪个会话：按文件里的顺序列出，被上面一行遮住的会标出来；最后一行是其他频道。会话从列表里选（目录 · 分支 · 状态 · 最近一条提示），也能改会话关着时怎么办、添加或删掉一行。每次改动立刻保存，8 秒内可以撤销；别处刚改过时页面会刷新并提示，不会覆盖。
  - 谁能叫醒它：只有我、我和白名单、任何人三选一，选「任何人」要再确认一次。白名单显示名字；粘贴 npub 或 hex 公钥添加，名字由插件用 Desktop 自己的连接只读查出来。
  - 会话关着时：默认怎么办（在终端里打开、问我、通知我、等我回来）、用哪个终端、免打扰时段（整点）。冷却时间和每小时上限只显示。
  - 体检：逐项出结果，失败项有对应操作时直接给按钮。
  - 会话：开着的和最近用过的会话，显示目录、分支、状态、最近一条提示；一键忘掉已经不存在的会话。
  - Agents 页登记：登记、撤回、新建记录，跟着 agent 走。
- **出问题时的系统通知**：后台服务停了、订阅被拒或停了、NIP-FA 要重新登录、有 @ 卡了 10 分钟以上，任一项持续 2 分钟就发一条 macOS 通知，点开就是 buzz-wake 页面并选中那个 agent。同一个问题只通知一次，恢复后再出现才会再通知。默认开，在 Settings → Notifications 里关。
  - Buzz 在前台时每 10 秒读一次状态，藏起来时每 60 秒一次。
  - 侧栏 buzz-wake 那一行：有 agent 出问题时显示红点，需要留意时显示黄点。
- **Agents 页**：
  - 卡片写着「Claude Code · 终端」，不再是半透明头像加 Harness unavailable。
  - 点开有两个标签：
    - **Identity**：此刻的状态、身份，以及登记的撤回；
    - **概况**：一句结论、正在做什么，「在 buzz-wake 中管理」直接打开页面并选中它。
- **设置 → Plugins → buzz-wake**：只放偏好：打开 buzz-wake 页面、界面语言（跟随系统、English 或中文）、出问题时的提醒在哪里关。
- **Desktop 不会动它**：Desktop 不运行它，改不了它的名字和头像，也删不掉它。私钥始终只在终端那边。
- **旧版 buzz-wake**：`buzzwake desktop snapshot` 没有 `act: 1` 时，页面只能看，不显示任何修改入口。

## 安装

1. 先确认两件事：
   - Buzz Desktop 是 1.0.19 或更新的版本；
   - buzz-wake 已装好，并且足够新：在终端跑 `buzzwake desktop snapshot`，应该输出一行 JSON。
2. 打开 Settings → Plugins → Manage plugins，点 **Add**，在 Add from folder 下点 **Browse**，选这个文件夹。
   - 必须用 Browse。拖进去的文件夹会被复制一份，之后就收不到更新。
3. 审查框里会列出「Run buzzwake」和「Start buzzwake」，保持 Enable plugin 开着。
   - 「Run buzzwake」读取状态：`buzzwake desktop snapshot`。它只读本机文件，不连网，不输出私钥或 token。
   - 「Start buzzwake」是页面上所有修改和操作的唯一通道：`buzzwake desktop act`。审查框说它能追加参数、以你账号的全部权限运行；实际上 act 只认 stdin 里的一条结构化请求，忽略追加参数，输出里没有私钥、token 或消息正文。
4. 以前装过的「buzz-wake 登记」插件（`buzzwake.listing`）可以移除了，新插件包含它的全部功能。

## 登记（转正）

1. 打开侧栏的 buzz-wake 页面，选中要登记的 agent，在「Agents 页」一栏点「登记…」。
2. 对话框会写明会改什么：给它的 agent 记录加一个 runtime 标签，内容不变。打开 2 秒后才能确认。
3. 插件会写入，并从 relay 读回来核对。看到「已登记」后按 ⌘R，再到 Agents 页查看。

其他情况：

- **新 agent**：relay 上还没有它的记录时，按钮是「新建登记…」。前提是它的资料带着你的授权。
- **撤回**：在 Agents 页打开它，在 Identity 里点「撤回登记…」；也可以在 buzz-wake 页面点。

## 别做的事

- **别点 Delete**，卡片菜单和详情的 Settings 页里都有。
  - Desktop 会先在社区里把它隐藏起来，再来问插件。插件会撤销这次隐藏，然后拒绝删除。
  - 删除失败的弹窗里，**别点 Remove from Buzz anyway**：它不经过插件，会把 agent 移出所有频道。
- **别点 Make my bestie**：设了之后，每个新的 Solo 对话都会叫醒终端。
- **导入对话框里别点 Import as**。

## 看到这些是正常的

- **本机 Desktop 里它总显示在线，消息旁写着 Remote**：这是 Desktop 对托管 agent 的固定显示。真实状态看它详情里的「概况」或 buzz-wake 页面。
- **新建 agent 的对话框里多了一个 buzz-wake 选项**：选了会提示去终端新建，什么都不会写。
- **出了问题却没有弹窗**：macOS 开着专注模式（比如勿扰模式，菜单栏有月亮图标）时不弹横幅，通知照样收在通知中心里。想弹出来，就在 系统设置 → 专注模式 里允许 Buzz。

## 停用和更新

- **停用或移除插件**：agent 回到 Harness unavailable 的样子，relay 上什么都不写。
- **更新**：插件文件夹有变化时，Desktop 大约每小时检查一次。也可以在 Settings → Plugins 里点 Check for updates → Update，会再过一遍审查。

## 开发

- 源码在 `tools/desktop-bridge-src/`，按职责分文件。改完跑 `node tools/desktop-bridge-src/build.mjs`，它按固定顺序拼成这里的 `plugin.js`。别直接改 `plugin.js`。
- 测试：`node tests/desktop-bridge.mjs`、`node tests/desktop-bridge-build.mjs`（含 `build.mjs --check`）、`node tests/desktop-snapshot.mjs`
