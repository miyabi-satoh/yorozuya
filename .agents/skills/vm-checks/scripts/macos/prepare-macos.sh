#!/usr/bin/env bash
# run で起動した使い捨ての VM を、確認の前に整える (vm.sh prepare が tart exec で流す。ログインしたユーザーで動く)
#   prepare-macos.sh japanese           言語と地域を日本にし、日本語入力を有効にする (後から開くアプリに効く。ログインし直さなくてよい)
#   prepare-macos.sh no-notifications   出ている通知を消し、後の通知も出ないようにする
set -euo pipefail

japanese() {
  defaults write -g AppleLanguages -array ja-JP en-US
  defaults write -g AppleLocale -string ja_JP
  # 選ぶ入力ソースは変えない (英字の配列のまま)。defaults に足すだけではログインし直すまで効かないので、TIS で有効にする
  osascript -l JavaScript <<'JS'
ObjC.import('Carbon');
// FIX: JXA の null は NSNull になり、Carbon が落ちるので $() を渡す。定数 kTISPropertyInputSourceID も橋渡しに無いので、値の文字列を書く
function run() {
  ObjC.bindFunction('TISCreateInputSourceList', ['id', ['id', 'bool']]);
  ObjC.bindFunction('TISGetInputSourceProperty', ['id', ['id', 'id']]);
  ObjC.bindFunction('TISEnableInputSource', ['int', ['id']]);
  const left = new Set(['com.apple.inputmethod.Kotoeri.RomajiTyping', 'com.apple.inputmethod.Kotoeri.RomajiTyping.Japanese']);
  const sources = $.TISCreateInputSourceList($(), true);
  for (let i = 0; i < sources.count; i++) {
    const source = sources.objectAtIndex(i);
    const id = ObjC.unwrap($.TISGetInputSourceProperty(source, $('TISPropertyInputSourceID')));
    if (left.has(id) && $.TISEnableInputSource(source) === 0) left.delete(id);
  }
  if (left.size) throw new Error('日本語入力を有効にできませんでした: ' + [...left].join(', '));
}
JS
}

# 通知センターは SIP の下では launchctl で外せず、終えても起動し直す。終えて出ている通知を消し、起動し直したものを止めておく
no_notifications() {
  local old pid i
  old=$(pgrep -x NotificationCenter || true)
  killall NotificationCenter 2>/dev/null || true
  for ((i = 0; i < 60; i++)); do
    pid=$(pgrep -x NotificationCenter || true)
    if [[ -n "$pid" && "$pid" != "$old" ]]; then
      # 起動の途中で止めると前の通知を描きかけるので、少し待ってから止める
      sleep 3
      killall -STOP NotificationCenter
      return 0
    fi
    sleep 0.5
  done
  echo '通知センターを止められませんでした' >&2
  return 1
}

[[ $# -gt 0 ]] || { echo 'japanese か no-notifications を渡してください' >&2; exit 2; }
for item in "$@"; do
  case "$item" in
    japanese) japanese;;
    no-notifications) no_notifications;;
    *) echo "知らない項目です: $item" >&2; exit 2;;
  esac
done
