# AppLiteMode：关掉 Buzz Desktop 窗口就自动退出应用

> **只适用于 Buzz Desktop 0.5.x。** 1.0 换了包标识（`xyz.block.buzz.desktop`）和进程名（`Buzz`），AppLiteMode 找不到它，什么也不做：不报错，也不会误杀。用上 1.0 的可以卸载：`./tools/applitemode/install.sh uninstall`。之前用 `launchctl disable` 停过的，以后要重装得先 `launchctl enable gui/$(id -u)/dev.warp.applitemode`。

Buzz Desktop 关窗后进程还驻留在后台，继续占内存。AppLiteMode 是一个常驻的小 watcher：**Buzz Desktop 的窗口全部关掉超过 6 秒，就把整个应用退出**，内存随之释放。下次要用时再从 Dock / Spotlight 打开即可。

它不做任何调优，省内存的办法就是退出应用。

## 先确认你能不能用

退出的是**整个 Buzz Desktop**，所以下面两种情况关窗后会断：

| 你的用法 | 关窗后的后果 | 建议 |
|---|---|---|
| buzz-wake 跑 `desktop` 模式 | Desktop 被退出，没人接 relay 推送，**终端不会再被叫醒** | 先改成 `both` 或 `standalone`（有 launchd sidecar 兜底），或者别装 |
| 在 Desktop 里托管 agent | 这些 agent 跟着停掉 | 别装 |
| buzz-wake 跑 `both` / `standalone` | 无影响，sidecar 照常推送 | 可以装 |

查自己的模式：

```bash
python3 -c 'import json;print(json.load(open("'$HOME'/.buzz-wake/install.json"))["mode"])'
```

## 行为

- 每 2 秒通过辅助功能 API 看一次 `xyz.block.buzz.app` 有没有窗口
- 只有**出现过窗口之后**再全部关掉才算数：Desktop 启动时还没开窗的那几秒不会误杀
- 无窗口持续 6 秒 → 先 `NSRunningApplication.terminate()`（等同 ⌘Q），失败再 `killall -TERM buzz-desktop`
- 没有辅助功能权限时拿不到窗口信息，**什么也不做**

## 装

需要 macOS 和 `swiftc`（Xcode Command Line Tools）。仓库里只有源码，在本机编译，装之前可以先读一遍 `AppLiteMode.swift`（不到 100 行）。

```bash
./tools/applitemode/install.sh
```

然后在 **系统设置 → 隐私与安全性 → 辅助功能** 里加入 `~/Library/Application Support/AppLiteMode/bin/AppLiteMode` 并打开。

重复跑 `install.sh` 会重新编译。二进制变了，macOS 可能把之前给的辅助功能授权作废，看日志里一直没有动静时去那里删掉旧条目重新加。

日志：`~/Library/Logs/AppLiteMode.log`，每次退出 Desktop 会有一行 `AppLiteMode: requested termination for xyz.block.buzz.app`。

## 卸载

```bash
./tools/applitemode/install.sh uninstall
```
