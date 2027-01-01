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

HERE=$(cd "$(dirname "$0")" && pwd -P)
# shellcheck source=../host-command.sh
source "$HERE/../host-command.sh"
VM_SH="$HERE/$(basename "$0")"
LOCK="$HERE/../vm-lock.cjs"
VMS=${VM_CHECKS_DIR:-$HOME/VMs/vm-checks}
VMS=$(realpath -m "$VMS")
QEMU=${VM_CHECKS_QEMU:-qemu-system-x86_64}
# BatchMode: 鍵が通らないときにパスワードを聞いて止まらないように (VM は e2e のパスワードでも入れる)
SSH_OPTS='-o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o ConnectTimeout=5'
locked=0 started=0 http_pid= foreground_pid= foreground_qemu= create_pending=0 host_pid= qemu_log_shown=0
STATE= DISK= VM= VM_OS= VM_SSH_PORT= VM_EGL=0 staging=0 disk_part=
# 撮影の画面。倍率 200% で論理 1920x1080 になる (Microsoft Store が受ける 3840x2160)
STAGING_RES='xres=3840,yres=2160'

running() {
  local pid
  [[ -f "$STATE/qemu.pid" ]] || return 1
  read -r pid < "$STATE/qemu.pid" || return 1
  [[ "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null && [[ -r /proc/$pid/cmdline ]] && grep -aq qemu "/proc/$pid/cmdline"
}
stop_vm() {
  local pid
  running || return 0
  read -r pid < "$STATE/qemu.pid"
  kill -KILL "$pid" 2>/dev/null || true
  wait_stopped 10
}
# ディスクがあれば、上書きせずに断る
refuse_existing() { [[ ! -e "$DISK" ]] || { echo "$DISK があります" >&2; exit 1; }; }
# ディスク $DISK の差分を $1 に作り、以後はそこに書く。終わるときに残っていれば cleanup が消す
overlay() {
  disk_part=$1; rm -f "$disk_part"
  qemu-img create -q -f qcow2 -F qcow2 -b "$DISK" "$disk_part"
  DISK=$disk_part
}
# 撮影のディスクがあるか。無ければ断る
require_staging() {
  [[ -f "$VM_DIR/staging.qcow2" ]] || { echo "撮影の VM がありません。先に vm.sh stage $VM で作ってください" >&2; exit 1; }
}
cleanup() {
  local code=$?
  trap - EXIT
  if [[ -n "$host_pid" ]]; then stop_host; fi
  # 見込みの時間を過ぎて鍵を刈られていたら、同じ状態のフォルダーで次の流し手が起動しているので、VM に触れない。
  if { (( started )) || [[ -n "$disk_part" ]]; } && ! still_holds; then
    echo 'VM の鍵がほかの流し手に移ったので、VM は止めません' >&2; started=0; disk_part=
    # 前景の qemu は、この流し手の子だと分かるので止める。残すと、下の wait が終わらない
    if [[ -n "$foreground_pid" ]]; then kill "$foreground_qemu" 2>/dev/null || true; fi
  fi
  if (( started )); then stop_vm || echo 'qemu を止められませんでした' >&2; fi
  if [[ -n "$foreground_pid" ]]; then wait "$foreground_pid" 2>/dev/null || true; fi
  if [[ -n "$http_pid" ]]; then kill "$http_pid" 2>/dev/null || true; wait "$http_pid" 2>/dev/null || true; fi
  if [[ -n "$disk_part" ]]; then rm -f "$disk_part"; fi
  if (( create_pending )); then rm -f "$DISK"; (( qemu_log_shown )) || [[ ! -s "$STATE/qemu-error.log" ]] || cat "$STATE/qemu-error.log" >&2; echo "作成できませんでした。$VM_DIR/create-console.log を見てください" >&2; fi
  if (( locked )); then node "$LOCK" release --pid "$$" >/dev/null || true; fi
  exit "$code"
}
trap cleanup EXIT
exit_on_signals

# ホストのコマンドに渡す値 (頭のコメントの run)。$1 は VM_OUT_DIR
export_host_env() {
  export VM_NAME="$VM" VM_RUN_PID="$$" VM_OS VM_SSH_HOST=127.0.0.1 VM_SSH_PORT VM_SSH_USER=e2e VM_SSH_OPTS="$SSH_OPTS" VM_QMP_SOCKET="$STATE/qmp.sock" VM_OUT_DIR="$1" VM_SH
}
free_port() { node -e "const s=require('net').createServer(); s.listen(0,'127.0.0.1',()=>{console.log(String(s.address().port));s.close()});"; }
# shellcheck disable=SC2206 # SSH_OPTS は空白で区切った -o の並び
set_ssh() { SSH=(ssh -q $SSH_OPTS -p "$VM_SSH_PORT" e2e@127.0.0.1); }
write_env() { printf 'run_pid=%q\nVM_SSH_PORT=%q\nVM_OS=%q\nVM_EGL=%q\n' "$$" "$VM_SSH_PORT" "$VM_OS" "$VM_EGL" > "$STATE/env"; }
load_env() {
  if ! running || [[ ! -f "$STATE/env" ]]; then echo "$VM は動いていません" >&2; exit 1; fi
  # この流し手が書いた値を読む。
  source "$STATE/env"
  same_run "${run_pid:-}" || { echo "この run の $VM は動いていません（ほかの流し手が起動した $VM が動いています）" >&2; exit 1; }
  set_ssh
}
acquire() {
  take_lock qemu "$STATE/qemu.pid" "${1:-起動}"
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
        if [[ -s "$STATE/qemu.pid" ]]; then foreground_qemu=$(cat "$STATE/qemu.pid"); started=1; return 0; fi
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
# GNOME の画面が出たか。gnome-shell が起動を終えたときに journal に残す記録 (js/ui/main.js の GNOMESHELL_STARTED_MESSAGE_ID) で見る。
# プロセスは画面より先に現れ、マシンが混むと十数秒空くので、プロセスの有無では見ない
GNOME_STARTED='journalctl -b -q -n 1 -o cat MESSAGE_ID=f3ea493c22934e26811cd62abe8e203a 2>/dev/null | grep -q .'
# GNOME の消灯とロックを切る。入力の無いまま5分たつと (.deb の依存の取得が遅いときなど)、GNOME は画面を消してロックし、
# トレイなどの拡張を切るので、その後の確認がどれも落ちる
disable_idle_lock() {
  [[ "$VM_OS" == ubuntu-* ]] || return 0
  "${SSH[@]}" 'export XDG_RUNTIME_DIR=/run/user/1000; gsettings set org.gnome.desktop.session idle-delay 0 && gsettings set org.gnome.desktop.screensaver lock-enabled false' </dev/null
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
# keep_lock を呼ぶのは、どれも元のディスクと撮影のディスクを変える前
KEEP_LOCK_NOTE='。ディスクは変えていません'
shutdown_vm() {
  keep_lock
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
check_vm_name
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
check_times
if [[ "$action" == run ]]; then (( separator && $# )) || bad; fi
if [[ "$action" == update ]] && (( separator && $# == 0 )); then bad; fi
if [[ "$action" == create ]]; then
  VM_OS=${os:-$VM}
  refuse_existing
  [[ -f "$HOME/.ssh/id_ed25519.pub" ]] || { echo '~/.ssh/id_ed25519.pub がありません。VM に ssh でつなぐ鍵なので、ssh-keygen -t ed25519 で作ってください' >&2; exit 1; }
  [[ -z "$setup" || -f "$setup" ]] || { echo "設定ファイルがありません: $setup" >&2; exit 1; }
else
  [[ -f "$DISK" && -f "$VM_DIR/os" ]] || { echo "$VM がありません。先に vm.sh create $VM で作ってください" >&2; exit 1; }
  VM_OS=$(cat "$VM_DIR/os")
fi
if [[ "$action" == stage && "$VM_OS" != ubuntu-* ]]; then echo "撮影の見た目は Ubuntu の VM にだけ当てられます: $VM_OS" >&2; exit 2; fi
if (( staging )); then
  require_staging
  DISK="$VM_DIR/staging.qcow2"
fi
case "$VM_OS" in
  ubuntu-2404) image=https://cloud-images.ubuntu.com/noble/current/noble-server-cloudimg-amd64.img; template=user-data-ubuntu.yaml;;
  ubuntu-2604) image=https://cloud-images.ubuntu.com/resolute/current/resolute-server-cloudimg-amd64.img; template=user-data-ubuntu.yaml;;
  arch-hyprland) image=https://geo.mirror.pkgbuild.com/images/latest/Arch-Linux-x86_64-cloudimg.qcow2; template=user-data-arch-hyprland.yaml;;
  *) echo "知らない OS です: $VM_OS" >&2; exit 2;;
esac
if [[ "$action" == run ]]; then
  out=${out:-$(default_out)}
  out=$(realpath -m "$out"); mkdir -p "$out"; echo "$out"
fi
acquire "${1:-準備}"
# 取り込みに失敗した update が残す差分。ある間は、元のディスクが書きかけになっている
commit_failed="$VM_DIR/update.failed.qcow2"
refuse_half_written() {
  echo "update の取り込みが途中で失敗したので、$VM は使えません。空きを確かめてから qemu-img commit -d '$commit_failed' を実行し、成功したら $commit_failed を消してください" >&2; exit 1
}
if [[ "$action" != create && -e "$commit_failed" ]]; then refuse_half_written; fi
case "$action" in
create)
  # 鍵を待つ間に別の流し手が作った場合も上書きしない。
  refuse_existing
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
  # 前の VM の撮影のディスクは、もとのディスクの差分なので、作り直したディスクとは合わない
  rm -f "$VM_DIR/staging.qcow2" "$commit_failed"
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
  # 途中で止まっても元のディスクが半端にならないよう、差分に書き、成功したときだけ元のディスクに取り込む
  overlay "$VM_DIR/update.qcow2.part"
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
  if (( rc )); then echo '失敗したので、元のディスクは変えていません' >&2; exit "$rc"; fi
  keep_lock
  # 撮影のディスクはもとのディスクの差分なので、もとを変えると壊れる。作り直すまで消しておく
  if [[ -e "$VM_DIR/staging.qcow2" ]]; then rm -f "$VM_DIR/staging.qcow2"; echo "撮影の VM を消しました。vm.sh stage $VM で作り直してください" >&2; fi
  # 取り込みの途中の合図では止めない。書きかけの元のディスクが残るため
  trap '' INT TERM HUP
  # 途中で失敗したら、元のディスクは書きかけになる。やり直せるよう、差分を残す
  part=$disk_part; disk_part=
  qemu-img commit -q -d "$part" || { mv "$part" "$commit_failed"; refuse_half_written; }
  rm -f "$part";;
stage)
  # もとのディスクの差分を作ってディスクに書く形で起動し、見た目を当てて止めてから、staging.qcow2 に置く
  overlay "$VM_DIR/staging.qcow2.part"
  boot daemon -display none -device "virtio-vga,$STAGING_RES" -serial "file:$VM_DIR/stage-console.log"
  rc=0
  if wait_ssh 300 "test -S /run/user/1000/bus && $GNOME_STARTED"; then
    settle
    { tar -C "$HERE" -cf - stage-ubuntu.sh gnome-extension | "${SSH[@]}" 'rm -rf ~/vm-checks-stage && mkdir ~/vm-checks-stage && tar -C ~/vm-checks-stage -xf -' \
      && "${SSH[@]}" 'bash ~/vm-checks-stage/stage-ubuntu.sh && rm -rf ~/vm-checks-stage' </dev/null; } || rc=$?
  else echo 'デスクトップの起動が時間切れになりました' >&2; rc=1; fi
  shutdown_vm || rc=1
  if (( rc == 0 )); then keep_lock; mv -f "$disk_part" "$VM_DIR/staging.qcow2"; disk_part=; fi
  exit "$rc";;
run)
  # 鍵を待つ間に、ほかの流し手の update が撮影のディスクを消すことがある
  if (( staging )); then require_staging; fi
  display=(-display none -device virtio-vga)
  if (( staging )); then display=(-display none -device "virtio-vga,$STAGING_RES"); fi
  if [[ "$VM_OS" == arch-hyprland ]]; then display=(-display egl-headless -device virtio-vga-gl); VM_EGL=1; fi
  stage_from=$SECONDS
  boot daemon -snapshot "${display[@]}" -serial "file:$out/console.log"
  desktop=$GNOME_STARTED
  if [[ "$VM_OS" == arch-hyprland ]]; then desktop='ls /run/user/1000/hypr/*/.socket.sock >/dev/null 2>&1'; fi
  if ! wait_ssh "$((boot_minutes * 60))" "test -S /run/user/1000/bus && test -S /run/user/1000/.ydotool_socket && $desktop"; then
    echo 'デスクトップの起動が時間切れになりました' >&2; screenshot "$out/boot-timeout.png" || true; exit 1
  fi
  disable_idle_lock || { echo 'GNOME の画面の消灯とロックを切れませんでした' >&2; exit 1; }
  stage_done 起動
  settle
  export_host_env "$out"
  show_stages
  finish_run "$@";;
start)
  # 窓を出す前にポートを選ぶのは boot の中。
  boot foreground -snapshot -display gtk,gl=on -device virtio-vga-gl -serial "file:$STATE/console.log"
  rc=0; wait "$foreground_pid" || rc=$?; foreground_pid=; started=0; exit "$rc";;
esac
