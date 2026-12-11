#!/usr/bin/env bash
# bnote-deploy: typecheck → tauri build → hand the swap to launchd →
# (graceful quit) → stop every instance → replace /Applications/bnote.app →
# sign (stable identity) → relaunch → verify.
#
# Why the swap runs under launchd: this script is usually started inside bnote
# (the coding agent's shell, or the integrated terminal). Quitting bnote closes
# that terminal, so a plain foreground script is killed right before the
# replacement. `launchctl submit` runs the swap phase with PPID 1, outside
# bnote's process tree, so it survives the quit; the result is appended to
# ~/Library/Logs/bnote-deploy.log. `nohup` is not enough: it only ignores
# SIGHUP, while the process is still in the terminal's session and can be
# torn down with it.
#
# The caller asks bnote to quit only after the job is submitted, in its own
# TCC context (the same osascript that has always worked). The job waits for
# the instances to disappear and escalates to SIGTERM/SIGKILL if that request
# never lands (an external terminal may not hold the Automation grant).
set -euo pipefail

APP_ID="com.bnote.app"
APP_DST="/Applications/bnote.app"
APP_BIN="$APP_DST/Contents/MacOS/bnote"
# Local code signing identity (created by scripts/setup-dev-signing.sh). Signing is
# mandatory: without it the app's designated requirement is the cdhash, so every
# rebuild invalidates the macOS accessibility grant - that is where the
# "granted, then asked again" loop comes from.
SIGN_KC="$HOME/Library/Keychains/bnote-dev.keychain-db"
SIGN_ID="bnote-dev"
SIGN_PASS="${BNOTE_SIGN_PASSWORD:-bnote-dev-sign}"

SELF="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)"
BUNDLE_SRC="$ROOT/src-tauri/target/release/bundle/macos/bnote.app"
DMG_DIR="$ROOT/src-tauri/target/release/bundle/dmg"

# The swap phase's own log. Fixed name on purpose: after the app restarts the
# next session reads the last deploy's result here.
LOG="${BNOTE_DEPLOY_LOG:-$HOME/Library/Logs/bnote-deploy.log}"
JOB_LABEL="com.bnote.deploy"

# bnote instances that may be running at the same time: the /Applications bundle,
# a locally built bundle, the pnpm tauri dev debug binary, a release binary run
# directly. Identify them only by executable path (ps comm), never by command
# line: the repo path itself contains "bnote", so pgrep -f would also kill the
# editor's language server.
# awk instead of a shell while loop: under pipefail the loop would carry the
# "no match on the last round" failure status out, and the failed command
# substitution would abort the script silently under set -e.
instance_pids() {
  ps -Ao pid=,comm= | awk -v root="$ROOT" '
    { pid = $1; sub(/^[[:space:]]*[^[:space:]]+[[:space:]]+/, "", $0)
      if ($0 ~ /\/bnote\.app\/Contents\/MacOS\/bnote$/) print pid
      else if ($0 == root "/src-tauri/target/debug/bnote" ||
               $0 == root "/src-tauri/target/release/bnote") print pid }'
}

# Only the processes of the freshly replaced bundle (used for launch verification).
app_bin_pids() {
  ps -Ao pid=,comm= | awk -v app="$APP_BIN" '
    { pid = $1; sub(/^[[:space:]]*[^[:space:]]+[[:space:]]+/, "", $0); if ($0 == app) print pid }'
}

# At most $1 x 0.5s.
wait_gone() {
  local rounds="${1:-20}"
  for _ in $(seq 1 "$rounds"); do
    [ -z "$(instance_pids)" ] && return 0
    sleep 0.5
  done
  return 1
}

kill_instances() {
  local signal="$1" pids
  pids="$(instance_pids | tr '\n' ' ')"
  [ -z "${pids// /}" ] && return 0
  # shellcheck disable=SC2086 - pids must be split on whitespace into several arguments
  kill "-$signal" $pids 2>/dev/null || true
}

MODE=deploy
SWAP_ENV=""
SKIP_TYPECHECK=0
BUILD_ONLY=0
DRY_RUN=0
WAIT=0
for arg in "$@"; do
  case "$arg" in
    --skip-typecheck) SKIP_TYPECHECK=1 ;;
    --build-only) BUILD_ONLY=1 ;;
    --dry-run) DRY_RUN=1 ;;
    --wait) WAIT=1 ;;
    --swap) MODE=swap ;;
    --*)
      echo "用法: deploy.sh [--skip-typecheck] [--build-only] [--dry-run] [--wait]"; exit 1 ;;
    *)
      # Internal: the env file passed by the caller to the --swap phase.
      if [ "$MODE" = swap ] && [ -z "$SWAP_ENV" ]; then
        SWAP_ENV="$arg"
      else
        echo "用法: deploy.sh [--skip-typecheck] [--build-only] [--dry-run] [--wait]"; exit 1
      fi ;;
  esac
done

