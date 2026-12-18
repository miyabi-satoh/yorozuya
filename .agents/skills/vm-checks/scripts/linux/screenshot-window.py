#!/usr/bin/env python3
# 窓だけの画像を撮る (vm.sh screenshot --window・--focused)。窓の一覧 (撮影の VM の拡張 gnome-extension が返す JSON) から
# 窓を1つ選び、QMP の screendump (ppm) をその枠で切り抜いて PNG に書く。ホストに画像のライブラリを求めないよう、標準の道具だけで書く
#   screenshot-window.py <qmp.sock> <out.png> <match> <busctl --json=short の出力>
# match: '@focused' は前面の窓。ほかは wmClass・appId と同じもの、なければ title に含むもの
import json
import os
import socket
import struct
import sys
import tempfile
import zlib


def pick(data, match):
    if any('onActiveWorkspace' not in w for w in data['windows']):
        sys.exit('撮影の VM の拡張が古いです。vm.sh stage で作り直してください')
    # Meta.WindowType の NORMAL・DIALOG・MODAL_DIALOG (メニューやツールチップは窓として選ばない)。
    # 今のワークスペースにない窓は、枠の所に別のものが写るので選ばない
    wins = [w for w in data['windows'] if not w['minimized'] and w['type'] in (0, 3, 4) and w['onActiveWorkspace']]
    if match == '@focused':
        found = [w for w in wins if w['focus']]
    else:
        found = [w for w in wins if match in (w['wmClass'], w['appId'])] or [w for w in wins if match in w['title']]
    if len(found) != 1:
        listing = '\n'.join(f"  {w['title']!r} wmClass={w['wmClass']!r} appId={w['appId']!r} focus={w['focus']}" for w in wins)
        reason = '当てはまる窓がありません' if not found else '当てはまる窓が2つ以上あります'
        sys.exit(f'{reason}: {match}\n{listing}')
    return found[0]


def read_reply(f):
    line = f.readline()
    if not line:
        sys.exit('QMP のソケットが閉じました')
    return json.loads(line)


def screendump(sock_path, ppm):
    s = socket.socket(socket.AF_UNIX)
    s.settimeout(30)
    s.connect(sock_path)
    f = s.makefile('rw')
    f.readline()
    for cmd in ({'execute': 'qmp_capabilities'}, {'execute': 'screendump', 'arguments': {'filename': ppm}}):
        f.write(json.dumps(cmd) + '\n')
        f.flush()
        reply = read_reply(f)
        while 'event' in reply:
            reply = read_reply(f)
        if 'error' in reply:
            sys.exit(reply['error']['desc'])


def read_ppm(raw):
    # P6 の頭: 種類・幅・高さ・最大値を空白で区切り、空白1つの後に RGB が続く
    fields, pos = [], 0
    while len(fields) < 4:
        while pos < len(raw) and raw[pos:pos + 1].isspace():
            pos += 1
        end = pos
        while end < len(raw) and not raw[end:end + 1].isspace():
            end += 1
        if end == pos:
            sys.exit('screendump の画像が途中で切れています')
        fields.append(raw[pos:end])
        pos = end
    if fields[0] != b'P6' or fields[3] != b'255':
        sys.exit(f'知らない ppm です: {fields}')
    width, height = int(fields[1]), int(fields[2])
    if len(raw) < pos + 1 + width * height * 3:
        sys.exit('screendump の画像が途中で切れています')
    return width, height, pos + 1


def png(width, height, rows):
    def chunk(kind, body):
        return struct.pack('>I', len(body)) + kind + body + struct.pack('>I', zlib.crc32(kind + body))
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', width, height, 8, 2, 0, 0, 0))
            + chunk(b'IDAT', zlib.compress(rows, 6)) + chunk(b'IEND', b''))


def main():
    sock_path, out, match, reply = sys.argv[1:]
    data = json.loads(json.loads(reply)['data'][0])
    win = pick(data, match)
    fd, ppm = tempfile.mkstemp(suffix='.ppm', dir=os.path.dirname(os.path.abspath(out)))
    os.close(fd)
    try:
        screendump(sock_path, ppm)
        with open(ppm, 'rb') as f:
            raw = f.read()
    finally:
        os.unlink(ppm)
    width, height, start = read_ppm(raw)
    # 拡張は stage の座標で返す。倍率の当て方 (論理・物理の座標) によらないよう、画像と stage の幅の比で掛ける
    scale = width / data['stage'][0]
    x, y, w, h = win['frame']
    left, top = max(0, round(x * scale)), max(0, round(y * scale))
    right, bottom = min(width, round((x + w) * scale)), min(height, round((y + h) * scale))
    if right <= left or bottom <= top:
        sys.exit(f"窓が画面の外にあります: {win['frame']}")
    rows = b''.join(b'\0' + raw[start + (r * width + left) * 3:start + (r * width + right) * 3] for r in range(top, bottom))
    with open(out, 'wb') as f:
        f.write(png(right - left, bottom - top, rows))


if __name__ == '__main__':
    main()
