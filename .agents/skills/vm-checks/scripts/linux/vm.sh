#!/usr/bin/env bash
# Linux の確認の VM を作り、VM の鍵 (../vm-lock.cjs) を取って起動する。vm-checks の SKILL.md「流し手」・README.md
#   vm.sh create <VM> [--os <OS>] [--setup <file>] [--minutes N] [--wait N]
#   vm.sh update <VM> [--minutes N] [--wait N] [-- <host command...>]
#   vm.sh stage <VM> [--minutes N] [--wait N]
#   vm.sh run <VM> [--staging] [--minutes N] [--wait N] [--out <dir>] [--boot N] -- <host command...>
#   vm.sh start <VM> [--minutes N] [--wait N]
#   vm.sh ssh <VM> [command...]
#   vm.sh screenshot <VM> <file.png> [--window <text> | --focused]
#   vm.sh status
# ホストのコマンドは対話しないものにする (標準入力が端末のときは渡さない)
# OS: ubuntu-2404・ubuntu-2604・arch-hyprland
# run はディスクに書かず (-snapshot)、ホストのコマンドに VM_NAME・VM_OS・VM_SSH_HOST・VM_SSH_PORT・VM_SSH_USER・
# VM_SSH_OPTS・VM_QMP_SOCKET・VM_OUT_DIR・VM_SH を渡す。直したきれいな状態をディスクに書くのは update
# stage は撮影の見た目 (3840x2160・200%・日本語・明るい外観) を当てた状態を、別のディスク (staging.qcow2) に書く (Ubuntu だけ)。
# run の --staging はそのディスクから起動する。update はもとのディスクを変えるので、staging.qcow2 を消す
set -euo pipefail

# 頭のコメント (set の前まで) を使い方として出す
usage() { sed -n '2,/^set /{/^#/s/^# \{0,1\}//p}' "$0"; }
bad() { usage >&2; exit 2; }
HERE=$(cd "$(dirname "$0")" && pwd -P)
VM_SH="$HERE/$(basename "$0")"
LOCK="$HERE/../vm-lock.cjs"
VMS=${VM_CHECKS_DIR:-$HOME/VMs/vm-checks}
VMS=$(realpath -m "$VMS")
QEMU=${VM_CHECKS_QEMU:-qemu-system-x86_64}
# BatchMode: 鍵が通らないときにパスワードを聞いて止まらないように (VM は e2e のパスワードでも入れる)
SSH_OPTS='-o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o ConnectTimeout=5'
locked=0 started=0 http_pid= foreground_pid= create_pending=0 host_pid= qemu_log_shown=0
STATE= DISK= VM= VM_OS= VM_SSH_PORT= VM_EGL=0 staging=0 stage_part=
# 撮影の画面。倍率 200% で論理 1920x1080 になる (Microsoft Store が受ける 3840x2160)
STAGING_RES='xres=3840,yres=2160'

