#!/usr/bin/env bash
# macOS の確認の VM を Tart で作り、VM の鍵 (../vm-lock.cjs) を取って起動する。vm-checks の SKILL.md「流し手」・README.md
#   vm.sh create <VM> --image <OCI の画像> [--minutes N] [--wait N]
#   vm.sh setup <VM> [--minutes N] [--wait N]
#   vm.sh stage <VM> [--display <WxH>] [--minutes N] [--wait N]
#   vm.sh warm <VM> [--minutes N] [--wait N]
#   vm.sh run <VM> [--staging] [--cold] [--minutes N] [--wait N] [--out <dir>] [--boot N] -- <host command...>
#   vm.sh prepare <VM> [--japanese] [--no-notifications] [--node]
#   vm.sh exec <VM> [-i] <command...>
#   vm.sh put <VM> <host file> <guest file>
#   vm.sh get <VM> <guest file> <host file>
#   vm.sh screenshot <VM> <file.png> [--window <アプリ・窓の題>]
#   vm.sh record <VM> <file.mov> --seconds N [--window <アプリ・窓の題>]
#   vm.sh status
# ホストのコマンドは対話しないものにする (標準入力が端末のときは渡さない)
# create は画像を複製して、ゲストエージェント (tart exec) を入れ、Gatekeeper を入れ直した、きれいな状態の VM を作る
# setup は VM の窓を出して、画面と入力を使う許可を、ユーザーがゲストエージェントに与えるのを待ち、そろったら止める
# (窓がフォーカスを取るので、呼ぶ側が input-takeover の鍵を取る)
# stage は撮影の見た目 (2倍の Retina・日本語・ライト・既定の壁紙) を当てた状態を、別の VM (<VM>-staging) に作る
# warm は、きれいな状態の VM を起動し、デスクトップが落ち着いた所で止めた状態 (メモリーを含む) を、別の VM (<VM>-warm) に作る
# run はその回だけの複製 (<VM>-run-<pid>) を起動して、ホストのコマンドに VM_NAME・VM_TART_NAME・VM_OUT_DIR・VM_SH を
# 渡し、終わったら複製を消す。run の --staging は <VM>-staging から複製する。
# --staging でない run は、使える <VM>-warm があれば、それを複製して再開する。無い・古い・再開できない・再開で消えた壁紙が戻らないとき、--cold を付けたときは、きれいな状態の VM から起動する。
# prepare・exec・put・get・screenshot・record は run の中で使う
# prepare は、確認に要る分だけ、起動した複製を整える (日本語・通知を出さない・ホストの node を ~/bin/node に置く)
# 画面を使う呼び出し (撮影・窓の一覧・画面の操作) が 60 秒 (record は録る秒数を足す。prepare・stage のスクリプトは 180 秒) で
# 戻らなければ、VM の画面が止まったとみて、screenshot・record・prepare・stage・warm は 124 で終わる。run は、起動か再開の直後の撮影か画面の操作が戻らなければ、ホストのコマンドを流さずに 124 で終わる
# put・get は大きなファイルを区切って運ぶ (tart exec の標準入出力は、一度に約 40MB を流すと Transport became inactive で切れる)
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd -P)
# shellcheck source=../host-command.sh
source "$HERE/../host-command.sh"
VM_SH="$HERE/$(basename "$0")"
LOCK="$HERE/../vm-lock.cjs"
TART=tart
STATE_ROOT=${XDG_STATE_HOME:-$HOME/.local/state}/vm-checks/tart
# ゲストエージェント: Cirrus Labs の Developer ID で署名した版を、ハッシュを確かめて入れる。許可 (TCC) はこの署名に付く
AGENT_VERSION=0.16.0
AGENT_URL="https://github.com/openai/tart-guest-agent/releases/download/v$AGENT_VERSION/tart-guest-agent-darwin-all.tar.gz"
AGENT_SHA256=eba1075696c9ef92fd9da6a7d66e2fcaf999f12ea313d83630dea994cfbc459d
AGENT_BIN=/usr/local/bin/tart-guest-agent
# 撮影の画面。2880x1800 を 2倍で描く (論理 1440x900)。Mac App Store の画面写真の大きさの1つ
STAGING_DISPLAY=2880x1800
# vanilla の画像のアカウント (cirruslabs/macos-image-templates)
GUEST_USER=admin
GUEST_PASSWORD=admin
# VM の画面を使う呼び出しを待つ上限の秒数。混んだホストでふつうにかかる時間より長くする。VM_CHECKS_CALL_LIMIT (秒) はテスト専用
CALL_LIMIT=${VM_CHECKS_CALL_LIMIT:-60}
# run の tart run の引数
RUN_ARGS=(--no-graphics --no-audio --no-clipboard)
# 起動済みの状態を残す前に、起動の後の処理が落ち着くのを待つ秒数。VM_CHECKS_WARM_SETTLE はテスト専用
# これより長くしても (180秒で測った)、再開の直後の忙しさは減らない
WARM_SETTLE=${VM_CHECKS_WARM_SETTLE:-60}
locked=0 started=0 tart_pid= host_pid= clone= creating=
STATE= VM= TART_NAME=