# The swap phase logs a final marker the caller (and the next session) can read.
DONE=0
cleanup() {
  local status=$?
  if [ -n "$SWAP_ENV" ] && [ -f "$SWAP_ENV" ]; then rm -f "$SWAP_ENV"; fi
  if [ "$MODE" = swap ]; then
    if [ "$DONE" -ne 1 ]; then
      echo "BNOTE_DEPLOY_FAILED (exit $status)"
    fi
    # `launchctl submit` registers a KeepAlive job: launchd restarts it after every
    # exit, so the swap would replace and relaunch bnote every ~10s forever.
    # Deregister the job so a swap runs exactly once, on success and on failure
    # alike. This is the last action on purpose: removing the job also SIGTERMs
    # this process, so nothing may follow it.
    launchctl remove "$JOB_LABEL" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

# ---------------------------------------------------------------------------
# Swap phase: runs under launchd, independent of the app being replaced.
# ---------------------------------------------------------------------------
if [ "$MODE" = swap ]; then
  # Only a custom signing password travels in the env file; the default lives
  # in this script. Remove the file when the job ends.
  if [ -n "$SWAP_ENV" ] && [ -f "$SWAP_ENV" ]; then
    # shellcheck disable=SC1090
    . "$SWAP_ENV"
  fi

  echo "=== bnote deploy swap $(date '+%F %T') ==="
  echo "    root: $ROOT"

  # The caller sends the graceful quit right after submitting this job. Give it
  # time to land, then escalate without AppleScript: a TCC prompt for an
  # unbundled /bin/bash under launchd would be worse than a plain signal.
  if ! wait_gone 30; then
    echo "    未等到退出请求，发送 SIGTERM"
    kill_instances TERM
    if ! wait_gone 10; then
      echo "    SIGTERM 无效，发送 SIGKILL"
      kill_instances KILL
      if ! wait_gone 10; then
        echo "错误: 仍有实例在运行，已中止（避免替换后跑的还是旧进程）:"
        instance_pids | sed 's/^/    pid /'
        exit 1
      fi
    fi
  fi
  echo "    已无运行中的实例"

  echo "==> 替换 $APP_DST"
  rm -rf "$APP_DST"
  [ -e "$APP_DST" ] && { echo "错误: 旧包未能删除（${APP_DST}）"; exit 1; }
  ditto "$BUNDLE_SRC" "$APP_DST"
  [ -x "$APP_BIN" ] || { echo "错误: 替换后未找到可执行文件 $APP_BIN"; exit 1; }

  echo "==> 签名（稳定代码身份）"
  # Without a stable identity the TCC grant is invalidated on every rebuild. Fail
  # here rather than silently deploying a bundle that "has no permissions again"
  # on the next launch.
  if [ ! -f "$SIGN_KC" ]; then
    echo "错误: 找不到签名身份 $SIGN_KC"
    echo "      先跑: scripts/setup-dev-signing.sh（只需一次）"
    exit 1
  fi
  security unlock-keychain -p "$SIGN_PASS" "$SIGN_KC"
  codesign --force --sign "$SIGN_ID" --identifier "$APP_ID" --timestamp=none "$APP_DST"
  codesign --verify --strict "$APP_DST"
  DR="$(codesign -d -r- "$APP_DST" 2>&1 | grep 'designated =>' | sed 's/^[[:space:]]*//')"
  case "$DR" in
    *"certificate root"*) echo "    $DR" ;;
    *) echo "错误: 签名没有形成稳定身份（DR 不是证书锚定）: $DR"; exit 1 ;;
  esac
  echo "    辅助功能授权从此跨重建有效"

  echo "==> 启动并验证"
  open "$APP_DST"
  # Wait for the new bundle's own process to appear: the first launch of a new
  # bundle runs through system verification and can be slower than open returns.
  pids=""
  for _ in $(seq 1 40); do
    pids="$(app_bin_pids | tr '\n' ' ')"
    if [ -n "${pids// /}" ]; then break; fi
    sleep 0.5
  done
  if [ -n "${pids// /}" ]; then
    echo "✓ 新版已在运行: $pids"
    echo "  dmg: $(ls -t "$DMG_DIR"/*.dmg 2>/dev/null | head -1 || echo '无')"
    echo "BNOTE_DEPLOY_DONE ok pid=$pids"
    DONE=1
    exit 0
  fi
  echo "警告: 未检测到 $APP_BIN 的进程，请手动检查"
  instance_pids | sed 's/^/    pid /'
  exit 1
fi

# ---------------------------------------------------------------------------
# Build phase: stays in the caller's session (needs pnpm/cargo).
# ---------------------------------------------------------------------------
cd "$ROOT"