running() {
  local pid
  [[ -f "$STATE/qemu.pid" ]] || return 1
  read -r pid < "$STATE/qemu.pid" || return 1
  [[ "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null && [[ -r /proc/$pid/cmdline ]] && grep -aq qemu "/proc/$pid/cmdline"
}
stop_vm() {
  local pid i
  running || return 0
  read -r pid < "$STATE/qemu.pid"
  kill -KILL "$pid" 2>/dev/null || true
  for ((i=0;i<100;i++)); do running || break; sleep 0.1; done
  running && return 1
  return 0
}
cleanup() {
  local code=$?
  trap - EXIT
  if [[ -n "$host_pid" ]]; then stop_host; fi
  if (( started )) && [[ "${action:-}" == update ]]; then shutdown_vm || true; fi
  if (( started )); then stop_vm || echo 'qemu を止められませんでした' >&2; fi
  if [[ -n "$foreground_pid" ]]; then wait "$foreground_pid" 2>/dev/null || true; fi
  if [[ -n "$http_pid" ]]; then kill "$http_pid" 2>/dev/null || true; wait "$http_pid" 2>/dev/null || true; fi
  if [[ -n "$stage_part" ]]; then rm -f "$stage_part"; fi
  if (( create_pending )); then rm -f "$DISK"; (( qemu_log_shown )) || [[ ! -s "$STATE/qemu-error.log" ]] || cat "$STATE/qemu-error.log" >&2; echo "作成できませんでした。$VM_DIR/create-console.log を見てください" >&2; fi
  if (( locked )); then node "$LOCK" release --pid "$$" >/dev/null || true; fi
  exit "$code"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

# ホストのコマンドを、自分のプロセスグループで裏で動かして待つ。表で動かすと、bash は TERM・HUP の trap をコマンドが
# 終わるまで遅らせ、その間 VM と鍵が残る。グループを分けるのは、止めるときに孫まで止めるためと、裏の処理でも
# INT を無視させないため (set -m のない裏の処理は INT を無視する)。グループを分けた処理は端末を読めず、読むと止まって
# しまうので、標準入力が端末のときは渡さない (ホストのコマンドは対話しないものにする)
run_host() {
  local rc=0
  set -m
  if [[ -t 0 ]]; then "$@" </dev/null & else "$@" <&0 & fi
  host_pid=$!
  set +m
  wait "$host_pid" || rc=$?
  host_pid=
  return "$rc"
}
# グループに TERM を送り (裏の孫は INT を無視するので、Ctrl-C でも TERM)、10 秒で終わらなければ KILL する。鍵を外す前に、
# VM を使う処理が残らないように。終わったかはゾンビを除いて見る (trap の中では wait で刈り取られないので残る)
# ps の -g はセッションで選ぶので、グループは pgid の列で絞る
host_alive() { ps -A -o pgid=,stat= | awk -v g="$host_pid" '$1 == g && $2 !~ /^Z/ {found=1} END {exit !found}'; }
stop_host() {
  local i
  kill -TERM -- -"$host_pid" 2>/dev/null || return 0
  for ((i=0;i<100;i++)); do host_alive || return 0; sleep 0.1; done
  kill -KILL -- -"$host_pid" 2>/dev/null || true
}
# ホストのコマンドに渡す値 (頭のコメントの run)。$1 は VM_OUT_DIR
export_host_env() {
  export VM_NAME="$VM" VM_OS VM_SSH_HOST=127.0.0.1 VM_SSH_PORT VM_SSH_USER=e2e VM_SSH_OPTS="$SSH_OPTS" VM_QMP_SOCKET="$STATE/qmp.sock" VM_OUT_DIR="$1" VM_SH
}
free_port() { node -e "const s=require('net').createServer(); s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()});"; }
# shellcheck disable=SC2206 # SSH_OPTS は空白で区切った -o の並び
set_ssh() { SSH=(ssh -q $SSH_OPTS -p "$VM_SSH_PORT" e2e@127.0.0.1); }
write_env() { printf 'VM_SSH_PORT=%q\nVM_OS=%q\nVM_EGL=%q\n' "$VM_SSH_PORT" "$VM_OS" "$VM_EGL" > "$STATE/env"; }
load_env() {
  if ! running || [[ ! -f "$STATE/env" ]]; then echo "$VM は動いていません" >&2; exit 1; fi
  # この流し手が書いた値を読む。
  source "$STATE/env"
  set_ssh
}
acquire() {
  local rc=0 what="$action $VM: ${1:-起動}"
  node "$LOCK" acquire --vm "$VM" --pid "$$" --kind qemu --pidfile "$STATE/qemu.pid" --minutes "$minutes" --wait "$wait_minutes" --what "${what:0:200}" >/dev/null || rc=$?
  if (( rc != 0 )); then
    if (( rc == 3 )); then echo '待っても VM の枠が空きませんでした' >&2; exit 3; fi
    exit 1
  fi
  locked=1
  rm -rf "$STATE"
  mkdir -p "$STATE"
}
qemu_base() {
  "$QEMU" -machine q35,accel=kvm -cpu host -smp "${VM_CHECKS_CPUS:-4}" -m "${VM_CHECKS_MEM:-4G}" \
    -drive "file=$DISK,if=virtio,format=qcow2" -nic "user,model=virtio-net-pci,hostfwd=tcp:127.0.0.1:$VM_SSH_PORT-:22" \
    -device virtio-tablet-pci -device virtio-keyboard-pci -qmp "unix:$STATE/qmp.sock,server=on,wait=off" \
    -name "vm-checks-$VM" -pidfile "$STATE/qemu.pid" "$@"
}
# ポートが先に使われたときだけ、新しいポートで一度やり直す。
boot() {
  local mode=$1; shift
  local attempt rc
  for attempt in 1 2; do
    VM_SSH_PORT=$(free_port); set_ssh; write_env
    if [[ "$action" == start ]]; then echo "変更は破棄されます。ssh ポート: $VM_SSH_PORT。窓はホストの入力をつかみます（input-takeover の鍵が必要です）。"; fi
    rm -f "$STATE/qemu.pid" "$STATE/qmp.sock"
    if [[ "$mode" == daemon ]]; then
      rc=0; qemu_base "$@" -daemonize 2>"$STATE/qemu-error.log" || rc=$?
      if (( rc == 0 )); then started=1; return 0; fi
    else
      qemu_base "$@" 2>"$STATE/qemu-error.log" & foreground_pid=$!
      # pidfile ができたか、起動失敗したかを待つ。
      for _ in {1..100}; do
        if [[ -s "$STATE/qemu.pid" ]]; then started=1; return 0; fi
        kill -0 "$foreground_pid" 2>/dev/null || break
        sleep 0.1
      done
      if kill -0 "$foreground_pid" 2>/dev/null; then
        echo 'qemu の pidfile ができませんでした' >&2
        kill -KILL "$foreground_pid" 2>/dev/null || true
      fi
      wait "$foreground_pid" 2>/dev/null || true; foreground_pid=
    fi
    if (( attempt == 2 )) || ! grep -Eqi 'host forwarding|address already in use|failed to bind|could not set up host forwarding' "$STATE/qemu-error.log"; then
      cat "$STATE/qemu-error.log" >&2; qemu_log_shown=1; return 1
    fi
  done
}
# 窓だけの画像: 撮影の VM の拡張 (gnome-extension) に窓の枠を聞き、screendump をその枠で切り抜く
screenshot_window() {
  local file=$1 match=$2 tmp windows
  [[ "$VM_EGL" != 1 ]] || { echo '窓だけの撮影は、GNOME の撮影の VM (vm.sh run --staging) でだけ使えます' >&2; return 2; }
  windows=$("${SSH[@]}" 'XDG_RUNTIME_DIR=/run/user/1000 busctl --user --json=short call org.yorozuya.VmChecks /org/yorozuya/VmChecks org.yorozuya.VmChecks Windows' </dev/null) \
    || { echo '窓の一覧を取れませんでした。撮影の VM (vm.sh run --staging) で撮ってください' >&2; return 1; }
  tmp=$(mktemp "${file}.tmp.XXXXXX") || return 1
  if python3 "$HERE/screenshot-window.py" "$STATE/qmp.sock" "$tmp" "$match" "$windows"; then mv -f "$tmp" "$file"; return 0; fi
  rm -f "$tmp"; return 1
}
screenshot() {
  local file tmp
  file=$(realpath -m "$1")
  if [[ -n "${2:-}" ]]; then screenshot_window "$file" "$2"; return; fi
  tmp=$(mktemp "${file}.tmp.XXXXXX") || return 1
  # egl-headless の VM は QMP の screendump が no surface で断るので、その知らせは出さずに中の grim で撮る
  # FIX: /dev/stderr は標準エラーがソケットのとき開けないので、複製した記述子で渡す
  local qmp_err
  if [[ "$VM_EGL" == 1 ]]; then exec {qmp_err}>/dev/null; else exec {qmp_err}>&2; fi
  if python3 - "$STATE/qmp.sock" "$tmp" 2>&"$qmp_err" {qmp_err}>&- <<'PY'
import json, socket, sys
s = socket.socket(socket.AF_UNIX)
s.settimeout(10)
s.connect(sys.argv[1])
f = s.makefile('rw')
f.readline()
for cmd in ({'execute': 'qmp_capabilities'}, {'execute': 'screendump', 'arguments': {'filename': sys.argv[2], 'format': 'png'}}):
    f.write(json.dumps(cmd) + '\n')
    f.flush()
    reply = json.loads(f.readline())
    while 'event' in reply:
        reply = json.loads(f.readline())
    if 'error' in reply:
        sys.exit(reply['error']['desc'])
PY
  then
    exec {qmp_err}>&-
    if [[ -s "$tmp" ]]; then mv -f "$tmp" "$file"; return 0; fi
  else
    exec {qmp_err}>&-
  fi
  if [[ "$VM_EGL" == 1 ]] && "${SSH[@]}" 'XDG_RUNTIME_DIR=/run/user/1000 WAYLAND_DISPLAY=$(basename "$(ls /run/user/1000/wayland-* | grep -v lock | head -1)") grim -' > "$tmp" && [[ -s "$tmp" ]]; then
    mv -f "$tmp" "$file"; return 0
  fi
  rm -f "$tmp"; return 1
}
wait_ssh() {
  local seconds=$1 check=$2 deadline
  deadline=$((SECONDS + seconds))
  while (( SECONDS < deadline )); do
    if "${SSH[@]}" "$check" </dev/null; then return 0; fi
    running || break
    sleep 3
  done
  return 1
}
shutdown_vm() {
  local deadline=$((SECONDS + 120))
  "${SSH[@]}" 'sudo poweroff' </dev/null || true
  while running && (( SECONDS < deadline )); do sleep 1; done
  if running; then echo 'VM が停止しないので強制終了します' >&2; stop_vm || true; return 1; fi
  started=0
}

[[ $# -gt 0 ]] || bad
case "$1" in -h|--help) usage; exit 0;; esac
action=$1; shift
case "$action" in create|update|stage|run|start|ssh|screenshot) ;; status) [[ $# == 0 ]] || bad; exec node "$LOCK" status;; *) bad;; esac
[[ $# -gt 0 ]] || bad
case "$1" in -h|--help) usage; exit 0;; esac
VM=$1; shift
[[ "$VM" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || bad
VM_DIR="$VMS/$VM"; DISK="$VM_DIR/disk.qcow2"
# XDG_RUNTIME_DIR が無いときの /tmp の下は、ほかのユーザーから QMP のソケットに届かないよう、自分だけのフォルダにする
STATE_ROOT=${XDG_RUNTIME_DIR:-/tmp/vm-checks-$(id -u)}
if [[ -z "${XDG_RUNTIME_DIR:-}" ]]; then
  mkdir -p -m 700 "$STATE_ROOT"
  [[ -O "$STATE_ROOT" && ! -L "$STATE_ROOT" ]] || { echo "$STATE_ROOT が自分のフォルダではありません" >&2; exit 1; }
  chmod 700 "$STATE_ROOT" || { echo "$STATE_ROOT を自分だけのフォルダにできません" >&2; exit 1; }
fi
STATE="$STATE_ROOT/vm-checks/$VM"
case "$action" in
ssh) load_env; exec "${SSH[@]}" "$@";;
screenshot)
  case "$#:${2:-}" in
    1:) load_env; screenshot "$1"; exit $?;;
    2:--focused) load_env; screenshot "$1" @focused; exit $?;;
    # @focused は --focused を screenshot-window.py に渡す印なので、--window の文字には使えない
    3:--window) [[ -n "$3" && "$3" != @focused ]] || bad; load_env; screenshot "$1" "$3"; exit $?;;
    *) bad;;
  esac;;
esac
minutes=60; wait_minutes=60; boot_minutes=5; out= setup= os= separator=0
[[ "$action" != create ]] || minutes=90
[[ "$action" != start ]] || minutes=120
while (( $# )); do
  case "$1" in
    -h|--help) usage; exit 0;;
    --staging) [[ "$action" == run ]] || bad; staging=1; shift;;
    --) [[ "$action" == run || "$action" == update ]] || bad; separator=1; shift; break;;
    --minutes|--wait|--os|--setup|--out|--boot)
      option=$1; [[ $# -ge 2 && -n "$2" ]] || bad
      case "$option" in
        --minutes) minutes=$2;; --wait) wait_minutes=$2;;
        --os) [[ "$action" == create ]] || bad; os=$2;;
        --setup) [[ "$action" == create ]] || bad; setup=$2;;
        --out) [[ "$action" == run ]] || bad; out=$2;;
        --boot) [[ "$action" == run ]] || bad; boot_minutes=$2;;
      esac; shift 2;;
    *) bad;;
  esac