# 時間を区切ってコマンドを動かす。過ぎたら止めて 124 で返す。TERM は直に起動したプロセスにしか届かないので、シェルの関数を渡さない
# 裏の処理の標準入力は、書かないと /dev/null になるので、呼ぶ側のものを渡す
with_timeout() {
  local seconds=$1 pid i rc=0; shift
  "$@" <&0 & pid=$!
  for ((i = 0; i < seconds * 10; i++)); do
    kill -0 "$pid" 2>/dev/null || { wait "$pid" || rc=$?; return "$rc"; }
    sleep 0.1
  done
  kill -TERM "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true
  return 124
}
# with_timeout の終了コード $1 が時間切れなら、戻らなかったもの ($2) を出力に残す。終了コードはそのまま返す
overdue() {
  if (( $1 == 124 )); then echo "$2 が時間内に戻りません。VM の画面 (WindowServer) が止まったとみます。同じ VM でやり直しても通りません" >&2; fi
  return "$1"
}
# overdue と同じ。時間切れのほかの失敗は、成功として返す
overdue_only() { (( $1 != 124 )) || overdue "$1" "$2"; }
running() { [[ -n "$tart_pid" ]] && kill -0 "$tart_pid" 2>/dev/null; }
# tart run を止める。TERM で VM を止めて終わり、終わらなければ KILL する
stop_vm() {
  running || return 0
  kill -TERM "$tart_pid" 2>/dev/null || true
  wait_stopped 30 || { kill -KILL "$tart_pid" 2>/dev/null || true; sleep 1; }
  running && return 1
  wait "$tart_pid" 2>/dev/null || true
  return 0
}
# 見込みの時間を過ぎて鍵を刈られていたら、同じ名前の VM を次の流し手が使っているかもしれないので、触れない
keep_lock() { still_holds || { echo 'VM の鍵がほかの流し手に移ったので、ここで止めます' >&2; exit 1; }; }
# 中からシステムを終える (ディスクに書いた設定を残すため)。終わらなければ tart stop で止める
shutdown_vm() {
  running || return 0
  keep_lock
  with_timeout 30 "$TART" exec "$TART_NAME" sudo shutdown -h now >/dev/null 2>&1 || true
  if ! wait_stopped 120; then echo 'VM が停止しないので止めます' >&2; with_timeout 60 "$TART" stop "$TART_NAME" --timeout 30 >/dev/null 2>&1 || true; stop_vm || true; return 1; fi
  wait "$tart_pid" 2>/dev/null || true
  started=0
}
cleanup() {
  local code=$?
  trap - EXIT
  if [[ -n "$host_pid" ]]; then stop_host; fi
  # 見込みの時間を過ぎて鍵を刈られていたら、同じ VM と状態のフォルダーを次の流し手が使っているので、触れない。
  if (( locked )) && ! still_holds; then echo 'VM の鍵がほかの流し手に移ったので、その VM と状態のフォルダーには触れません' >&2; locked=0
    # 回ごとの名前の複製と、create の作りかけ (あれば、ほかの流し手の create は断られる) は、この流し手だけのものなので、止めて消す
    if [[ "$clone" != *"-run-$$" && -z "$creating" ]]; then started=0; clone=; fi
  fi
  if (( started )); then
    if [[ -z "$clone" ]] && (( locked )); then shutdown_vm || true; fi
    stop_vm || echo 'tart run を止められませんでした' >&2
  fi
  if [[ -n "$clone" ]] && ! running; then "$TART" delete "$clone" >/dev/null 2>&1 || echo "$clone を消せませんでした" >&2; fi
  if [[ -n "$creating" ]] && ! running; then "$TART" delete "$creating" >/dev/null 2>&1 || true; echo "作成できなかった $creating を消しました。$STATE/create.log を見てください" >&2; fi
  if (( locked )); then rm -f "$STATE/env" "$STATE/askpass" "$STATE/tart-guest-agent.tar.gz"; fi
  if (( locked )); then node "$LOCK" release --pid "$$" >/dev/null || true; fi
  exit "$code"
}
trap cleanup EXIT
exit_on_signals

