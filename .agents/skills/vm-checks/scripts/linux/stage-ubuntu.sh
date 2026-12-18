#!/usr/bin/env bash
# 撮影の見た目 (vm.sh stage) を、Ubuntu の VM の中で e2e として当てる。vm.sh が ~/vm-checks-stage に、この
# スクリプトと gnome-extension を置いてから呼ぶ。見た目は vm-checks の README.md「撮影の見た目」
# 画面の大きさ (3840x2160) は qemu の virtio-vga の xres・yres で決まり、ここでは倍率だけを決める
set -euxo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
export XDG_RUNTIME_DIR=/run/user/1000 DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus
# Ubuntu の既定値は ubuntu:GNOME のセッションにだけ効く上書き (gsettings の override) にあるので、読むときはそのセッションとして読む
export XDG_CURRENT_DESKTOP=ubuntu:GNOME
gs() { gsettings set "$@"; }

# 日本語: 訳と日本語入力 (Mozc) を入れ、システムと e2e の言語・地域を日本にする。フォントは Ubuntu の既定 (Noto Sans CJK JP)
sudo DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::Retries=5 update
sudo DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::Retries=5 -y install language-pack-ja language-pack-gnome-ja ibus-mozc fonts-noto-cjk
sudo localectl set-locale LANG=ja_JP.UTF-8
sudo timedatectl set-timezone Asia/Tokyo
sudo busctl call org.freedesktop.Accounts /org/freedesktop/Accounts/User1000 org.freedesktop.Accounts.User SetLanguage s ja_JP.UTF-8
sudo busctl call org.freedesktop.Accounts /org/freedesktop/Accounts/User1000 org.freedesktop.Accounts.User SetFormatsLocale s ja_JP.UTF-8 || true
gs org.gnome.system.locale region 'ja_JP.UTF-8'
# 言語を変えた後のログインで出る「フォルダーの名前を変えますか」の窓を出さないよう、先に日本語の名前にしておく
# (user-dirs.locale が今の言語と同じなら窓は出ない)。空の英語のフォルダーは消す
LANG=ja_JP.UTF-8 LC_ALL=ja_JP.UTF-8 xdg-user-dirs-update --force
for d in Desktop Documents Downloads Music Pictures Public Templates Videos; do rmdir "$HOME/$d" 2>/dev/null || true; done
# 日本語入力は使えるが、切っておく (最初の入力ソースは us。ydotool の打つキーが us の配列を前提にするため)
gs org.gnome.desktop.input-sources sources "[('xkb', 'us'), ('ibus', 'mozc-jp')]"
gs org.gnome.desktop.input-sources current 0 || true

# 明るい外観。壁紙は Ubuntu の既定の画像に決めて書く (明るいときと暗いときの両方)
gs org.gnome.desktop.interface color-scheme prefer-light
for key in picture-uri picture-uri-dark; do gs org.gnome.desktop.background "$key" "$(gsettings get org.gnome.desktop.background "$key")"; done

# 新しく作ったユーザーの enabled-extensions・disabled-extensions は空で、Ubuntu の拡張 (dock など) はセッションの側で有効になる
# (24.04・26.04 で確認)。そこに書くのは、この2つだけで足りる
# デスクトップのアイコン (Home) を出さない。dock は Ubuntu の見た目のまま残し、固定のアイコン・ゴミ箱・ドライブを外して、
# 動いているアプリだけが並ぶようにする
gs org.gnome.shell disabled-extensions "['ding@rastersoft.com']"
gs org.gnome.shell favorite-apps '[]'
gs org.gnome.shell.extensions.dash-to-dock show-trash false
gs org.gnome.shell.extensions.dash-to-dock show-mounts false

# 撮影の邪魔: 通知の帯、画面の消灯とロック、ホットコーナー
gs org.gnome.desktop.notifications show-banners false
gs org.gnome.desktop.session idle-delay 0
gs org.gnome.desktop.screensaver lock-enabled false
gs org.gnome.desktop.interface enable-hot-corners false
gs org.gnome.settings-daemon.plugins.power idle-dim false

# 窓の位置を返す拡張 (vm.sh screenshot --window)。読み込まれるのは次のログインから
ext="$HOME/.local/share/gnome-shell/extensions/vm-checks@yorozuya"
rm -rf "$ext"; mkdir -p "$(dirname "$ext")"; cp -r "$HERE/gnome-extension/vm-checks@yorozuya" "$ext"
gs org.gnome.shell enabled-extensions "['vm-checks@yorozuya']"
gs org.gnome.shell disable-user-extensions false

# 倍率 200%。次のログインから効くよう monitors.xml に書く。画面の名前 (connector・vendor・product・serial) は DisplayConfig から取る
# FIX: DisplayConfig の ApplyMonitorsConfig の persistent は、Shell の「この設定を維持しますか」に答えるまで保存されず、20 秒で戻る
python3 - <<'PY'
import pathlib
from xml.sax.saxutils import escape
from gi.repository import Gio
bus = Gio.bus_get_sync(Gio.BusType.SESSION)
_, monitors, _, _ = bus.call_sync('org.gnome.Mutter.DisplayConfig', '/org/gnome/Mutter/DisplayConfig', 'org.gnome.Mutter.DisplayConfig',
                                  'GetCurrentState', None, None, Gio.DBusCallFlags.NONE, -1, None).unpack()
spec, modes, _ = monitors[0]
mode = next((m for m in modes if m[1] == 3840 and m[2] == 2160), None)
if mode is None:
    raise SystemExit(f'3840x2160 のモードがありません (qemu の xres・yres が効いていない): {[m[0] for m in modes]}')
fields = ''.join(f'<{k}>{escape(v)}</{k}>' for k, v in zip(('connector', 'vendor', 'product', 'serial'), spec))
xml = f'''<monitors version="2">
  <configuration>
    <logicalmonitor>
      <x>0</x><y>0</y><scale>2</scale><primary>yes</primary>
      <monitor>
        <monitorspec>{fields}</monitorspec>
        <mode><width>3840</width><height>2160</height><rate>{mode[3]:.3f}</rate></mode>
      </monitor>
    </logicalmonitor>
  </configuration>
</monitors>
'''
path = pathlib.Path.home() / '.config/monitors.xml'
path.write_text(xml)
print(xml)
PY