done
[[ "$minutes" =~ ^[1-9][0-9]*$ && "$boot_minutes" =~ ^[1-9][0-9]*$ && "$wait_minutes" =~ ^[0-9]+([.][0-9]+)?$ ]] || bad
if [[ "$action" == run ]]; then (( separator && $# )) || bad; fi
if [[ "$action" == update ]] && (( separator && $# == 0 )); then bad; fi
if [[ "$action" == create ]]; then
  VM_OS=${os:-$VM}
  [[ ! -e "$DISK" ]] || { echo "$DISK があります" >&2; exit 1; }
  [[ -f "$HOME/.ssh/id_ed25519.pub" ]] || { echo '~/.ssh/id_ed25519.pub がありません。VM に ssh でつなぐ鍵なので、ssh-keygen -t ed25519 で作ってください' >&2; exit 1; }
  [[ -z "$setup" || -f "$setup" ]] || { echo "設定ファイルがありません: $setup" >&2; exit 1; }
else
  [[ -f "$DISK" && -f "$VM_DIR/os" ]] || { echo "$VM がありません。先に vm.sh create $VM で作ってください" >&2; exit 1; }
  VM_OS=$(cat "$VM_DIR/os")
fi
if [[ "$action" == stage && "$VM_OS" != ubuntu-* ]]; then echo "撮影の見た目は Ubuntu の VM にだけ当てられます: $VM_OS" >&2; exit 2; fi
if (( staging )); then
  [[ -f "$VM_DIR/staging.qcow2" ]] || { echo "撮影の VM がありません。先に vm.sh stage $VM で作ってください" >&2; exit 1; }
  DISK="$VM_DIR/staging.qcow2"
fi
case "$VM_OS" in
  ubuntu-2404) image=https://cloud-images.ubuntu.com/noble/current/noble-server-cloudimg-amd64.img; template=user-data-ubuntu.yaml;;
  ubuntu-2604) image=https://cloud-images.ubuntu.com/resolute/current/resolute-server-cloudimg-amd64.img; template=user-data-ubuntu.yaml;;
  arch-hyprland) image=https://geo.mirror.pkgbuild.com/images/latest/Arch-Linux-x86_64-cloudimg.qcow2; template=user-data-arch-hyprland.yaml;;
  *) echo "知らない OS です: $VM_OS" >&2; exit 2;;