exists() { "$TART" get "$1" >/dev/null 2>&1; }
# VM があれば、上書きせずに断る
refuse_existing() { ! exists "$VM" || { echo "$VM があります" >&2; exit 1; }; }
acquire() {
  mkdir -p "$STATE"
  take_lock tart "$STATE/tart.pid" "${1:-起動}"
  rm -f "$STATE/tart.pid" "$STATE/env"
}
# 前の回が落ちて残した、この VM の複製を消す。鍵を持っているので、この VM の複製はどれも動いていない
remove_stale_clones() {
  local name
  while read -r name; do
    if [[ "$name" == "$VM-staging-old" || "$name" == "$VM-warm-old" ]] && ! exists "${name%-old}"; then "$TART" rename "$name" "${name%-old}" || true; continue; fi
    [[ "$name" == "$VM-"* && "${name#"$VM-"}" =~ ^((staging|warm)-(part|old)|run-[0-9]+)$ ]] || continue
    "$TART" stop "$name" --timeout 0 >/dev/null 2>&1 || true
    "$TART" delete "$name" >/dev/null 2>&1 && echo "前の回の $name を消しました" >&2 || true
  done < <("$TART" list --source local --quiet 2>/dev/null)
}
# できた TART_NAME の VM を $1 に置き換える。前の VM は、新しいものに替わってから消す
install_vm() {
  keep_lock
  if exists "$1"; then "$TART" rename "$1" "$1-old" || return 1; fi
  "$TART" rename "$TART_NAME" "$1" || { "$TART" rename "$1-old" "$1" || true; return 1; }
  clone=
  # 消せなければ、次の回が消す (remove_stale_clones)
  if exists "$1-old"; then "$TART" delete "$1-old" || echo "$1-old を消せませんでした" >&2; fi
}
# TART_NAME の VM を起動する。$1 は tart run の出力の置き場、残りは tart run の引数
boot() {
  local log=$1; shift
  "$TART" run "$@" "$TART_NAME" >"$log" 2>&1 & tart_pid=$!
  printf '%s\n' "$tart_pid" > "$STATE/tart.pid"
  started=1
}
# VM の本体の優先度を、この流し手と同じところまで下げる。本体は launchd が起動する別のプロセスで、流し手の優先度を継がないため。
# 本体は、VM のディスクを開いているプロセスで見分ける。下げられなくても続ける
yield_vm() {
  local nice pid
  nice=$(ps -o ni= -p "$$") || return 0
  if (( nice <= 0 )); then return 0; fi
  for pid in $(with_timeout 10 lsof -t "${TART_HOME:-$HOME/.tart}/vms/$TART_NAME/disk.img" 2>/dev/null); do renice "$nice" "$pid" >/dev/null 2>&1 || true; done
}
# 起動済みの状態を使える条件。元の VM と設定・Tart・ホストの macOS のどれかが変われば、値が変わる。
# 保存した状態は、保存したときと同じホストと装置の構成でしか再開できない
warm_stamp() {
  local dir="${TART_HOME:-$HOME/.tart}/vms/$VM"
  "$TART" --version && sw_vers -buildVersion && stat -f '%N %m %z' "$dir/disk.img" "$dir/config.json"
}
# 使える起動済みの状態があるか。無ければ、作り方を伝えて 1 で返す
warm_ready() {
  if exists "$VM-warm" && [[ -f "$STATE/warm" && "$(warm_stamp)" == "$(cat "$STATE/warm")" ]]; then return 0; fi
  echo "使える起動済みの状態が無いので、初めから起動します。vm.sh warm $VM で作成すると、次から早く始まります" >&2
  return 1
}
# 再開の失敗が、保存した状態を復号する鍵を使えなかったためか。$1 は tart run の出力。
# FIX: 鍵はキーチェーンにあり、ホストの画面のロック中は使えない (Virtualization.framework の仕様)。状態は壊れていないので、消さずに残す
restore_denied() { grep -q 'VZErrorDomain Code=12 .*permission denied' "$1"; }
# 再開した VM の時計は、保存した時刻から進む。自動で合うまで数秒空くので、ホストの時刻に合わせる
set_clock() { with_timeout 20 "$TART" exec "$TART_NAME" sudo date -u "$(date -u +%m%d%H%M%Y.%S)" >/dev/null; }
# ゲストエージェントが答えるまで待つ (ログインしたユーザーの GUI のセッションで動くので、デスクトップが上がった印にもなる)。$2 は見に行く間隔の秒数
wait_agent() {
  local deadline=$((SECONDS + $1)) every=${2:-3} up
  while (( SECONDS < deadline )); do
    up=0
    if with_timeout 20 "$TART" exec "$TART_NAME" true >/dev/null 2>&1; then up=1; fi
    yield_vm
    if (( up )); then return 0; fi
    running || return 1
    sleep "$every"
  done
  return 1
}
# 起動して、ゲストエージェントが答えるまで待つ。答えなければ終わる。引数は boot と同じ
boot_ready() {
  boot "$@"
  wait_agent 300 || { echo 'ゲストエージェントが答えません' >&2; exit 1; }
}
guest() {
  if [[ "${1:-}" == -i ]]; then shift; "$TART" exec -i "$TART_NAME" "$@"; else "$TART" exec "$TART_NAME" "$@"; fi
}
# VM の中で整えるスクリプト $1 を流す。画面を使う所があるので上限を付ける。ほかの処理もあるので、画面だけの呼び出しの3倍にする
guest_script() {
  local file=$1; shift
  with_timeout "$((CALL_LIMIT * 3))" "$TART" exec -i "$TART_NAME" bash -s "$@" < "$HERE/$file" || overdue $? "$file"
}
write_env() { printf 'run_pid=%q\nTART_NAME=%q\ntart_pid=%q\n' "$$" "$TART_NAME" "$tart_pid" > "$STATE/env"; }
not_running() { echo "$VM の run は動いていません" >&2; exit 1; }
load_env() {
  [[ -f "$STATE/env" ]] || not_running
  source "$STATE/env"
  same_run "${run_pid:-}" || not_running
  running || not_running
}
# 窓を探す。アプリの名前 (kCGWindowOwnerName) が同じ窓、なければ題にその文字を含む窓。通常の層 (0) の見えている窓だけ
# 当てはまる窓が1つでなければ、窓の一覧を出して 1 で終わる。出力は「番号 x y 幅 高さ」(論理の座標)
find_window() {
  with_timeout "$CALL_LIMIT" "$TART" exec "$TART_NAME" osascript -l JavaScript -e '
ObjC.import("CoreGraphics");
function run(argv) {
  const match = argv[0];
  const all = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements, $.kCGNullWindowID))) || [];
  // 層 0 がふつうの窓、3 が常に最前面の窓、8 が前に出るパネル。アプリの名前・窓の題の順に、どちらもふつうの窓を先に探す
  const windows = all.filter((w) => [0, 3, 8].includes(w.kCGWindowLayer) && w.kCGWindowAlpha > 0);
  const byOwner = (w) => w.kCGWindowOwnerName === match;
  const byTitle = (w) => (w.kCGWindowName || "").includes(match);
  let hits = [];
  for (const test of [byOwner, byTitle]) {
    for (const normal of [true, false]) {
      if (hits.length === 0) hits = windows.filter((w) => (w.kCGWindowLayer === 0) === normal && test(w));
    }
  }
  if (hits.length !== 1) {
    const list = windows.map((w) => `${w.kCGWindowNumber}\t${w.kCGWindowOwnerName}\t${w.kCGWindowName || ""}`).join("\n");
    throw new Error(`当てはまる窓が ${hits.length} 個です:\n${list}`);
  }
  const b = hits[0].kCGWindowBounds;
  return `${hits[0].kCGWindowNumber} ${b.X} ${b.Y} ${b.Width} ${b.Height}`;
}' "$1" || overdue $? '窓の一覧の問い合わせ'
}
# tart exec の1回で運ぶ大きさ (20MB は通り、43MB は切れた)
CHUNK_MB=16
# $1 バイトを運ぶ回数
chunk_count() { echo $(( ($1 + CHUNK_MB * 1048576 - 1) / (CHUNK_MB * 1048576) )); }
put() {
  local file=$1 dest=$2 size count i
  size=$(stat -f %z "$file") || return 1
  count=$(chunk_count "$size")
  guest sh -c ': > "$1"' sh "$dest.part" || return 1
  for ((i = 0; i < count; i++)); do
    dd if="$file" bs=1048576 skip=$((i * CHUNK_MB)) count="$CHUNK_MB" 2>/dev/null | guest -i sh -c 'cat >> "$1"' sh "$dest.part" || return 1
  done
  guest sh -c '[ "$(stat -f %z "$1.part")" = "$2" ] && mv -f "$1.part" "$1"' sh "$dest" "$size" || { echo "$dest を送れませんでした" >&2; return 1; }
}
# ホストの node を VM の ~/bin/node に置く。公式の配布物は1つの実行ファイルで動くが、Homebrew の node は別のライブラリに頼るので、動くかを見る
put_node() {
  local file
  file=$(node -p process.execPath) || return 1
  guest sh -c 'mkdir -p "$HOME/bin"' || return 1
  put "$file" "/Users/$GUEST_USER/bin/node" || return 1
  guest sh -c 'chmod +x "$HOME/bin/node" && "$HOME/bin/node" --version' || { echo "$file は VM で動きません。1つの実行ファイルで動く node (公式の配布物) を使ってください" >&2; return 1; }
}
get() {
  local src=$1 file=$2 size count i tmp
  size=$(guest stat -f %z "$src") || return 1
  [[ "$size" =~ ^[0-9]+$ ]] || return 1
  count=$(chunk_count "$size")
  tmp=$(mktemp "${file}.tmp.XXXXXX") || return 1
  for ((i = 0; i < count; i++)); do
    guest dd if="$src" bs=1048576 skip=$((i * CHUNK_MB)) count="$CHUNK_MB" 2>/dev/null >> "$tmp" || { rm -f "$tmp"; return 1; }
  done
  if [[ "$(stat -f %z "$tmp")" == "$size" ]]; then mv -f "$tmp" "$file"; return 0; fi
  rm -f "$tmp"; echo "$src を受け取れませんでした" >&2; return 1
}
# VM の中の screencapture で撮って持ち帰る。窓は影を除いて撮る。カーソルは写らない (-C を付けない)
screenshot() {
  local file=$1 match=${2:-} win args=(-x)
  if [[ -n "$match" ]]; then
    win=$(find_window "$match") || return
    args+=(-o -l "${win%% *}")
  fi
  capture "$file" png 0 "${args[@]}"
}
# VM の中で screencapture を流し、できたファイルを持ち帰って消す。$2 は拡張子、$3 は録る秒数 (静止画は 0)
capture() {
  local file=$1 ext=$2 seconds=$3 guest_file rc=0; shift 3
  guest_file=$(guest mktemp "/tmp/vm-checks-capture.XXXXXX") || return 1
  with_timeout "$((CALL_LIMIT + seconds))" "$TART" exec "$TART_NAME" screencapture "$@" "$guest_file.$ext" || overdue $? '画面の撮影 (screencapture)' || rc=$?
  if (( rc == 0 )); then get "$guest_file.$ext" "$file" || rc=1; fi
  guest rm -f "$guest_file" "$guest_file.$ext" || true
  return "$rc"
}
# VM の中の screencapture -v で、画面か窓の範囲を録って持ち帰る
record() {
  local file=$1 seconds=$2 match=${3:-} win args
  args=(-x -v -V "$seconds")  # 同じ local の中では、seconds をまだ読めない
  if [[ -n "$match" ]]; then
    win=$(find_window "$match") || return
    read -r _ x y w h <<<"$win"
    args+=(-R "$x,$y,$w,$h")
  fi
  capture "$file" mov "$seconds" "${args[@]}"
}
# 画面と入力を使う許可が、ゲストエージェントから動くコマンドにあるか。無い許可の名前を出して 1 で返す
check_permissions() {
  local rc=0
  guest osascript -l JavaScript -e '
ObjC.import("ApplicationServices"); ObjC.import("CoreGraphics");
// FIX: CGPreflightScreenCaptureAccess は JXA の橋渡しに無いので、関数を結び付ける
ObjC.bindFunction("CGPreflightScreenCaptureAccess", ["bool", []]);
function run() {
  const missing = [];
  if (!$.AXIsProcessTrusted()) missing.push("システムとアプリの保護の上書き (アクセシビリティ)");
  if (!$.CGPreflightScreenCaptureAccess()) missing.push("画面収録");
  try { Application("System Events").processes.length; } catch (e) { missing.push("オートメーション (System Events)"); }
  if (missing.length) throw new Error("許可がありません: " + missing.join("・"));
  return "ok";
}' >/dev/null || rc=1
  # フルディスクアクセス: 無いと、サンドボックスのアプリのコンテナの読み書きが EPERM になる (27 ではダイアログも出ない)。
  # システムの TCC.db で見る (利用者ごとの TCC.db は、作ったばかりの VM には無い)
  guest head -c 1 '/Library/Application Support/com.apple.TCC/TCC.db' >/dev/null 2>&1 || { echo '許可がありません: フルディスクアクセス' >&2; rc=1; }
  return "$rc"
}
# 画像を作ったときの Terminal と setup のシステム設定を閉じ、ログインのたびに窓を開き直さないようにする (開き直した窓が、
# 確認の画面と撮った絵に写るため)。中から止める (shutdown) とログアウトを通らないので、前のログアウトで覚えた一覧も消す
forget_windows() {
  guest sh -c 'killall Terminal "System Settings" 2>/dev/null; rm -rf "$HOME/Library/Saved Application State/"*; defaults write com.apple.loginwindow TALLogoutSavesState -bool false; defaults write com.apple.loginwindow LoginwindowLaunchesRelaunchApps -bool false; defaults -currentHost delete com.apple.loginwindow TALAppsToRelaunchAtLogin 2>/dev/null; true' || true
}
# きれいな状態に、作る途中で開いた窓・出た通知・画面収録の再確認を残さない
quiet_desktop() {
  forget_windows
  allow_capture
  desktop close-notifications
}
# VM の中のデスクトップに出るものを片付ける (desktop.js)。画面収録の再確認 (macOS 15.1 から、screencapture のような
# 古い撮り方に定期的に出る) は、はじめに撮ったときに出てフォーカスも取るので、ここで1度撮って出し、「許可」を押しておく。
# replayd の記録に遠い先の日付を書く止め方は、macOS 27 ではファイルに書けない
# 戻らなければ 124 で返す。ほかの失敗では止めない
desktop() {
  with_timeout "$CALL_LIMIT" "$TART" exec -i "$TART_NAME" osascript -l JavaScript - "$@" < "$HERE/desktop.js" >/dev/null 2>&1 || overdue_only $? "画面の操作 (desktop.js $1)"
}
# 撮影か「許可」を押す操作が戻らなければ 124 で返す。ほかの失敗では止めない
allow_capture() {
  with_timeout "$CALL_LIMIT" "$TART" exec "$TART_NAME" sh -c 'f=$(mktemp /tmp/vm-checks-allow.XXXXXX) && screencapture -x "$f.png"; rm -f "$f" "$f.png"' >/dev/null 2>&1 || overdue_only $? '起動の直後の撮影 (screencapture)' || return 124
  desktop allow-capture
}
# 撮影の回で、絵に写る余計なものを片付ける。26 の画像はログインのたびに Terminal とシステム設定を開くので閉じる。
# ゲストエージェントの LaunchAgent を知らせる「App Background Activity」の通知は、きれいな状態で閉じてあるが、
# 出ていれば閉じる
tidy_staging() {
  guest killall Terminal "System Settings" >/dev/null 2>&1 || true
  desktop close-notifications
}
# 初めての起動で、パスワードの ssh からゲストエージェントを入れ、Gatekeeper を入れ直す
bootstrap() {
  local ip askpass tarball
  ip=$("$TART" ip "$TART_NAME" --wait 300) || { echo 'VM の IP が分かりませんでした' >&2; return 1; }
  yield_vm
  askpass="$STATE/askpass"
  printf '#!/bin/sh\necho %s\n' "$GUEST_PASSWORD" > "$askpass"; chmod 700 "$askpass"
  local ssh=(env SSH_ASKPASS="$askpass" SSH_ASKPASS_REQUIRE=force DISPLAY=:0 ssh -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o ConnectTimeout=5 -o PubkeyAuthentication=no "$GUEST_USER@$ip")
  local deadline=$((SECONDS + 300))
  until "${ssh[@]}" true </dev/null; do
    (( SECONDS < deadline )) && running || { echo 'ssh がつながりませんでした' >&2; return 1; }
    sleep 5
  done
  tarball="$STATE/tart-guest-agent.tar.gz"
  # 呼ぶ側が || で受けるので、この関数の中では set -e が効かない。手順ごとに失敗を返す
  curl -fsSL -o "$tarball" "$AGENT_URL" || { echo 'ゲストエージェントを取得できませんでした' >&2; return 1; }
  [[ "$(shasum -a 256 "$tarball" | awk '{print $1}')" == "$AGENT_SHA256" ]] || { echo 'ゲストエージェントのハッシュが合いません' >&2; return 1; }
  "${ssh[@]}" "sudo mkdir -p /usr/local/bin && sudo tar -xzf - -C /usr/local/bin tart-guest-agent && sudo chown root:wheel $AGENT_BIN && sudo chmod 755 $AGENT_BIN" < "$tarball" || { echo 'ゲストエージェントを VM に入れられませんでした' >&2; return 1; }
  "${ssh[@]}" "sudo tee /Library/LaunchAgents/org.cirruslabs.tart-guest-agent.plist >/dev/null && sudo chown root:wheel /Library/LaunchAgents/org.cirruslabs.tart-guest-agent.plist && sudo chmod 644 /Library/LaunchAgents/org.cirruslabs.tart-guest-agent.plist && launchctl bootstrap gui/\$(id -u) /Library/LaunchAgents/org.cirruslabs.tart-guest-agent.plist" <<PLIST || { echo 'ゲストエージェントを起動できませんでした' >&2; return 1; }
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>org.cirruslabs.tart-guest-agent</string>
  <key>ProgramArguments</key><array><string>$AGENT_BIN</string><string>--run-agent</string></array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>/bin:/usr/bin:/usr/sbin:/sbin:/usr/local/bin</string></dict>
  <key>WorkingDirectory</key><string>/Users/$GUEST_USER</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>/tmp/tart-guest-agent.log</string>
  <key>StandardErrorPath</key><string>/tmp/tart-guest-agent.log</string>
</dict>
</plist>
PLIST
  # vanilla の画像は作る途中で Gatekeeper を切っている。配る形の確認で Gatekeeper と公証が効くよう、ふつうの Mac に戻す
  "${ssh[@]}" 'sudo spctl --global-enable; spctl --status' </dev/null | grep -q 'assessments enabled' || { echo 'Gatekeeper を入れ直せませんでした' >&2; return 1; }
  # 確認の途中で更新の案内が出ないよう、更新を自動で調べない (Windows の setup で自動更新を止めるのと同じ)
  "${ssh[@]}" 'sudo defaults write /Library/Preferences/com.apple.SoftwareUpdate AutomaticCheckEnabled -bool false; sudo defaults write /Library/Preferences/com.apple.SoftwareUpdate AutomaticDownload -bool false' </dev/null || true
  wait_agent 120 || { echo 'ゲストエージェントが答えません' >&2; return 1; }
  forget_windows
}

