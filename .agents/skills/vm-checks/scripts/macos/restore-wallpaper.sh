#!/usr/bin/env bash
# 壁紙が描かれているかを見て、無ければ描き直させる (vm.sh の warm・run が tart exec で流す。ログインしたユーザーで動く)
# 描かれていれば 0、描き直させても出なければ 1 で終わる
set -euo pipefail

dir=$(mktemp -d /tmp/vm-checks-wallpaper.XXXXXX)
trap 'rm -rf "$dir"' EXIT

# 画面のうち、メニューバー・ウィジェット・Dock の無い帯 (縦の 55〜85%) を 16x8 に縮めて、色の数を出す。
# 壁紙が無いと地の色だけになり、縮めたときの端の揺れを入れても数色。写真の壁紙は 100 色を超える
colors() {
  local width height bytes
  screencapture -x "$dir/screen.png"
  width=$(sips -g pixelWidth "$dir/screen.png" | awk '/pixelWidth/ {print $2}')
  height=$(sips -g pixelHeight "$dir/screen.png" | awk '/pixelHeight/ {print $2}')
  sips -c "$((height * 3 / 10))" "$width" --cropOffset "$((height * 55 / 100))" 1 "$dir/screen.png" --out "$dir/band.png" >/dev/null
  sips -z 8 16 -s format bmp "$dir/band.png" --out "$dir/band.bmp" >/dev/null
  # BMP の 28 バイト目は、1画素のビット数。画素はファイルの終わりに詰めて並ぶ
  bytes=$((16#$(xxd -s 28 -l 1 -p "$dir/band.bmp") / 8))
  tail -c "$((16 * 8 * bytes))" "$dir/band.bmp" | xxd -p -c "$bytes" | sort -u | wc -l
}
drawn() { local n; n=$(colors); (( n >= 16 )); }

if drawn; then exit 0; fi
echo '壁紙が描かれていないので、WindowManager を起動し直します'
# FIX: 再開すると、仮想の画面が別の画面として繋ぎ直される。macOS 27 では壁紙の窓を WindowManager が持ち、
# 新しい画面に壁紙を結び付けそこなうことがある。WallpaperAgent や Dock を起動し直しても戻らない。終えると launchd が起動し直す
killall WindowManager || true
for ((i = 0; i < 10; i++)); do
  sleep 1
  if drawn; then exit 0; fi
done
echo '壁紙が描かれません' >&2
exit 1