esac
if [[ "$action" == run ]]; then
  out=${out:-${XDG_STATE_HOME:-$HOME/.local/state}/vm-checks/runs/$VM/$(date +%Y%m%d-%H%M%S)}
  out=$(realpath -m "$out"); mkdir -p "$out"; echo "$out"
fi
acquire "${1:-準備}"
case "$action" in
create)
  # 鍵を待つ間に別の流し手が作った場合も上書きしない。
  [[ ! -e "$DISK" ]] || { echo "$DISK があります" >&2; exit 1; }
  mkdir -p "$VM_DIR/seed" "$VMS/images"
  image_file="$VMS/images/$VM_OS.img"
  if [[ ! -f "$image_file" ]]; then
    sums="${image%/*}/SHA256SUMS"; [[ "$VM_OS" != arch-hyprland ]] || sums="$image.SHA256"
    curl -fSL -o "$image_file.part" "$image"
    # 一覧を読み切ってから探す (awk が先に終わると、pipefail で curl の書き込みの失敗になる)
    sums_text=$(curl -fsSL "$sums")
    expected=$(awk -v name="${image##*/}" '($2 == name || $2 == "*" name || (NF == 1 && length($1) == 64)) {print $1; exit}' <<<"$sums_text")
    [[ "$expected" =~ ^[[:xdigit:]]{64}$ ]] || { echo 'SHA256 を取得できませんでした' >&2; exit 1; }
    printf '%s  %s\n' "$expected" "$image_file.part" | sha256sum -c
    mv "$image_file.part" "$image_file"
  fi
  create_pending=1
  qemu-img create -f qcow2 -F qcow2 -b "$image_file" "$DISK" 40G
  seed="$VM_DIR/seed"; printf 'instance-id: %s-%s\nlocal-hostname: %s\n' "$VM" "$(date +%s)" "$VM" > "$seed/meta-data"
  : > "$seed/vendor-data"
  setup_flag=0; if [[ -n "$setup" ]]; then cp "$setup" "$seed/setup.sh"; setup_flag=1; else rm -f "$seed/setup.sh"; fi
  http_port=$(free_port)
  python3 - "$HERE/$template" "$seed/user-data" "$HOME/.ssh/id_ed25519.pub" "$http_port" "$setup_flag" <<'PY'