# 書き先の絶対パス。フォルダが無ければ断る
out_path() {
  local dir
  dir=$(cd "$(dirname "$1")" 2>/dev/null && pwd -P) || { echo "フォルダがありません: $(dirname "$1")" >&2; return 1; }
  printf '%s/%s\n' "$dir" "$(basename "$1")"
}

[[ $# -gt 0 ]] || bad
case "$1" in -h|--help) usage; exit 0;; esac
action=$1; shift
case "$action" in create|setup|stage|warm|run|prepare|exec|put|get|screenshot|record) ;; status) [[ $# == 0 ]] || bad; exec node "$LOCK" status;; *) bad;; esac
[[ $# -gt 0 ]] || bad
case "$1" in -h|--help) usage; exit 0;; esac
VM=$1; shift
check_vm_name
# 流し手が複製・撮影の VM・起動済みの状態の VM に付ける名前。ふつうの VM に使うと、落ちた回の複製とみなして消してしまう
if [[ "$VM" =~ -run-[0-9]+$|-(staging|warm)(-part|-old)?$ ]]; then echo "$VM は流し手が使う名前です。元の VM の名前を渡してください" >&2; exit 2; fi
STATE="$STATE_ROOT/$VM"
case "$action" in
prepare)
  trap - EXIT; (( $# )) || bad
  node=0; items=()
  for option in "$@"; do
    case "$option" in --japanese|--no-notifications) items+=("${option#--}");; --node) node=1;; *) bad;; esac
  done
  load_env
  if (( ${#items[@]} )); then guest_script prepare-macos.sh -- "${items[@]}" || exit; fi
  if (( node )); then put_node || exit 1; fi
  exit 0;;
exec)
  trap - EXIT; load_env
  if [[ "${1:-}" == -i ]]; then shift; (( $# )) || bad; exec "$TART" exec -i "$TART_NAME" "$@"; fi
  (( $# )) || bad; exec "$TART" exec "$TART_NAME" "$@";;
put)
  trap - EXIT; [[ $# == 2 && -f "$1" ]] || bad; load_env; put "$1" "$2"; exit $?;;
get)
  trap - EXIT; [[ $# == 2 ]] || bad; load_env; file=$(out_path "$2") || exit 1; get "$1" "$file"; exit $?;;
screenshot)
  trap - EXIT; window=
  case "$#:${2:-}" in 1:) ;; 3:--window) [[ -n "$3" ]] || bad; window=$3;; *) bad;; esac
  load_env; file=$(out_path "$1") || exit 1; screenshot "$file" "$window"; exit $?;;
record)
  trap - EXIT; window=
  [[ $# -ge 3 && "$2" == --seconds && "$3" =~ ^[1-9][0-9]*$ ]] || bad
  case "$#:${4:-}" in 3:) ;; 5:--window) [[ -n "$5" ]] || bad; window=$5;; *) bad;; esac
  load_env; file=$(out_path "$1") || exit 1; record "$file" "$3" "$window"; exit $?;;
esac
minutes=60; wait_minutes=60; boot_minutes=5; out= image= display=$STAGING_DISPLAY staging=0 cold=0 separator=0
[[ "$action" != create ]] || minutes=90
while (( $# )); do
  case "$1" in
    -h|--help) usage; exit 0;;
    --staging) [[ "$action" == run ]] || bad; staging=1; shift;;
    --cold) [[ "$action" == run ]] || bad; cold=1; shift;;
    --) [[ "$action" == run ]] || bad; separator=1; shift; break;;
    --minutes|--wait|--image|--out|--boot|--display)
      option=$1; [[ $# -ge 2 && -n "$2" ]] || bad
      case "$option" in
        --minutes) minutes=$2;; --wait) wait_minutes=$2;;
        --image) [[ "$action" == create ]] || bad; image=$2;;
        --out) [[ "$action" == run ]] || bad; out=$2;;
        --boot) [[ "$action" == run ]] || bad; boot_minutes=$2;;
        --display) [[ "$action" == stage && "$2" =~ ^[1-9][0-9]*x[1-9][0-9]*$ ]] || bad; display=$2;;
      esac; shift 2;;
    *) bad;;
  esac
