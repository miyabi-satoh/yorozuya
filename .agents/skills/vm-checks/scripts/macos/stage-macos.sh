#!/usr/bin/env bash
# 撮影の見た目を macOS の VM の中で当てる (vm.sh stage が tart exec で流す。ログインしたユーザーで動く)
#   stage-macos.sh WxH         見た目を当て、画面を WxH の 2倍のモードにする (言語と外観が効くのはログインし直した後)
#   stage-macos.sh check WxH   ログインし直した後に、画面の大きさと倍率・言語・外観を確かめる
set -euo pipefail

# 画面を $1x$2 の 2倍のモードにする。VM の画面の大きさは tart set --display で決めるが、前に選んだモードを覚えている
# macOS はそのモードのままなので、VM の中から選び直す (Tart の FAQ「HiDPI (Retina) display on a host without a Retina screen」)
set_mode() {
  osascript -l JavaScript - "$1" "$2" <<'JS'
ObjC.import("CoreGraphics");
ObjC.bindFunction("CGMainDisplayID", ["uint32", []]);
ObjC.bindFunction("CGDisplayCopyAllDisplayModes", ["id", ["uint32", "id"]]);
for (const f of ["CGDisplayModeGetPixelWidth", "CGDisplayModeGetPixelHeight", "CGDisplayModeGetWidth", "CGDisplayModeGetHeight"]) ObjC.bindFunction(f, ["unsigned long", ["id"]]);
ObjC.bindFunction("CGBeginDisplayConfiguration", ["int", ["void **"]]);
ObjC.bindFunction("CGConfigureDisplayWithDisplayMode", ["int", ["void *", "uint32", "id", "id"]]);
ObjC.bindFunction("CGCompleteDisplayConfiguration", ["int", ["void *", "uint32"]]);
function run(argv) {
  const [w, h] = argv.map(Number);
  const id = $.CGMainDisplayID();
  const opts = $.NSDictionary.dictionaryWithObjectForKey($.NSNumber.numberWithBool(true), "kCGDisplayShowDuplicateLowResolutionModes");
  const modes = $.CGDisplayCopyAllDisplayModes(id, opts);
  const list = [];
  let pick = null;
  for (let i = 0; i < modes.count; i++) {
    const m = modes.objectAtIndex(i);
    const pw = $.CGDisplayModeGetPixelWidth(m), ph = $.CGDisplayModeGetPixelHeight(m), lw = $.CGDisplayModeGetWidth(m), lh = $.CGDisplayModeGetHeight(m);
    list.push(`${pw}x${ph}/${lw}x${lh}`);
    if (pw === w && ph === h && lw === w / 2 && lh === h / 2) pick = m;
  }
  if (!pick) throw new Error("no mode: " + list.join(" "));
  const cfg = Ref();
  if ($.CGBeginDisplayConfiguration(cfg) !== 0) throw new Error("begin");
  if ($.CGConfigureDisplayWithDisplayMode(cfg[0], id, pick, null) !== 0) throw new Error("configure");
  if ($.CGCompleteDisplayConfiguration(cfg[0], 2) !== 0) throw new Error("complete");
  return `set ${w}x${h}`;
}
JS
}

