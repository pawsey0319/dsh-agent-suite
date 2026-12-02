#!/usr/bin/env bash
# Agent Radar 一键安装（下载 → 解包 → 体检）。默认只装独立版，不写任何配置。
#
#   独立版（Claude Code / Codex / DuMate / WorkBuddy，不需要 DSH）
#     curl -fsSL https://raw.githubusercontent.com/pawsey0319/dsh-agent-suite/main/install.sh | bash
#
#   顺便把 hooks / notify 真的写进去（会先备份，失败回滚）
#     curl -fsSL .../install.sh | bash -s -- --apply
#
#   只装 DSH 插件（需要已安装 DSH 桌面版）
#     curl -fsSL .../install.sh | bash -s -- --plugin
#
# 退出码：0 装上并通过体检；1 安装失败；2 参数错误；3 体检有 FAIL（已装上，需人工看一眼）。
set -euo pipefail

REPO="pawsey0319/dsh-agent-suite"
TARBALL_NAME="agent-radar"
DEST="${AGENT_RADAR_HOME:-$HOME/.agent-radar}/pkg"
MODE="standalone"
APPLY=0
PINNED_VERSION="1.0.1"   # 拿不到 GitHub API 时的兜底版本

say() { printf '%s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

while [ $# -gt 0 ]; do
  case "$1" in
    --apply) APPLY=1 ;;
    --plugin) MODE="plugin" ;;
    --standalone) MODE="standalone" ;;
    -h|--help) sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "未知参数 $1（可用：--apply / --plugin / --standalone）" ;;
  esac
  shift
done

need() { command -v "$1" >/dev/null 2>&1 || die "缺少命令：$1"; }
need curl; need tar; need node

node_major="$(node -p 'process.versions.node.split(".")[0]')"
[ "$node_major" -ge 18 ] || die "需要 Node 18+，当前 $(node -v)"
[ "$(uname -s)" = "Darwin" ] || die "目前只支持 macOS（胶囊是原生 AppKit）"

version=""
if command -v gh >/dev/null 2>&1; then
  version="$(gh release view --repo "$REPO" --json tagName --jq '.tagName' 2>/dev/null | sed 's/^v//' || true)"
fi
if [ -z "$version" ]; then
  version="$(curl -fsSL "https://api.github.com/repos/$REPO/releases/latest" 2>/dev/null \
    | grep -m1 '"tag_name"' | sed 's/.*"v\{0,1\}\([0-9.]*\)".*/\1/' || true)"
fi
[ -n "$version" ] || { version="$PINNED_VERSION"; warn "查不到最新版本，回退到 $version"; }

if [ "$MODE" = "plugin" ]; then
  tgz="pawsey0319-dsh-agent-suite-$version.tgz"
  url="https://github.com/$REPO/releases/download/v$version/$tgz"
  say "Agent Radar 插件 $version：$url"
  cli="/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"
  if [ -x "$cli" ]; then
    say ""
    say "下一步（在 DSH 里执行这一句即可安装）："
    say "  plugin_manager install_bundle $url"
    say ""
    say "也可以在终端跑："
    say "  \"$cli\" plugin --profile desktop add $url"
  else
    say "没找到 DSH 桌面版。装好 DSH 后重跑，或在 DSH 会话里执行："
    say "  plugin_manager install_bundle $url"
  fi
  exit 0
fi

url_base="https://github.com/$REPO/releases/download/v$version"
# 资产文件名里的版本是「独立版自己的版本」（如 agent-radar-1.0.1.tgz），与 suite 版本（v0.9.22）不同名，必须从 Release 资产清单里取。
asset=""
if command -v gh >/dev/null 2>&1; then
  asset="$(gh release view "v$version" --repo "$REPO" --json assets --jq '.assets[].name' 2>/dev/null | grep -m1 '^agent-radar-[0-9].*\.tgz$' || true)"
fi
if [ -z "$asset" ]; then
  asset="$(curl -fsSL "https://api.github.com/repos/$REPO/releases/tags/v$version" 2>/dev/null \
    | grep -o '"name": *"agent-radar-[0-9][0-9.]*\.tgz"' | head -1 | sed 's/.*"\(agent-radar-[0-9.]*\.tgz\)"/\1/' || true)"
fi
[ -n "$asset" ] || { asset="$TARBALL_NAME-$PINNED_VERSION.tgz"; warn "查不到资产名，回退到 $asset"; }
url="$url_base/$asset"
say "下载 Agent Radar 独立版 ${version}（${asset}）"
say "  $url"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
curl -fsSL --retry 3 -o "$tmp/pkg.tgz" "$url" || die "下载失败：$url"

mkdir -p "$DEST"
find "$DEST" -mindepth 1 -maxdepth 1 -exec rm -rf {} + 2>/dev/null || true
tar -xzf "$tmp/pkg.tgz" -C "$DEST" --strip-components=1 || die "解包失败"
bin="$DEST/packages/agent-radar/bin/agent-radar.mjs"
[ -f "$bin" ] || die "包结构不对，缺少 $bin"

say ""
say "已解包到 $DEST"
node "$bin" --version

say ""
say "体检（只读，不改任何配置）"
set +e
node "$bin" doctor
doc_rc=$?
set -e

say ""
if [ "$APPLY" = "1" ]; then
  say "写入各家接入（写前备份，失败回滚）"
  node "$bin" install --all --apply
  say ""
  say "启动守护进程 + 胶囊：node \"$bin\" start"
  say "随时体检：node \"$bin\" doctor   卸载：node \"$bin\" uninstall --all --apply"
else
  say "接下来两步："
  say "  1) node \"$bin\" install --all            # 先看计划（dry-run，不写文件）"
  say "  2) node \"$bin\" install --all --apply     # 确认后真写入"
  say "  或一次性带上 --apply 重跑本脚本"
fi

case "$doc_rc" in
  0) say ""; say "完成。"; exit 0 ;;
  1|3) say ""; say "已装上；doctor 有需要你确认的项（上面 WARN/FAIL）——多半是还没 start，或某家 hooks/notify 未写。"; exit 3 ;;
  *) die "doctor 异常退出（rc=${doc_rc}）" ;;
esac