if [ "$DRY_RUN" = 1 ]; then
  echo "== dry run =="
  echo "1. [typecheck]   pnpm exec tsc --noEmit"
  echo "2. [build]       pnpm tauri build [--bundles app；--build-only 时打全量含 DMG]"
  echo "3. [handoff]     launchctl submit -l $JOB_LABEL -- deploy.sh --swap"
  echo "                 （挂到 launchd 下，PPID 1；bnote 退出不会杀掉它）"
  echo "4. [quit]        osascript 请求 bnote 退出（调用者的 TCC 上下文）"
  echo "5. [swap]        作业等待实例消失 → 必要时 SIGTERM/SIGKILL → 替换 → 签名 → open"
  echo "6. [verify]      新包进程出现即写 BNOTE_DEPLOY_DONE；日志 $LOG"
  echo "root=$ROOT"
  echo
  echo "当前检测到的实例: $(instance_pids | tr '\n' ' ')"
  exit 0
fi

echo "==> 1/6 类型检查"
if [ "$SKIP_TYPECHECK" = 0 ]; then
  pnpm exec tsc --noEmit
else
  echo "    (跳过)"
fi

echo "==> 2/6 构建 (tauri build)"
# Deployment only needs the .app: the DMG is laid out by create-dmg through a
# Finder AppleScript, takes about half a minute and fails occasionally (leaving
# a mounted volume) - replacing the running instance does not need it, only
# --build-only builds it.
# The cargo release rebuild (asset embedding, also triggered by front-end
# changes) is the real time sink and cannot be skipped.
if [ "$BUILD_ONLY" = 1 ]; then
  BUILD_ARGS=()
else
  BUILD_ARGS=(--bundles app)
fi
# The .app is the deployment artifact; if the build did not finish cleanly but the
# .app is newer than the marker (a fallback for a previous DMG failure, almost
# never reached with --bundles app), continue as long as it was produced by this
# round.
marker="$(mktemp -t bnote-build)"
# Under bash 3.2 + set -u expanding an empty array ("${[@]}") raises
# unbound variable; guard it with ${[@]+...}
if pnpm tauri build ${BUILD_ARGS[@]+"${BUILD_ARGS[@]}"} >/tmp/bnote-build.log 2>&1; then
  tail -4 /tmp/bnote-build.log
elif [ -d "$BUNDLE_SRC" ] && [ -n "$(find "$BUNDLE_SRC" -newer "$marker" -print -quit)" ]; then
  echo "    ⚠ 构建未正常结束，但 .app 已重新产出，继续部署"
  tail -15 /tmp/bnote-build.log | sed 's/^/    | /'
else
  echo "错误: 构建失败且 .app 未重新产出，中止"
  tail -30 /tmp/bnote-build.log
  rm -f "$marker"
  exit 1
fi
rm -f "$marker"
[ -d "$BUNDLE_SRC" ] || { echo "错误: 未找到构建产物 $BUNDLE_SRC"; exit 1; }

if [ "$BUILD_ONLY" = 1 ]; then
  echo "==> 完成（仅构建）。产物:"
  echo "    app: $BUNDLE_SRC"
  echo "    dmg: $(ls -t "$DMG_DIR"/*.dmg 2>/dev/null | head -1 || echo '无')"
  exit 0
fi

echo "==> 3/6 交接给 launchd"
mkdir -p "$(dirname "$LOG")"
rm -f "$LOG"
# A stale job from an earlier deploy must not be reused (launchctl refuses a
# duplicate label, and removing a finished job is harmless).
launchctl remove "$JOB_LABEL" >/dev/null 2>&1 || true

ENV_FILE=""
if [ -n "${BNOTE_SIGN_PASSWORD:-}" ]; then
  ENV_FILE="$(mktemp -t bnote-deploy-env)"
  printf 'export BNOTE_SIGN_PASSWORD=%q\n' "$BNOTE_SIGN_PASSWORD" >"$ENV_FILE"
  chmod 600 "$ENV_FILE"
fi
PHASE2=(/bin/bash "$SELF" --swap)
if [ -n "$ENV_FILE" ]; then PHASE2+=("$ENV_FILE"); fi
SUBMIT=(submit -l "$JOB_LABEL" -o "$LOG" -e "$LOG")
if ! launchctl "${SUBMIT[@]}" -- "${PHASE2[@]}"; then
  [ -n "$ENV_FILE" ] && rm -f "$ENV_FILE"
  echo "错误: launchctl submit 失败，未做任何替换"
  exit 1
fi
echo "    已提交后台作业 ${JOB_LABEL}（log: ${LOG}）"

echo "==> 4/6 请求当前实例退出"
# Keep the graceful quit in the caller's context: inside bnote it is attributed
# to bnote (the grant the old script already had). The launchd job waits for
# the process to disappear and escalates by itself if this request never lands.
osascript -e "tell application id \"$APP_ID\" to quit" >/dev/null 2>&1 || true

if [ "$WAIT" = 1 ]; then
  echo "==> 5-6/6 等待后台作业完成（--wait）"
  for _ in $(seq 1 600); do
    if grep -qE '^BNOTE_DEPLOY_(DONE|FAILED)' "$LOG" 2>/dev/null; then break; fi
    sleep 0.5
  done
  tail -n 40 "$LOG" 2>/dev/null || true
fi

echo "==> 部署已交接；bnote 退出后由 launchd 完成替换、签名与重启。"
echo "    结果日志: $LOG"
