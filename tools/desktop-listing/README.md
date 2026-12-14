# buzz-wake 登记：把终端里运行的 agent 列进 Buzz 1.0 的 Agents 页

这是一个一次性的 Buzz Desktop 插件。

Buzz 1.0 的 Agents 页只显示 owner 签名、并且带 `runtime` 标签的 kind 30177 记录。0.5.x 时代建的 agent 没有这个标签，1.0 会把它藏起来，并提示你导入。

插件以 owner 的身份重发这条记录：内容一字不改，只加一个 `runtime=buzzwake.bridge/terminal`。效果：

- agent 出现在 Agents 页，标为「在别处运行」。Desktop 不会运行它，也删不掉它。
- @ 它时不再弹「Import … ?」，会话里也不再出现 Connect 卡片。
- 不把私钥交给 Desktop，不改 agent 的资料（kind 0），随时可以撤回。

新建的 agent 还没有这条记录，插件也能按 Desktop 自己新建时的写法发布一条，见下面「新建」。从零新建一个由 buzz-wake 运行的 agent：`./install.sh` 能生成私钥，引导你在 Desktop 里签 owner 授权，并替它发布资料。

## 先改 TARGET

`plugin.js` 开头写死了要登记的那一条记录：

```js
export const TARGET = {
  agent: '<agent 的 hex 公钥>',
  owner: '<你自己的 hex 公钥>',
  host: '<社区主机名，relay 地址里的主机部分>',
  name: '', // 只在新建时用：Agents 页上的名字，留空就取 agent 资料里的显示名
}
```

当前登录的身份或社区和 TARGET 不符时，页面只读，不能写入。

## 登记

1. 打开 Settings → Plugins → Manage plugins，点 **Add**，在 Add from folder 下点 **Browse**，选这个文件夹。
   - 必须用 Browse，拖进去的文件夹会被复制一份。
   - 提示 "Only install code you trust." 时继续，保持 Enable plugin 开着。
   - 报签名错误时：说明本机要求插件签名（设了 `BUZZ_REQUIRE_PLUGIN_SIGNATURES=1`，或有 `plugin-trust.json`）。
2. 打开「buzz-wake 登记」页，核对当前记录没有 runtime。这个页面不在 Settings 里，在 Messages 左侧栏顶部，排在 Activity、Drafts & sent 下面；看不到就展开侧栏，或按 ⌘R。点「预览登记」，看一眼将要发布的完整事件，2 秒后点「确认写入」。
3. 提示「已登记，relay 上已是新记录」后，按 ⌘R。
4. 到 Agents 页查看。这个 agent 的摘要会显示 **Harness unavailable**，这是正常的：它的 harness 是终端里的 buzz-wake，不在 Desktop 里。
5. 在 Settings → Plugins 里停用这个插件。

## 新建（新 agent 还没有记录时）

1. 先让新 agent 带着你的授权发布资料。安装向导发现它还没有资料时会提议替它发布；跳过了的话，用它那个 profile 的 `bin/buzz users set-profile --name …`。
2. 把 TARGET.agent 改成新 agent 的公钥，就是安装向导显示的 hex。`name` 可以留空。
3. 按「登记」的第 1 步安装插件，打开页面。只有 relay 上还没有记录、而且新 agent 的资料带着你的授权时，才出现「预览新建」。公钥填错了，资料里就没有你的授权，页面会说明原因，不会新建。
4. 预览，2 秒后确认写入。之后同「登记」的第 3–5 步。

## 撤回

重装插件，点「预览撤回」，再点「确认写入」，然后按 ⌘R。relay 上会换回不带 runtime 的记录，content 不变。新建的记录撤回后也是这样：记录还在，只是 Agents 页不再显示它。

## 注意

- 别点卡片上的 **Make my bestie**。点了它会成为新 Solo 对话的默认助手，之后那里的每条消息都会叫醒终端。
- Import 对话框里仍会列出这个 agent，别在那里点 Import as。
- Desktop 每次启动、重连或 ⌘R 后，要先读完列表（通常几秒）才生效，而且只在写入的那个社区生效。
- relay 上的记录会比预览多一个 `client-id` 标签：Desktop 的 outbox 给它发出的每个事件都加一个（`src/features/relay/outbox.ts`），Desktop 自己写记录时也一样。撤回时会去掉。
- 测试：`node tests/desktop-listing.mjs`。
