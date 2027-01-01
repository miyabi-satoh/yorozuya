const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const script = path.join(__dirname, 'vm.sh');
// vm.sh は Linux のホストで qemu を動かす流し手で、GNU の realpath -m と /proc を使うため、ほかの OS では流さない
const skip = process.platform !== 'linux' && 'Linux の流し手は Linux のホストでだけ動く';
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-checks-test-'));
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  const qemu = path.join(bin, 'fake-qemu');
  fs.writeFileSync(qemu, `#!/usr/bin/env bash
if [[ "\${1:-}" == child ]]; then while :; do sleep 1; done; fi
printf '%s\\n' "$*" >> "$FAKE_QEMU_ARGS"
while (( $# )); do
  if [[ "$1" == -pidfile ]]; then pidfile=$2; shift 2; else shift; fi
done
"$0" child </dev/null >/dev/null 2>&1 &
printf '%s\\n' "$!" > "$pidfile"
`, { mode: 0o755 });
  // create は最後の引数のファイルを作る。commit は、元のディスクに取り込んだ印を付ける
  fs.writeFileSync(path.join(bin, 'qemu-img'), `#!/usr/bin/env bash
last="\${@: -1}"
case "$1" in
  create) printf part > "$last";;
  commit) [[ -z "\${FAKE_COMMIT_FAIL:-}" ]] || exit 1; printf updated > "$(dirname "$last")/disk.qcow2";;
esac
`, { mode: 0o755 });
  // poweroff を受けたら、VM が止まったように qemu の偽物を止める
  fs.writeFileSync(path.join(bin, 'ssh'), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_SSH_ARGS"
[[ -z "\${FAKE_IDLE_FAIL:-}" || "$*" != *idle-delay* ]] || exit 1
case "$*" in *poweroff*) for f in "$XDG_RUNTIME_DIR"/vm-checks/*/qemu.pid; do kill "$(cat "$f")" 2>/dev/null; done;; esac
exit 0
`, { mode: 0o755 });
  // 重い処理の列は、資源を測らずに試し、並んだ処理の中で試しても、外の枠を引き継がない。
  const env = { ...process.env, HEAVY_QUEUE_ID: '', HEAVY_QUEUE_DISK_GB: '100', HEAVY_QUEUE_POLL_MS: '50', HOME: root, PATH: `${bin}:${process.env.PATH}`, VM_CHECKS_QEMU: qemu,
    VM_CHECKS_DIR: path.join(root, 'vms'), XDG_RUNTIME_DIR: path.join(root, 'runtime'),
    XDG_STATE_HOME: path.join(root, 'state'), VM_CHECKS_SETTLE: '0', FAKE_QEMU_ARGS: path.join(root, 'qemu-args'), FAKE_SSH_ARGS: path.join(root, 'ssh-args') };
  for (const [name, os] of [['t1', 'ubuntu-2404'], ['t2', 'ubuntu-2404'], ['t3', 'arch-hyprland']]) {
    const dir = path.join(env.VM_CHECKS_DIR, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'disk.qcow2'), '');
    fs.writeFileSync(path.join(dir, 'os'), `${os}\n`);
  }
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, env, pidfile: (name) => path.join(env.XDG_RUNTIME_DIR, 'vm-checks', name, 'qemu.pid') };
}
function start(env, args) {
  const child = spawn(script, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', (v) => { stdout += v; });
  child.stderr.on('data', (v) => { stderr += v; });
  const done = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  return { child, done, stderr: () => stderr };
}
async function until(fn, timeout = 10000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (fn()) return; await delay(50); }
  throw new Error('待ち時間を過ぎました');
}
function alive(pid) {
  try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('qemu'); } catch { return false; }
}
const lockState = (env) => JSON.parse(spawnSync(script, ['status'], { env, encoding: 'utf8' }).stdout).slots[0].state;
function pidAt(file) { try { return Number(fs.readFileSync(file, 'utf8')); } catch { return 0; } }

test('終了コードを返し、VM と鍵を片付ける', { skip }, async (t) => {
  const f = fixture(t), marker = path.join(f.root, 'marker');
  const run = start(f.env, ['run', 't1', '--boot', '1', '--', 'sh', '-c', 'echo "$VM_NAME $VM_SSH_PORT" > "$1"; sleep 1; exit 7', 'sh', marker]);
  await until(() => pidAt(f.pidfile('t1')) > 0);
  const pid = pidAt(f.pidfile('t1'));
  const result = await run.done;
  assert.equal(result.code, 7, result.stderr);
  assert.match(result.stderr, /^VM の準備にかかった時間: 起動 \d+秒・落ち着くまでの待ち \d+秒$/m);
  assert.match(fs.readFileSync(marker, 'utf8'), /^t1 \d+\n$/);
  assert.equal(alive(pid), false);
  assert.equal(lockState(f.env), 'free');
});

test('run は、ホストのコマンドの前に GNOME の消灯とロックを切る', { skip, timeout: 60000 }, async (t) => {
  const f = fixture(t), seen = path.join(f.root, 'seen');
  // ホストのコマンドが始まった時点で、ssh に渡っていたコマンドを写す
  const args = (vm) => ['run', vm, '--wait', '1', '--boot', '1', '--', 'sh', '-c', 'cp "$FAKE_SSH_ARGS" "$1"', 'sh', seen];
  const ubuntu = await start(f.env, args('t1')).done;
  assert.equal(ubuntu.code, 0, ubuntu.stderr);
  const sent = fs.readFileSync(seen, 'utf8');
  assert.match(sent, /idle-delay 0/);
  assert.match(sent, /lock-enabled false/);

  fs.rmSync(seen);
  const failed = await start({ ...f.env, FAKE_IDLE_FAIL: '1' }, args('t1')).done;
  assert.equal(failed.code, 1, failed.stderr);
  assert.match(failed.stderr, /消灯とロックを切れませんでした/);
  assert.equal(fs.existsSync(seen), false, '切れないままホストのコマンドを動かした');
  assert.equal(lockState(f.env), 'free');

  fs.rmSync(f.env.FAKE_SSH_ARGS);
  const hyprland = await start(f.env, args('t3')).done;
  assert.equal(hyprland.code, 0, hyprland.stderr);
  assert.doesNotMatch(fs.readFileSync(seen, 'utf8'), /gsettings/);
});

test('別の VM は枠が空くまで待つ', { skip, timeout: 60000 }, async (t) => {
  const f = fixture(t), firstEnd = path.join(f.root, 'end'), go = path.join(f.root, 'go'), secondStart = path.join(f.root, 'start');
  const one = start(f.env, ['run', 't1', '--wait', '2', '--boot', '1', '--', 'sh', '-c', 'date +%s%N > "$1.start"; i=0; while [ ! -e "$2" ] && [ $i -lt 400 ]; do sleep 0.05; i=$((i+1)); done; date +%s%N > "$1"', 'sh', firstEnd, go]);
  await until(() => fs.existsSync(`${firstEnd}.start`));
  const two = start(f.env, ['run', 't2', '--wait', '2', '--boot', '1', '--', 'sh', '-c', 'date +%s%N > "$1"', 'sh', secondStart]);
  await until(() => two.stderr().includes('ほかの VM の処理が終わるのを待っている'));
  fs.writeFileSync(go, '');
  const [a, b] = await Promise.all([one.done, two.done]);
  assert.equal(a.code, 0, a.stderr); assert.equal(b.code, 0, b.stderr);
  assert.ok(BigInt(fs.readFileSync(secondStart, 'utf8').trim()) >= BigInt(fs.readFileSync(firstEnd, 'utf8').trim()));
});

test('落ちた流し手の VM を次の流し手が止める', { skip, timeout: 60000 }, async (t) => {
  const f = fixture(t), marker = path.join(f.root, 'started');
  const one = start(f.env, ['run', 't1', '--boot', '1', '--', 'sh', '-c', 'echo $$ > "$1"; sleep 30 >/dev/null 2>&1', 'sh', marker]);
  await until(() => pidAt(marker) > 0);
  // 持ち主を失ったホストのコマンドはパイプを持ったまま残り、テストのプロセスが終わらないので、グループごと止める。
  const host = pidAt(marker);
  t.after(() => { try { process.kill(-host, 'SIGKILL'); } catch {} });
  const pid = pidAt(f.pidfile('t1'));
  one.child.kill('SIGKILL');
  // 子コマンドがパイプを持つため close を待たず、持ち主の終了を待つ。
  await until(() => one.child.exitCode !== null || one.child.signalCode !== null);
  const two = start(f.env, ['run', 't2', '--wait', '1', '--boot', '1', '--', 'true']);
  const result = await two.done;
  assert.equal(result.code, 0, result.stderr);
  assert.equal(alive(pid), false);
});

function running(pid) {
  try { return !/^\d+ \(.*\) Z/.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return false; }
}

for (const [signal, code, ignore] of [['SIGTERM', 143, false], ['SIGINT', 130, false], ['SIGTERM', 143, true]]) {
  const name = ignore ? `TERM を無視するホストのコマンドの途中の ${signal} で、待っても終わらなければ KILL して` : `ホストのコマンドの途中の ${signal} で、`;
  test(`${name}孫まで止めてから VM を止めて鍵を外す`, { skip, timeout: 30000 }, async (t) => {
    const f = fixture(t), marker = path.join(f.root, 'started'), grandchild = path.join(f.root, 'grandchild');
    const body = `${ignore ? "trap '' TERM; " : ''}sleep 20 & echo $! > "$2"; touch "$1"; wait`;
    // KILL までの長さを縮めるのは、KILL を見るときだけ。TERM で終わるほうまで縮めると、KILL で終わっても下の上限に収まってしまう。
    const env = ignore ? { ...f.env, VM_CHECKS_KILL_AFTER: '2' } : f.env;
    const run = start(env, ['run', 't1', '--boot', '1', '--', 'sh', '-c', body, 'sh', marker, grandchild]);
    await until(() => fs.existsSync(marker));
    const pid = pidAt(f.pidfile('t1'));
    const sent = Date.now();
    run.child.kill(signal);
    await until(() => run.child.exitCode !== null || run.child.signalCode !== null, 25000);
    const took = Date.now() - sent;
    if (ignore) assert.ok(took >= 1800 && took < 12000, `KILL までの待ちが ${took} ms`);
    else assert.ok(took < 5000, `TERM で終わるのに ${took} ms 待った`);
    assert.equal(run.child.exitCode, code);
    assert.equal(alive(pid), false);
    assert.equal(running(pidAt(grandchild)), false, '孫の sleep が残った');
    assert.equal(lockState(f.env), 'free');
  });
}

test('引数の誤りは 2 で終わる', { skip }, (t) => {
  const f = fixture(t);
  for (const args of [['run'], ['run', 't1'], ['unknown'], ['run', 't1', '--staging'], ['update', 't1', '--staging'],
    ['screenshot', 't1', 'a.png', '--window'], ['screenshot', 't1', 'a.png', '--window', '@focused'], ['screenshot', 't1', 'a.png', '--focused', 'x'], ['stage', 't3']]) {
    const result = spawnSync(script, args, { env: f.env });
    assert.equal(result.status, 2, args.join(' '));
  }
});

test('--staging は撮影のディスクと 3840x2160 の画面で起動し、無ければ stage を案内する', { skip }, async (t) => {
  const f = fixture(t), dir = path.join(f.env.VM_CHECKS_DIR, 't1');
  const missing = await start(f.env, ['run', 't1', '--staging', '--boot', '1', '--', 'true']).done;
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /vm\.sh stage t1/);
  fs.writeFileSync(path.join(dir, 'staging.qcow2'), '');
  const staged = await start(f.env, ['run', 't1', '--staging', '--boot', '1', '--', 'true']).done;
  assert.equal(staged.code, 0, staged.stderr);
  const plain = await start(f.env, ['run', 't1', '--boot', '1', '--', 'true']).done;
  assert.equal(plain.code, 0, plain.stderr);
  const [stagedArgs, plainArgs] = fs.readFileSync(f.env.FAKE_QEMU_ARGS, 'utf8').trim().split('\n');
  assert.match(stagedArgs, /file=\S*\/t1\/staging\.qcow2,/);
  assert.match(stagedArgs, /-snapshot .*virtio-vga,xres=3840,yres=2160/);
  assert.match(plainArgs, /file=\S*\/t1\/disk\.qcow2,/);
  assert.doesNotMatch(plainArgs, /xres=/);
});

test('update は差分に書き、成功したときだけもとのディスクに取り込んで、撮影のディスクを消す', { skip, timeout: 30000 }, async (t) => {
  const f = fixture(t), dir = path.join(f.env.VM_CHECKS_DIR, 't1');
  const disk = () => fs.readFileSync(path.join(dir, 'disk.qcow2'), 'utf8');
  fs.writeFileSync(path.join(dir, 'staging.qcow2'), '');
  const failed = await start(f.env, ['update', 't1', '--', 'false']).done;
  assert.equal(failed.code, 1, failed.stderr);
  assert.match(fs.readFileSync(f.env.FAKE_QEMU_ARGS, 'utf8'), /file=\S*\/t1\/update\.qcow2\.part,/);
  assert.equal(disk(), '');
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.includes('qcow2')).sort(), ['disk.qcow2', 'staging.qcow2']);
  // 途中で鍵が次の流し手に移っていれば、VM にもディスクにも触れない
  const lock = path.join(__dirname, '..', 'vm-lock.cjs');
  const lost = await start(f.env, ['update', 't1', '--', 'sh', '-c', 'node "$1" release --pid "$VM_RUN_PID"', 'sh', lock]).done;
  const left = pidAt(f.pidfile('t1')), kept = alive(left);
  try { process.kill(left, 'SIGKILL'); } catch {}
  assert.equal(lost.code, 1, lost.stderr);
  assert.match(lost.stderr, /鍵がほかの流し手に移った/);
  assert.equal(kept, true);
  assert.equal(disk(), '');
  assert.ok(fs.existsSync(path.join(dir, 'update.qcow2.part')));
  const result = await start(f.env, ['update', 't1', '--', 'true']).done;
  assert.equal(result.code, 0, result.stderr);
  assert.equal(disk(), 'updated');
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.includes('qcow2')), ['disk.qcow2']);
  assert.match(result.stderr, /vm\.sh stage t1/);
});

test('update の取り込みが失敗したら、差分を残し、直すまでその VM を断る', { skip, timeout: 30000 }, async (t) => {
  const f = fixture(t), dir = path.join(f.env.VM_CHECKS_DIR, 't1');
  const kept = () => fs.readdirSync(dir).filter((name) => name.includes('qcow2')).sort();
  const failed = await start({ ...f.env, FAKE_COMMIT_FAIL: '1' }, ['update', 't1', '--', 'true']).done;
  assert.equal(failed.code, 1, failed.stderr);
  assert.match(failed.stderr, /qemu-img commit -d '\S*update\.failed\.qcow2'/);
  assert.deepEqual(kept(), ['disk.qcow2', 'update.failed.qcow2']);
  for (const args of [['update', 't1', '--', 'true'], ['run', 't1', '--boot', '1', '--', 'true']]) {
    const refused = await start(f.env, args).done;
    assert.equal(refused.code, 1, refused.stderr);
    assert.match(refused.stderr, /t1 は使えません/);
  }
  assert.deepEqual(kept(), ['disk.qcow2', 'update.failed.qcow2']);
});

test('ホストのコマンドからは、自分の run が起動した VM だけを操作できる', { skip, timeout: 30000 }, async (t) => {
  const f = fixture(t);
  const own = await start(f.env, ['run', 't1', '--boot', '1', '--', 'bash', '-c', '"$VM_SH" ssh "$VM_NAME" true']).done;
  assert.equal(own.code, 0, own.stderr);
  // 見込みを過ぎて、同じ名前の VM を次の流し手が起動し直した形にする
  const other = await start(f.env, ['run', 't1', '--boot', '1', '--', 'bash', '-c', 'VM_RUN_PID=1 "$VM_SH" ssh "$VM_NAME" true']).done;
  assert.equal(other.code, 1, other.stderr);
  assert.match(other.stderr, /この run の t1 は動いていません/);
});

// screenshot-window.py は vm.sh から呼ぶが、Python だけで動くので macOS でも流す。QMP の偽物は Unix ドメインソケットで、
// Windows の node はパスに listen できない (EACCES) ため、Windows では流さない
test('窓だけの画像は、拡張の返す枠を画像と stage の幅の比で広げて切り抜く', { skip: process.platform === 'win32' && 'QMP の偽物の Unix ドメインソケットを Windows では開けない' }, async (t) => {
  const net = require('node:net'), zlib = require('node:zlib');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-checks-window-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // 4x2 の画面。画素 (x, y) の色を [x, y, 9] にする
  const width = 4, height = 2, pixels = [];
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) pixels.push(x, y, 9);
  const ppm = Buffer.concat([Buffer.from(`P6\n${width} ${height}\n255\n`), Buffer.from(pixels)]);
  const sock = path.join(root, 'qmp.sock');
  const server = net.createServer((c) => {
    c.write('{"QMP": {}}\n');
    let buf = '';
    c.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const cmd = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
        if (cmd.execute === 'screendump') fs.writeFileSync(cmd.arguments.filename, ppm);
        c.write('{"event": "X"}\n{"return": {}}\n');
      }
    });
  });
  await new Promise((resolve) => server.listen(sock, resolve));
  t.after(() => server.close());
  const win = (title, frame, focus) => ({ title, wmClass: 'org.example.App', appId: '', pid: 1, type: 0, focus, minimized: false, onActiveWorkspace: true, frame });
  const reply = (windows) => JSON.stringify({ type: 's', data: [JSON.stringify({ stage: [2, 1], windows })] });
  const run = (match, windows) => new Promise((resolve) => {
    const child = spawn('python3', [path.join(__dirname, 'screenshot-window.py'), sock, path.join(root, 'out.png'), match, reply(windows)]);
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => resolve({ code, stderr }));
  });
  const ok = await run('メモ', [win('メモ.txt', [1, 0, 1, 1], true)]);
  assert.equal(ok.code, 0, ok.stderr);
  const png = fs.readFileSync(path.join(root, 'out.png'));
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20), png[24], png[25]], [2, 2, 8, 2]);
  const raw = zlib.inflateSync(png.subarray(41, 41 + png.readUInt32BE(33)));
  assert.deepEqual([...raw], [0, 2, 0, 9, 3, 0, 9, 0, 2, 1, 9, 3, 1, 9]);
  const twice = await run('org.example.App', [win('a', [0, 0, 1, 1], false), win('b', [1, 0, 1, 1], true)]);
  assert.equal(twice.code, 1);
  assert.match(twice.stderr, /2つ以上/);
  const focused = await run('@focused', [win('a', [0, 0, 1, 1], false), win('b', [1, 0, 1, 1], true)]);
  assert.equal(focused.code, 0, focused.stderr);
});