if [[ "${1:-}" == check ]]; then
  [[ "${2:-}" =~ ^([0-9]+)x([0-9]+)$ ]] || { echo '画面の大きさを WxH で渡してください' >&2; exit 2; }
  w=${BASH_REMATCH[1]} h=${BASH_REMATCH[2]} rc=0
  # 覚えた画面の設定を消して起動し直した後は、2倍のモードが一覧に出るので、ここで選ぶ
  set_mode "$w" "$h" >/dev/null 2>&1 || true
  # system_profiler は VM の画面を出さないので、CoreGraphics で今の画面のモードを読む (画素の幅・高さと、論理の幅・高さ)
  mode=$(osascript -l JavaScript -e '
ObjC.import("CoreGraphics");
ObjC.bindFunction("CGMainDisplayID", ["uint32", []]);
ObjC.bindFunction("CGDisplayCopyDisplayMode", ["void*", ["uint32"]]);
for (const f of ["CGDisplayModeGetPixelWidth", "CGDisplayModeGetPixelHeight", "CGDisplayModeGetWidth", "CGDisplayModeGetHeight"]) ObjC.bindFunction(f, ["unsigned long", ["void*"]]);
const m = $.CGDisplayCopyDisplayMode($.CGMainDisplayID());
[$.CGDisplayModeGetPixelWidth(m), $.CGDisplayModeGetPixelHeight(m), $.CGDisplayModeGetWidth(m), $.CGDisplayModeGetHeight(m)].join(" ")')
  echo "画面: $mode (画素の幅 高さ・論理の幅 高さ)"
  [[ "$mode" == "$w $h $((w / 2)) $((h / 2))" ]] || { echo "画面が ${w}x${h} の 2倍 (論理 $((w / 2))x$((h / 2))) になっていません" >&2; rc=1; }
  defaults read -g AppleLanguages | grep -q '"ja-JP"\|ja-JP' || { echo '言語が日本語になっていません' >&2; rc=1; }
  if defaults read -g AppleInterfaceStyle >/dev/null 2>&1; then echo '外観がライトになっていません' >&2; rc=1; fi
  exit "$rc"
fi

[[ "${1:-}" =~ ^[0-9]+x[0-9]+$ ]] || { echo '画面の大きさを WxH で渡してください' >&2; exit 2; }
# 2倍のモードが一覧に無ければ、覚えた画面の設定を消す。起動し直すと、新しい画面の大きさからモードを数え直す
if ! set_mode "${1%x*}" "${1#*x}" 2>/dev/null; then
  echo '2倍のモードが無いので、覚えた画面の設定を消します' >&2
  sudo rm -f /Library/Preferences/com.apple.windowserver.displays.plist
  rm -f ~/Library/Preferences/ByHost/com.apple.windowserver.displays.*.plist
fi
# 言語・地域・時刻は日本
defaults write -g AppleLanguages -array ja-JP en-US
defaults write -g AppleLocale -string ja_JP
sudo defaults write /Library/Preferences/.GlobalPreferences AppleLanguages -array ja-JP en-US
sudo defaults write /Library/Preferences/.GlobalPreferences AppleLocale -string ja_JP
sudo ln -sf /var/db/timezone/zoneinfo/Asia/Tokyo /etc/localtime
# 日本語入力は入れるが、選ぶのは英字の配列のまま (撮るときに打つ文字が日本語入力に取られないように)
defaults write com.apple.HIToolbox AppleEnabledInputSources -array-add \
  '<dict><key>Bundle ID</key><string>com.apple.inputmethod.Kotoeri.RomajiTyping</string><key>InputSourceKind</key><string>Keyboard Input Method</string></dict>' \
  '<dict><key>Bundle ID</key><string>com.apple.inputmethod.Kotoeri.RomajiTyping</string><key>Input Mode</key><string>com.apple.inputmethod.Japanese</string><key>InputSourceKind</key><string>Input Mode</string></dict>'
# 外観はライトに決める (自動で切り替えない)
defaults delete -g AppleInterfaceStyle 2>/dev/null || true
defaults write -g AppleInterfaceStyleSwitchesAutomatically -bool false
# デスクトップにアイコンとウィジェットを出さない
defaults write com.apple.finder CreateDesktop -bool false
defaults write com.apple.WindowManager StandardHideWidgets -bool true
defaults write com.apple.WindowManager StageManagerHideWidgets -bool true
# Dock は Finder・実行中のアプリ・ゴミ箱だけ
defaults write com.apple.dock persistent-apps -array
defaults write com.apple.dock persistent-others -array
defaults write com.apple.dock show-recents -bool false
echo 'staged'