done
check_times
if [[ "$action" == run ]]; then (( separator && $# )) || bad; fi
if [[ "$action" == setup ]] && (( minutes < 10 )); then echo 'setup の --minutes は 10 以上にしてください (終わりの 5 分を、止めて確かめるのに使います)' >&2; exit 2; fi
if [[ "$action" == create ]]; then
  [[ -n "$image" ]] || bad
  refuse_existing
else
  exists "$VM" || { echo "$VM がありません。先に vm.sh create $VM --image <画像> で作ってください" >&2; exit 1; }
fi
source_vm=$VM
if (( staging )); then
  source_vm="$VM-staging"
  exists "$source_vm" || { echo "撮影の VM がありません。先に vm.sh stage $VM で作ってください" >&2; exit 1; }
fi
if [[ "$action" == run ]]; then
  out=${out:-$(default_out)}
  mkdir -p "$out"; out=$(cd "$out" && pwd -P); echo "$out"
fi
acquire "${1:-準備}"
remove_stale_clones
case "$action" in
create)
  # 鍵を待つ間に別の流し手が作った場合も上書きしない
  refuse_existing
  # 画像を引くのは鍵の中。引いた画像 (~/.tart/cache/OCIs) は、VM を作った後に消してよい
  creating=$VM
  # 失敗したら、$VM はまだ無いか、鍵を失った間にほかの流し手が作ったものなので、消さない
  TART_NO_AUTO_PRUNE= "$TART" clone "$image" "$VM" || { creating=; exit 1; }
  still_holds || { creating=; echo "画像の取得の間に VM の鍵がほかの流し手に移ったので、$VM を残して止めます。ほかの流し手が作っていなければ、tart delete $VM で消してください" >&2; exit 1; }
  "$TART" set "$VM" --cpu "${VM_CHECKS_CPUS:-4}" --memory "${VM_CHECKS_MEM_MB:-4096}"
  TART_NAME=$VM
  boot "$STATE/create.log" --no-graphics
  rc=0; bootstrap || rc=$?
  shutdown_vm || rc=1
  if (( rc == 0 )); then creating=; fi
  exit "$rc";;
setup)
  TART_NAME=$VM
  # まず窓を出さずに起動し、許可がそろっていれば窓を出さずに終える
  boot_ready "$STATE/setup-check.log" --no-graphics
  if check_permissions 2>/dev/null; then echo '許可はもうあります'; quiet_desktop; shutdown_vm; exit $?; fi
  shutdown_vm || exit 1
  # 窓を出す。ユーザーが VM の中で許可を与えるのを待ち、そろったら中から止める
  boot_ready "$STATE/setup.log" --no-audio --no-clipboard
  # 許可の画面を開き、オートメーションの確認を出しておく。どの画面で何を押すかは、呼んだセッションがユーザーに一歩ずつ伝える
  guest open 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture' || true
  guest osascript -e 'tell application "System Events" to get name of first process' >/dev/null 2>&1 &
  echo "VM の窓で、許可を $AGENT_BIN に与えるのを待っています"
  check_permissions || true  # 足りない許可を出す
  deadline=$((SECONDS + minutes * 60 - 300))
  until check_permissions 2>/dev/null; do
    running || { echo 'VM が止まりました' >&2; exit 1; }
    (( SECONDS < deadline )) || { echo '時間切れです' >&2; exit 1; }
    sleep 5
  done
  echo '許可がそろいました。VM を止めます'
  quiet_desktop
  shutdown_vm || exit 1
  # 窓を出さずに起動し直して、許可が残ったかを見る
  boot_ready "$STATE/setup-check.log" --no-graphics
  rc=0; check_permissions || rc=1
  shutdown_vm || rc=1
  exit "$rc";;