import pathlib, sys
source, target, key, port, setup = sys.argv[1:]
text = pathlib.Path(source).read_text().replace('@SSH_KEY@', pathlib.Path(key).read_text().strip().replace("'", "''")).replace('@HTTP_PORT@', port).replace('@SETUP@', setup)
pathlib.Path(target).write_text(text)
PY
  python3 -m http.server --bind 127.0.0.1 --directory "$seed" "$http_port" >"$VM_DIR/seed-http.log" 2>&1 & http_pid=$!
  : > "$VM_DIR/create-console.log"
  boot foreground -display none -device virtio-vga -smbios "type=1,serial=ds=nocloud;s=http://10.0.2.2:$http_port/" -serial "file:$VM_DIR/create-console.log"
  deadline=$((SECONDS + minutes * 60))
  while kill -0 "$foreground_pid" 2>/dev/null && running && (( SECONDS < deadline )); do sleep 1; done
  if running; then echo 'VM の作成が時間切れになりました' >&2; exit 1; fi
  rc=0; wait "$foreground_pid" || rc=$?; foreground_pid=; started=0
  (( rc == 0 )) && grep -aq VM_CHECKS_READY "$VM_DIR/create-console.log" || exit 1
  printf '%s\n' "$VM_OS" > "$VM_DIR/os"; create_pending=0;;
