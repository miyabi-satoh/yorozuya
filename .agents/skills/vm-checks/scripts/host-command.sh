# linux/vm.sh・macos/vm.sh が source する、使い方の表示と、準備の段ごとの時間の出力、ホストのコマンドの動かし方・止め方、重い処理の列の番号の渡し方、VM の鍵の確かめ方。
# 呼ぶ側は LOCK (vm-lock.cjs のパス) を決め、host_pid を空で用意し、EXIT の trap で host_pid が残っていれば stop_host を呼ぶ

# 頭のコメント (set の前まで) を使い方として出す
usage() { sed -n '2,/^set /{/^#/s/^# \{0,1\}//p;}' "$0"; }
bad() { usage >&2; exit 2; }

# 重い処理の列の番号を環境に置く (vm-lock.cjs の答えの ticket)。ホストのコマンドの中の重い処理が、この VM の後ろに並ばないように
export_ticket() {
  local id
  id=$(sed -n 's/.*"ticket":"\([0-9a-f]*\)".*/\1/p' <<<"$1")
  if [[ -n "$id" ]]; then export HEAVY_QUEUE_ID="$id"; fi
}

# run の準備の段ごとの秒数。鍵を取った所で stage_from を SECONDS にし、段が終わるたびに stage_done <段の名前> を呼ぶ。
# show_stages は、始まるまでが長くなったときにどの段かが分かるよう、ホストのコマンドの前に1行で出す
stage_from=0 stage_times=
stage_done() { stage_times+="${stage_times:+・}$1 $((SECONDS - stage_from))秒"; stage_from=$SECONDS; }
show_stages() { echo "VM の準備にかかった時間: $stage_times" >&2; }

# シグナルでも EXIT の trap を通して終わる
exit_on_signals() {
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap 'exit 129' HUP
}
# 鍵を失ったと分かったときだけ偽。確かめられなければ（node の失敗など）持っているとみなし、今までどおり VM を止めて鍵を外す。
still_holds() {
  local out
  out=$(node "$LOCK" holds --pid "$$" 2>/dev/null) || true
  [[ "$out" == *'"holds":false'* ]] && return 1
  [[ "$out" == *'"holds":true'* ]] || echo 'VM の鍵を持っているか確かめられないので、持っているとみなして片付けます' >&2
  return 0
}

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
# VM_CHECKS_KILL_AFTER (秒) はテスト専用
# ps の -g はセッションで選ぶので、グループは pgid の列で絞る
host_alive() { ps -A -o pgid=,stat= | awk -v g="$host_pid" '$1 == g && $2 !~ /^Z/ {found=1} END {exit !found}'; }
stop_host() {
  local i
  kill -TERM -- -"$host_pid" 2>/dev/null || return 0
  for ((i = 0; i < ${VM_CHECKS_KILL_AFTER:-10} * 10; i++)); do host_alive || return 0; sleep 0.1; done
  kill -KILL -- -"$host_pid" 2>/dev/null || true
}