stage)
  # 複製に見た目を当て、確かめてから <VM>-staging に置き換える。きれいな状態の VM は変えない
  TART_NAME="$VM-staging-part"; clone=$TART_NAME
  "$TART" clone "$VM" "$TART_NAME"
  "$TART" set "$TART_NAME" --display "${display}px@144" --no-display-refit
  boot_ready "$STATE/stage.log" --no-graphics
  guest_script stage-macos.sh "$display"
  # 言語と見た目は、ログインし直すと効く (自動でログインする)
  shutdown_vm || exit 1
  boot_ready "$STATE/stage-check.log" --no-graphics
  sleep "${VM_CHECKS_SETTLE:-10}"
  guest_script stage-macos.sh check "$display"
  shutdown_vm || exit 1
  install_vm "$VM-staging" || exit 1
  exit 0;;
warm)
  stamp=$(warm_stamp)  # 複製する前の値を残す (途中で元の VM や Tart が変わったら、使わない)
  TART_NAME="$VM-warm-part"; clone=$TART_NAME
  "$TART" clone "$VM" "$TART_NAME"
  # run と同じ引数に --suspendable を足す (再開のときは、状態があるので Tart が自分で足す)。装置の構成が違うと再開できない
  boot_ready "$STATE/warm.log" --suspendable "${RUN_ARGS[@]}"
  sleep "$WARM_SETTLE" >/dev/null 2>&1 & wait $!  # 裏で待ち、止められたらすぐに片付ける
  allow_capture || exit  # 待った後に撮り、画面が止まった状態を保存しない
  desktop close-notifications || exit
  guest_script restore-wallpaper.sh || exit  # 壁紙の無い状態を保存しない
  # 状態を保存すると tart run が終わる
  "$TART" suspend "$TART_NAME"
  if ! wait_stopped 120 || ! "$TART" get "$TART_NAME" --format json | grep -q '"suspended"'; then echo "起動済みの状態を保存できませんでした。$STATE/warm.log を見てください" >&2; exit 1; fi
  started=0
  install_vm "$VM-warm" || exit 1
  printf '%s\n' "$stamp" > "$STATE/warm"
  exit 0;;