update)
  # 撮影のディスクはもとのディスクの差分なので、もとを変えると壊れる。作り直すまで消しておく
  if [[ -e "$VM_DIR/staging.qcow2" ]]; then rm -f "$VM_DIR/staging.qcow2"; echo "撮影の VM を消しました。vm.sh stage $VM で作り直してください" >&2; fi
  boot daemon -display none -device virtio-vga -serial "file:$VM_DIR/update-console.log"
  rc=0
  if wait_ssh 300 true; then
    if (( $# )); then
      export_host_env "$VM_DIR"
      run_host "$@" || rc=$?
    elif [[ "$VM_OS" == arch-hyprland ]]; then "${SSH[@]}" 'sudo pacman -Syu --noconfirm' || rc=$?
    else "${SSH[@]}" 'sudo DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::Retries=5 update && sudo DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::Retries=5 -y full-upgrade' || rc=$?; fi
  else echo 'ssh の起動が時間切れになりました' >&2; rc=1; fi
  shutdown_vm || rc=1
  exit "$rc";;
stage)
  # もとのディスクの差分を作ってディスクに書く形で起動し、見た目を当てて止めてから、staging.qcow2 に置く
  stage_part="$VM_DIR/staging.qcow2.part"; rm -f "$stage_part"
  qemu-img create -q -f qcow2 -F qcow2 -b "$DISK" "$stage_part"
  DISK=$stage_part
  boot daemon -display none -device "virtio-vga,$STAGING_RES" -serial "file:$VM_DIR/stage-console.log"
  rc=0
  if wait_ssh 300 'test -S /run/user/1000/bus && pgrep -x gnome-shell >/dev/null'; then
    sleep "${VM_CHECKS_SETTLE:-5}"
    { tar -C "$HERE" -cf - stage-ubuntu.sh gnome-extension | "${SSH[@]}" 'rm -rf ~/vm-checks-stage && mkdir ~/vm-checks-stage && tar -C ~/vm-checks-stage -xf -' \
      && "${SSH[@]}" 'bash ~/vm-checks-stage/stage-ubuntu.sh && rm -rf ~/vm-checks-stage' </dev/null; } || rc=$?
  else echo 'デスクトップの起動が時間切れになりました' >&2; rc=1; fi
  shutdown_vm || rc=1
  if (( rc == 0 )); then mv -f "$stage_part" "$VM_DIR/staging.qcow2"; stage_part=; fi
  exit "$rc";;
run)
  # 鍵を待つ間に、ほかの流し手の update が撮影のディスクを消すことがある
  if (( staging )) && [[ ! -f "$DISK" ]]; then echo "撮影の VM がありません。先に vm.sh stage $VM で作ってください" >&2; exit 1; fi
  display=(-display none -device virtio-vga)
  if (( staging )); then display=(-display none -device "virtio-vga,$STAGING_RES"); fi
  if [[ "$VM_OS" == arch-hyprland ]]; then display=(-display egl-headless -device virtio-vga-gl); VM_EGL=1; fi
  boot daemon -snapshot "${display[@]}" -serial "file:$out/console.log"
  if ! wait_ssh "$((boot_minutes * 60))" 'test -S /run/user/1000/bus && test -S /run/user/1000/.ydotool_socket && { pgrep -x gnome-shell || ls /run/user/1000/hypr/*/.socket.sock; } >/dev/null 2>&1'; then
    echo 'デスクトップの起動が時間切れになりました' >&2; screenshot "$out/boot-timeout.png" || true; exit 1
  fi
  sleep "${VM_CHECKS_SETTLE:-5}"
  export_host_env "$out"
  rc=0; run_host "$@" || rc=$?
  screenshot "$out/end.png" || echo '終了時の画面を撮れませんでした' >&2
  exit "$rc";;
start)
  # 窓を出す前にポートを選ぶのは boot の中。
  boot foreground -snapshot -display gtk,gl=on -device virtio-vga-gl -serial "file:$STATE/console.log"
  rc=0; wait "$foreground_pid" || rc=$?; foreground_pid=; started=0; exit "$rc";;
esac
