#!/usr/bin/env bash
# Fetch buzz-acp and git-credential-nostr from the last Buzz Desktop release that
# shipped them (0.5.30). Buzz Desktop 1.0 dropped both: buzz-wake's sidecar runs
# buzz-acp, and pushing to Buzz-hosted git repos needs git-credential-nostr.
#
#   scripts/fetch-legacy-binaries.sh [dest-dir]
#
# Only those two files are unpacked, after the tarball matches the digest GitHub
# publishes for the release. Each file, fresh or already in place, must then
# match its own pinned digest for this machine's architecture and pass codesign
# as Block, Inc. Idempotent: an existing, valid copy is left alone.
set -euo pipefail

VERSION=0.5.30
TEAM_ID=EYF346PHUG
DEST="${1:-$HOME/.buzz-wake/vendor/buzz-desktop-$VERSION}"
BINARIES=(buzz-acp git-credential-nostr)

# The release ships one thin binary per architecture, so the pins are per
# architecture too: a copy migrated from another Mac fails them and is replaced.
case "$(uname -m)" in
  arm64)
    ASSET="Buzz_${VERSION}_aarch64.app.tar.gz"
    SHA256=33aff86867f7e17b0877376f89a46e0dfee7d0d5f9de199a3141c9658ce84367
    BUZZ_ACP_SHA256=5c8e31011589bf98bc0b7324ac453d56d9e32eabe1cb4313cc8201ee23d5518f
    HELPER_SHA256=e65c1890f75238ab2c68ffa8f654ceaa8982d85c080c48d661a345e2866b9ea9
    ;;
  x86_64)
    ASSET="Buzz_${VERSION}_x64.app.tar.gz"
    SHA256=f7ace4bf7d2bd1b2c2e63a9963ef461cf1648ca4ea0ed4dfc11dea229eab89ae
    BUZZ_ACP_SHA256=7250d5f3e62b93a75eb7c0775403180e03e3a9d2b8177da115dcef6e78f5bb35
    HELPER_SHA256=be2f761069cb828ae7b993b1d1f9f1ff8c1008aa1f2e41e14c78482ad3645ee9
    ;;
  *)
    echo "不支持的架构: $(uname -m)" >&2
    exit 1
    ;;
esac
URL="https://github.com/block/buzz/releases/download/desktop-v$VERSION/$ASSET"

pinned() {
  case "$1" in
    buzz-acp) echo "$BUZZ_ACP_SHA256" ;;
    git-credential-nostr) echo "$HELPER_SHA256" ;;
  esac
}

# The digest pins the exact file; the signature requirement ties it to Block's
# Developer ID, which reading TeamIdentifier out of `codesign -dv` never did.
verify() {
  local file="$1"
  [ -f "$file" ] || return 1
  echo "$(pinned "$(basename "$file")")  $file" | shasum -a 256 -c - >/dev/null 2>&1 || return 1
  codesign --verify --strict \
    -R="anchor apple generic and certificate leaf[subject.OU] = \"${TEAM_ID}\"" "$file" 2>/dev/null
}

present=1
for name in "${BINARIES[@]}"; do
  verify "$DEST/$name" || present=0
done
if [ "$present" = 1 ]; then
  echo "已存在且校验通过: ${DEST}"
  exit 0
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"; for n in "${BINARIES[@]}"; do rm -f "$DEST/.$n.$$"; done' EXIT

# Braces on every expansion below: macOS bash 3.2 reads the bytes of a
# full-width character right after a bare $NAME as part of the name.
echo "下载 ${URL}"
# A progress bar on a terminal; a stalled transfer (under 10 KB/s for a minute)
# times out and is retried instead of hanging the installer with no output.
progress=(-sS)
[ -t 2 ] && progress=(-#)
curl -fL "${progress[@]}" --retry 2 --connect-timeout 20 --speed-limit 10240 --speed-time 60 \
  -o "$TMP/$ASSET" "$URL"
echo "$SHA256  $TMP/$ASSET" | shasum -a 256 -c - >/dev/null || {
  echo "摘要不符，已中止: ${ASSET}" >&2
  exit 1
}

members=()
for name in "${BINARIES[@]}"; do members+=("Buzz.app/Contents/MacOS/$name"); done
tar -xzf "$TMP/$ASSET" -C "$TMP" "${members[@]}"

# Verify outside the half-unpacked .app: inside it codesign checks the bundle
# seal, which two loose files can never satisfy.
mkdir -p "$TMP/out"
for name in "${BINARIES[@]}"; do
  mv "$TMP/Buzz.app/Contents/MacOS/$name" "$TMP/out/$name"
  verify "$TMP/out/$name" || {
    echo "${name} 和已知的官方文件对不上（摘要或 Block, Inc.（${TEAM_ID}）签名），已中止" >&2
    exit 1
  }
done

# Copy under a temporary name, then rename: a copy cut short never sits under the
# final name, and a binary already running keeps its own inode.
mkdir -p "$DEST"
for name in "${BINARIES[@]}"; do
  cp -p "$TMP/out/$name" "$DEST/.$name.$$"
  mv -f "$DEST/.$name.$$" "$DEST/$name"
done
(cd "$DEST" && shasum -a 256 "${BINARIES[@]}" > SHA256SUMS)
echo "已放到 ${DEST}"
for name in "${BINARIES[@]}"; do echo "  ${DEST}/${name}"; done