run)
  TART_NAME="$VM-run-$$"; clone=$TART_NAME
  # 再開をやめて、複製を消す。その回の tart run の出力は tart-warm.log に残す
  drop_warm() {
    stop_vm; started=0; warm=0
    mv -f "$out/tart.log" "$out/tart-warm.log"
    "$TART" delete "$TART_NAME"
    stage_done 再開の失敗
  }
  boot_cold() {
    "$TART" clone "$source_vm" "$TART_NAME"
    stage_done 複製
    boot "$out/tart.log" "${RUN_ARGS[@]}"
    if ! wait_agent "$((boot_minutes * 60))"; then
      echo 'デスクトップの起動が時間切れになりました' >&2; exit 1
    fi
    stage_done 起動
    settle
  }
  stage_from=$SECONDS
  warm=0
  if (( ! staging && ! cold )) && warm_ready; then
    "$TART" clone "$VM-warm" "$TART_NAME"
    boot "$out/tart.log" "${RUN_ARGS[@]}"
    if wait_agent 60 1 && set_clock; then warm=1; stage_done 再開
    else
      still_holds || exit 1  # 見込みの時間を過ぎて鍵を刈られたのなら、起動し直さない
      if restore_denied "$out/tart.log"; then
        echo "起動済みの状態の鍵を使えないので、初めから起動します。ホストの画面のロック中は使えず、ロックが解けた後の回は再開します。ロックしていないのに出るなら、vm.sh warm $VM で作成し直してください" >&2
      else
        echo "起動済みの状態から再開できないので、初めから起動します。vm.sh warm $VM で作成し直してください" >&2
        rm -f "$STATE/warm"
      fi
      drop_warm
    fi
  fi
  if (( ! warm )); then boot_cold; fi
  rc=0; allow_capture || rc=$?
  # 画面収録の再確認のダイアログが壁紙に重なるので、片付けてから見る
  if (( rc == 0 && warm )); then guest_script restore-wallpaper.sh >&2 || rc=$?; fi
  if (( warm && rc && rc != 124 )); then
    still_holds || exit 1
    echo '再開した VM の壁紙が戻らないので、初めから起動します' >&2
    drop_warm; boot_cold
    rc=0; allow_capture || rc=$?
  fi
  write_env
  if (( rc == 0 && staging )); then tidy_staging || rc=$?; fi
  if (( rc )); then
    echo '画面が止まっているので、ホストのコマンドを流さずに終わります' >&2
    # 保存した状態の画面が止まっているのかもしれないので、次の回は初めから起動する
    if (( warm )); then still_holds && rm -f "$STATE/warm"; echo "起動済みの状態は、次から使いません。vm.sh warm $VM で作成し直してください" >&2; fi
    exit "$rc"
  fi
  stage_done 画面の片付け
  export VM_NAME="$VM" VM_RUN_PID="$$" VM_TART_NAME="$TART_NAME" VM_OUT_DIR="$out" VM_SH
  show_stages
  finish_run "$@";;
esac
