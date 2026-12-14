#!/usr/bin/env bash
# AppLiteMode installer. Idempotent — safe to re-run.
#
# Builds AppLiteMode.swift with the local swiftc (no prebuilt binary ships in
# this repo) and keeps it running under launchd.
#   ./install.sh             build + install + (re)load
#   ./install.sh uninstall   unload + remove everything it installed
set -euo pipefail

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LABEL="dev.warp.applitemode"
APP_DIR="$HOME/Library/Application Support/AppLiteMode"
BIN="$APP_DIR/bin/AppLiteMode"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$HOME/Library/Logs/AppLiteMode.log"

if [ "$(uname -s)" != "Darwin" ]; then
  echo "AppLiteMode 只支持 macOS。" >&2
  exit 1
fi

if [ "${1:-}" = "uninstall" ]; then
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  rm -f "$PLIST"
  rm -rf "$APP_DIR"
  echo "已卸载 AppLiteMode（日志 $LOG 保留）。"
  exit 0
fi

if ! command -v swiftc >/dev/null 2>&1; then
  echo "找不到 swiftc。先装 Xcode Command Line Tools：xcode-select --install" >&2
  exit 1
fi

mkdir -p "$APP_DIR/bin" "$HOME/Library/LaunchAgents"
cp "$SRC_DIR/AppLiteMode.swift" "$APP_DIR/AppLiteMode.swift"
swiftc -O "$APP_DIR/AppLiteMode.swift" -o "$BIN"

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>$LABEL</string>
    <key>ProgramArguments</key>
    <array>
        <string>$BIN</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>ProcessType</key>
    <string>Background</string>
    <key>LowPriorityIO</key>
    <true/>
    <key>StandardOutPath</key>
    <string>$LOG</string>
    <key>StandardErrorPath</key>
    <string>$LOG</string>
</dict>
</plist>
EOF

# Reload so a rebuilt binary actually takes effect.
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"

cat <<EOF
已安装并启动 AppLiteMode。
还差一步：系统设置 → 隐私与安全性 → 辅助功能，把
  $BIN
加进去并打开。没有这个权限它看不到窗口，什么也不会做。
日志：$LOG
EOF
