# linux/vm.sh・macos/vm.sh が source する、使い方の表示と引数の確かめ、準備の段ごとの時間の出力、VM の停止の待ち方、ホストのコマンドの動かし方・止め方、重い処理の列の番号の渡し方、VM の鍵の取り方と確かめ方。
# 呼ぶ側は LOCK (vm-lock.cjs のパス)・action・VM と分のオプションを決め、locked を 0、host_pid を空で用意し、EXIT の trap で、host_pid が残っていれば stop_host を呼び、locked が 1 なら鍵を外す。VM が動いているかを見る running も、呼ぶ側が決める

# 頭のコメント (set の前まで) を使い方として出す
usage() { sed -n '2,/^set /{/^#/s/^# \{0,1\}//p;}' "$0"; }
bad() { usage >&2; exit 2; }
# VM の名前の形 (vm-lock.cjs の VM_NAME と同じ)
check_vm_name() { [[ "$VM" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || bad; }
# 分のオプション (minutes・boot_minutes・wait_minutes) の形を確かめる
check_times() {
  [[ "$minutes" =~ ^[1-9][0-9]*$ && "$boot_minutes" =~ ^[1-9][0-9]*$ && "$wait_minutes" =~ ^[0-9]+([.][0-9]+)?$ ]] || bad
}
# --out を省いた run の、記録の保存先
default_out() { echo "${XDG_STATE_HOME:-$HOME/.local/state}/vm-checks/runs/$VM/$(date +%Y%m%d-%H%M%S)"; }

# 重い処理の列の番号を環境に置く (vm-lock.cjs の答えの ticket)。ホストのコマンドの中の重い処理が、この VM の後ろに並ばないように
export_ticket() {
  local id
  id=$(sed -n 's/.*"ticket":"\([0-9a-f]*\)".*/\1/p' <<<"$1")
  if [[ -n "$id" ]]; then export HEAVY_QUEUE_ID="$id"; fi
}

# VM の鍵を取る。待っても番が来なければ 3、鍵を扱えなければ 1 で終わる。$1 は kind、$2 は pidfile、$3 は何をするか
take_lock() {
  local rc=0 out what="$action $VM: $3"
  out=$(node "$LOCK" acquire --vm "$VM" --pid "$$" --kind "$1" --pidfile "$2" --minutes "$minutes" --wait "$wait_minutes" --what "${what:0:200}") || rc=$?
  if (( rc == 3 )); then echo '待っても番が来ませんでした' >&2; exit 3; fi
  if (( rc != 0 )); then exit 1; fi
  locked=1
  export_ticket "$out"
}

# run の準備の段ごとの秒数。鍵を取った所で stage_from を SECONDS にし、段が終わるたびに stage_done <段の名前> を呼ぶ。
# show_stages は、始まるまでが長くなったときにどの段かが分かるよう、ホストのコマンドの前に1行で出す
stage_from=0 stage_times=
stage_done() { stage_times+="${stage_times:+・}$1 $((SECONDS - stage_from))秒"; stage_from=$SECONDS; }
# 起動の直後の処理が落ち着くのを待つ段
settle() { sleep "${VM_CHECKS_SETTLE:-5}"; stage_done 落ち着くまでの待ち; }
show_stages() { echo "VM の準備にかかった時間: $stage_times" >&2; }

# VM が止まるのを $1 秒まで待つ。止まらなければ 1 で返す
wait_stopped() {
  local i
  for ((i = 0; i < $1 * 10; i++)); do running || return 0; sleep 0.1; done
  ! running
}

# シグナルでも EXIT の trap を通して終わる
exit_on_signals() {
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap 'exit 129' HUP
}
# ホストのコマンドから呼ばれたとき ($VM の run が VM_RUN_PID を渡している)、動いている VM がその run の起動したものか。$1 は VM を起動した流し手の pid。
# 見込みの時間を過ぎて鍵が移ると、同じ名前の、次の流し手の VM が動いているため。手で呼んだときと、別の VM を指すときは見ない
same_run() { [[ "${VM_NAME:-}" != "$VM" || -z "${VM_RUN_PID:-}" || "$VM_RUN_PID" == "$1" ]]; }

# 鍵を失ったと分かったときだけ偽。確かめられなければ（node の失敗など）持っているとみなし、今までどおり VM を止めて鍵を外す。
still_holds() {
  local out
  out=$(node "$LOCK" holds --pid "$$" 2>/dev/null) || true
  [[ "$out" == *'"holds":false'* ]] && return 1
  [[ "$out" == *'"holds":true'* ]] || echo 'VM の鍵を持っているか確かめられないので、持っているとみなして片付けます' >&2
  return 0
}

# 見込みの時間を過ぎて鍵を刈られていたら、次の流し手が同じ VM を使っているので、触れずに終わる (片付けは呼ぶ側の EXIT の trap が決める)。
# KEEP_LOCK_NOTE は、呼ぶ側がこのファイルを読み込んだ後に決める、文の後ろに足す説明
KEEP_LOCK_NOTE=
keep_lock() { still_holds || { echo "VM の鍵がほかの流し手に移ったので、ここで止めます$KEEP_LOCK_NOTE" >&2; exit 1; }; }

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
# run の終わり。ホストのコマンドを流し、終わった時の画面 (呼ぶ側の screenshot) を $out に残して、コマンドの終了コードで終わる
finish_run() {
  local rc=0
  run_host "$@" || rc=$?
  # 鍵を刈られていたら、動いているのは次の流し手の VM
  { still_holds && screenshot "$out/end.png"; } || echo '終了時の画面を撮れませんでした' >&2
  exit "$rc"
}
# グループに TERM を送り (裏の孫は INT を無視するので、Ctrl-C でも TERM)、10 秒で終わらなければ KILL する。鍵を外す前に、
# VM を使う処理が残らないように。終わったかはゾンビを除いて見る (trap の中では wait で刈り取られないので残る)
# VM_CHECKS_KILL_AFTER (秒) はテスト専用
# ps の -g はセッションで選ぶので、グループは pgid の列で絞る
host_alive() { ps -A -o pgid=,stat= | awk -v g="$host_pid" '$1 == g && $2 !~ /^Z/ {found=1} END {exit !found}'; }
stop_host() {
  local i
  kill -TERM -- -"$host_pid" 2>/dev/null || return 0
  for ((i = 0; i < ${VM_CHECKS_KILL_AFTER:-10} * 10; i++)); do host_alive || return 0; sleep 0.1; done
  kill -KILL -- -"$host_pid" 2>/dev/null || true
}
