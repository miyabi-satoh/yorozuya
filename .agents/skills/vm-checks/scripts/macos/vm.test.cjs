// node --test scripts/macos/vm.test.cjs
// tart を偽物に置き換えて、macOS の流し手の鍵・複製・後片付けを見る。偽物の exec は VM の中のコマンドを
// ホストで動かさない (stage-macos.sh の defaults の書き込みがホストに当たらないように)
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const script = path.join(__dirname, 'vm.sh');
// vm.sh は macOS のホストで tart を動かす流し手で、ホストの stat -f %z など BSD のコマンドを使うため、ほかの OS では流さない
const skip = process.platform !== 'darwin' && 'macOS の流し手は macOS のホストでだけ動く';

const FAKE_TART = `#!/usr/bin/env bash
vms="$FAKE_TART_HOME/vms"
printf '%s\\n' "$*" >> "$FAKE_TART_HOME/calls"
cmd=$1; shift
case "$cmd" in
  --version) echo 2.0.0;;
  get)
    [[ -d "$vms/$1" ]] || exit 1
    if [[ -f "$vms/$1/state" ]]; then echo '"State" : "suspended"'; else echo '"State" : "stopped"'; fi;;
  list) ls "$vms";;
  clone) [[ ! -e "$vms/$2" ]] || exit 1; cp -R "$vms/$1" "$vms/$2" 2>/dev/null || mkdir -p "$vms/$2";;
  set) [[ -d "$vms/$1" ]];;
  rename) mv "$vms/$1" "$vms/$2";;
  delete) [[ ! -f "$vms/$1/running" ]] || { echo running >&2; exit 1; }; rm -rf "$vms/$1";;
  stop) [[ -f "$vms/$1/running" ]] && kill "$(cat "$vms/$1/running")"; exit 0;;
  suspend) touch "$vms/$1/state"; kill "$(cat "$vms/$1/running")";;
  ip)
    # 見込みを過ぎて鍵を刈られた形にする。流し手は、これを呼んだシェルか、その親
    if [[ -n "\${FAKE_LOSE_LOCK:-}" ]]; then for pid in "$PPID" $(ps -o ppid= -p "$PPID"); do node "$FAKE_LOSE_LOCK" release --pid "$pid" >/dev/null; done; exit 1; fi
    echo 127.0.0.1;;
  run)
    name=\${@: -1}
    if [[ -f "$vms/$name/state" ]]; then
      [[ ! -e "$FAKE_TART_HOME/no-restore" ]] || { cat "$FAKE_TART_HOME/no-restore" >&2; exit 1; }
      rm "$vms/$name/state"
    fi
    trap 'rm -f "$vms/$name/running"; exit 0' TERM
    printf '%s\\n' "$$" > "$vms/$name/running"
    while :; do sleep 0.1; done;;
  exec)
    [[ "$1" == -i ]] && shift
    name=$1; shift
    # 起動を確かめる最初の true は、run の偽物が立ち上がるまで待って答える（答えないと、vm.sh が次に見るまで1秒空く）
    if [[ "$*" == true ]]; then for ((i = 0; i < 100; i++)); do [[ -f "$vms/$name/running" ]] && break; sleep 0.02; done; fi
    [[ -f "$vms/$name/running" ]] || exit 1
    # frozen があれば、書いてある正規表現（空なら画面を使うものすべて）に当たる呼び出しは戻らない
    if [[ -e "$FAKE_TART_HOME/frozen" ]]; then
      pattern=$(cat "$FAKE_TART_HOME/frozen")
      if [[ "$*" =~ \${pattern:-screencapture|osascript|^bash } ]]; then exec sleep 60; fi
    fi
    case "$*" in
      'screencapture '*' -v '*) sleep 4;;
      'osascript -l JavaScript - '*) cat >> "$FAKE_TART_HOME/desktop";;
      *shutdown*) kill "$(cat "$vms/$name/running")";;
      'mktemp '*) echo /tmp/vm-checks-capture.x;;
      'stat -f %z '*) echo 3;;
      'dd if='*) printf 'PNG';;
      'bash -s')
        # 壁紙を確かめるスクリプト。引数を取らないのはこれだけ。no-wallpaper があれば、書いてある名前の VM では戻らない
        cat >/dev/null
        if [[ -e "$FAKE_TART_HOME/no-wallpaper" && "$name" == *"$(cat "$FAKE_TART_HOME/no-wallpaper")"* ]]; then echo '壁紙が描かれません' >&2; exit 1; fi;;
      'bash -s'*) cat >/dev/null; echo staged;;
      true) ;;
      'sudo date '*) [[ ! -e "$FAKE_TART_HOME/no-clock" ]];;
      *) echo "exec: $*" >> "$FAKE_TART_HOME/exec";;
    esac;;
  *) exit 2;;
esac
`;

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-checks-mac-'));
  const bin = path.join(root, 'bin');
  fs.mkdirSync(path.join(root, 'vms', 'm27'), { recursive: true });
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'tart'), FAKE_TART, { mode: 0o755 });
  fs.mkdirSync(path.join(root, '.claude'));
  // 起動済みの状態が使えるかを決める、元の VM のファイル
  const disk = path.join(root, '.tart', 'vms', 'm27', 'disk.img');
  fs.mkdirSync(path.dirname(disk), { recursive: true });
  fs.writeFileSync(disk, 'disk');
  fs.writeFileSync(path.join(path.dirname(disk), 'config.json'), '{}');
  const env = { ...process.env, HOME: root, PATH: `${bin}:${process.env.PATH}`, FAKE_TART_HOME: root,
    XDG_STATE_HOME: path.join(root, 'state'), VM_CHECKS_SETTLE: '0', VM_CHECKS_WARM_SETTLE: '0', HEAVY_QUEUE_ID: '',
    HEAVY_QUEUE_DISK_GB: '100' };
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, env, disk, calls: () => fs.readFileSync(path.join(root, 'calls'), 'utf8'), vms: () => fs.readdirSync(path.join(root, 'vms')).sort() };
}
function start(env, args) {
  const child = spawn(script, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', (v) => { stdout += v; });
  child.stderr.on('data', (v) => { stderr += v; });
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}
// 起動済みの状態を作る
async function warm(f) {
  const result = await start(f.env, ['warm', 'm27']);
  assert.equal(result.code, 0, result.stderr);
}
const NO_DISK = { HEAVY_QUEUE_DISK_GB: '1' };
const queued = (root) => JSON.parse(fs.readFileSync(path.join(root, '.claude', 'locks', 'heavy-queue.json'), 'utf8')).jobs;
const lockState = (env) => JSON.parse(spawnSync(script, ['status'], { env, encoding: 'utf8' }).stdout).slots[0].state;

test('終了コードを返し、複製を消して鍵を外す', { skip }, async (t) => {
  const f = fixture(t), out = path.join(f.root, 'out'), marker = path.join(f.root, 'marker');
  const result = await start(f.env, ['run', 'm27', '--out', out, '--', 'sh', '-c',
    'echo "$VM_NAME $VM_TART_NAME" > "$1"; "$VM_SH" exec "$VM_NAME" true || exit 9; "$VM_SH" screenshot "$VM_NAME" "$VM_OUT_DIR/a.png" || exit 8; exit 7', 'sh', marker]);
  assert.equal(result.code, 7, result.stderr);
  assert.match(result.stderr, /^VM の準備にかかった時間: 複製 \d+秒・起動 \d+秒・落ち着くまでの待ち \d+秒・画面の片付け \d+秒$/m);
  assert.match(fs.readFileSync(marker, 'utf8'), /^m27 m27-run-\d+\n$/);
  assert.equal(fs.readFileSync(path.join(out, 'a.png'), 'utf8'), 'PNG');
  assert.equal(fs.readFileSync(path.join(out, 'end.png'), 'utf8'), 'PNG');
  assert.deepEqual(f.vms(), ['m27']);
  assert.equal(lockState(f.env), 'free');
});

test('重い処理の列に並び、ホストのコマンドに列の番号を渡し、終われば列から外れる', { skip }, async (t) => {
  const f = fixture(t), seen = path.join(f.root, 'seen');
  const result = await start(f.env, ['run', 'm27', '--out', path.join(f.root, 'out'), '--', 'sh', '-c', 'echo "$HEAVY_QUEUE_ID" > "$1"; cat "$HOME/.claude/locks/heavy-queue.json" >> "$1"', 'sh', seen]);
  assert.equal(result.code, 0, result.stderr);
  const [id, list] = fs.readFileSync(seen, 'utf8').trim().split('\n');
  const [job] = JSON.parse(list).jobs;
  assert.equal(job.id, id);
  assert.equal(job.state, 'running');
  assert.equal(job.vm, true);
  assert.deepEqual(queued(f.root), []);
});

test('launchd が起動した VM の本体の優先度を、流し手と同じところまで下げる', { skip: skip || (os.getPriority() >= 10 && '列の中では、始めから優先度が下がっている') }, async (t) => {
  const f = fixture(t), asked = path.join(f.root, 'asked');
  const body = spawn('sleep', ['60'], { stdio: 'ignore' });
  t.after(() => body.kill());
  fs.writeFileSync(path.join(f.root, 'bin', 'lsof'), `#!/bin/sh\necho "$2" > '${asked}'\necho ${body.pid}\n`, { mode: 0o755 });
  const result = await start(f.env, ['run', 'm27', '--out', path.join(f.root, 'out'), '--', 'true']);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(os.getPriority(body.pid), 10);
  assert.match(fs.readFileSync(asked, 'utf8'), /\/\.tart\/vms\/m27-run-\d+\/disk\.img$/m);
});

test('前の回が残した複製を消してから流す', { skip }, async (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.root, 'vms', 'm27-run-1'));
  fs.mkdirSync(path.join(f.root, 'vms', 'm27-warm-part'));
  fs.mkdirSync(path.join(f.root, 'vms', 'other-run-1'));
  fs.mkdirSync(path.join(f.root, 'vms', 'm27-run-book'));
  const result = await start(f.env, ['run', 'm27', '--out', path.join(f.root, 'out'), '--', 'true']);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(f.vms(), ['m27', 'm27-run-book', 'other-run-1']);
});

test('ディスクの空きが足りず番が来なければ 3 で終わり、複製と鍵を残さない', { skip }, async (t) => {
  const f = fixture(t);
  const result = await start({ ...f.env, ...NO_DISK }, ['run', 'm27', '--wait', '0', '--out', path.join(f.root, 'out'), '--', 'true']);
  assert.equal(result.code, 3, result.stderr);
  assert.match(result.stderr, /ディスクの空きが/);
  assert.match(result.stderr, /番が来ませんでした/);
  assert.deepEqual(f.vms(), ['m27']);
  assert.equal(lockState(f.env), 'free');
});

test('撮影の VM が無ければ --staging は断る。stage で作ると使える', { skip }, async (t) => {
  const f = fixture(t), out = path.join(f.root, 'out');
  let result = await start(f.env, ['run', 'm27', '--staging', '--out', out, '--', 'true']);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /vm\.sh stage m27/);
  result = await start(f.env, ['stage', 'm27']);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(f.vms(), ['m27', 'm27-staging']);
  assert.match(f.calls(), /^set m27-staging-part --display 2880x1800px@144 --no-display-refit$/m);
  result = await start(f.env, ['run', 'm27', '--staging', '--out', out, '--', 'true']);
  assert.equal(result.code, 0, result.stderr);
  assert.match(f.calls(), /^clone m27-staging m27-run-\d+$/m);
  assert.equal(lockState(f.env), 'free');
});

test('ホストのコマンドを止めると、VM を止めて複製を消す', { skip }, async (t) => {
  const f = fixture(t);
  const child = spawn(script, ['run', 'm27', '--out', path.join(f.root, 'out'), '--', 'sleep', '30'], { env: f.env, stdio: 'ignore' });
  const running = path.join(f.root, 'vms');
  const end = Date.now() + 10000;
  while (!fs.readdirSync(running).some((n) => n.startsWith('m27-run-') && fs.existsSync(path.join(running, n, 'running')))) {
    if (Date.now() > end) throw new Error('起動しませんでした');
    await new Promise((r) => setTimeout(r, 50));
  }
  const code = await new Promise((resolve) => { child.on('close', resolve); child.kill('SIGTERM'); });
  assert.equal(code, 143);
  assert.deepEqual(f.vms(), ['m27']);
  assert.equal(lockState(f.env), 'free');
});

test('ホストのコマンドからは、自分の run が起動した VM だけを操作できる', { skip }, async (t) => {
  const f = fixture(t);
  const run = (command) => start(f.env, ['run', 'm27', '--out', path.join(f.root, 'out'), '--', 'bash', '-c', command]);
  const own = await run('"$VM_SH" exec "$VM_NAME" true');
  assert.equal(own.code, 0, own.stderr);
  // 見込みを過ぎて、同じ名前の VM を次の流し手が起動し直した形にする
  const other = await run('VM_RUN_PID=1 "$VM_SH" exec "$VM_NAME" true');
  assert.equal(other.code, 1, other.stderr);
  assert.match(other.stderr, /m27 の run は動いていません/);
});

test('create が途中で終わると、作りかけの VM を消す', { skip }, async (t) => {
  const f = fixture(t);
  const result = await start({ ...f.env, ...NO_DISK }, ['create', 'm26', '--image', 'example/image:1', '--wait', '0']);
  assert.equal(result.code, 3, result.stderr);
  assert.deepEqual(f.vms(), ['m27']);
  assert.equal(lockState(f.env), 'free');
});

test('create が途中で鍵を失っても、作りかけの VM を止めて消す', { skip, timeout: 30000 }, async (t) => {
  const f = fixture(t);
  const result = await start({ ...f.env, FAKE_LOSE_LOCK: path.join(__dirname, '..', 'vm-lock.cjs') }, ['create', 'm26', '--image', 'example/image:1']);
  assert.equal(result.code, 1, result.stderr);
  assert.match(result.stderr, /鍵がほかの流し手に移った/);
  assert.deepEqual(f.vms(), ['m27']);
});

test('stage をやり直すと、前の撮影の VM を新しいものに替える', { skip }, async (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.root, 'vms', 'm27-staging'));
  fs.writeFileSync(path.join(f.root, 'vms', 'm27-staging', 'old'), '');
  const result = await start(f.env, ['stage', 'm27']);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(f.vms(), ['m27', 'm27-staging']);
  assert.equal(fs.existsSync(path.join(f.root, 'vms', 'm27-staging', 'old')), false);
});

test('warm で起動済みの状態を作ると、run はその複製を再開し、時計を合わせる。撮影の VM では使わない', { skip }, async (t) => {
  const f = fixture(t), run = ['run', 'm27', '--out', path.join(f.root, 'out')];
  await warm(f);
  assert.deepEqual(f.vms(), ['m27', 'm27-warm']);
  assert.match(f.calls(), /^run --suspendable --no-graphics --no-audio --no-clipboard m27-warm-part$/m);
  let result = await start(f.env, [...run, '--', 'true']);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /^VM の準備にかかった時間: 再開 \d+秒・画面の片付け \d+秒$/m);
  assert.match(f.calls(), /^clone m27-warm m27-run-\d+$/m);
  assert.match(f.calls(), /^exec m27-run-\d+ sudo date -u \d{12}\.\d{2}$/m);
  assert.deepEqual(f.vms(), ['m27', 'm27-warm'], '再開した複製だけを消し、起動済みの状態は残す');
  result = await start(f.env, ['stage', 'm27']);
  assert.equal(result.code, 0, result.stderr);
  result = await start(f.env, [...run, '--staging', '--', 'true']);
  assert.equal(result.code, 0, result.stderr);
  assert.match(f.calls(), /^clone m27-staging m27-run-\d+$/m);
  assert.equal(lockState(f.env), 'free');
});

test('起動済みの状態を作った後に元の VM が変わっていれば、使わずに初めから起動し、作成し直し方を伝える', { skip }, async (t) => {
  const f = fixture(t);
  await warm(f);
  fs.writeFileSync(f.disk, 'changed disk');
  let result = await start(f.env, ['run', 'm27', '--out', path.join(f.root, 'out'), '--', 'true']);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /vm\.sh warm m27/);
  assert.match(result.stderr, /準備にかかった時間: 複製 /);
  assert.match(f.calls(), /^clone m27 m27-run-\d+$/m);
  assert.doesNotMatch(f.calls(), /^clone m27-warm /m);
  // 作成し直すと、前の状態と入れ替わり、また再開する
  fs.writeFileSync(path.join(f.root, 'vms', 'm27-warm', 'old'), '');
  await warm(f);
  assert.deepEqual(f.vms(), ['m27', 'm27-warm']);
  assert.equal(fs.existsSync(path.join(f.root, 'vms', 'm27-warm', 'old')), false);
  result = await start(f.env, ['run', 'm27', '--out', path.join(f.root, 'out'), '--', 'true']);
  assert.equal(result.code, 0, result.stderr);
  assert.match(f.calls(), /^clone m27-warm m27-run-\d+$/m);
});

test('画面が止まった状態は保存しない。再開した VM の画面が止まっていれば 124 で終わり、次の回は初めから起動する', { skip }, async (t) => {
  const f = fixture(t), frozen = path.join(f.root, 'frozen'), hung = { ...f.env, VM_CHECKS_CALL_LIMIT: '1' };
  const run = ['run', 'm27', '--out', path.join(f.root, 'out'), '--', 'true'];
  // デスクトップが落ち着くのを待つ間に、画面が止まる
  fs.writeFileSync(path.join(f.root, 'bin', 'sleep'), `#!/bin/sh
[ "$1" != 0.25 ] || echo screencapture > "$FAKE_TART_HOME/frozen"
exec /bin/sleep "$@"
`, { mode: 0o755 });
  let result = await start({ ...hung, VM_CHECKS_WARM_SETTLE: '0.25' }, ['warm', 'm27']);
  assert.equal(result.code, 124, result.stderr);
  assert.deepEqual(f.vms(), ['m27']);
  fs.rmSync(frozen);
  await warm(f);
  fs.writeFileSync(frozen, '');
  result = await start(hung, run);
  assert.equal(result.code, 124, result.stderr);
  assert.match(f.calls(), /^clone m27-warm m27-run-\d+$/m);
  assert.match(result.stderr, /次から使いません。vm\.sh warm m27/);
  fs.rmSync(frozen);
  result = await start(f.env, run);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stderr, /準備にかかった時間: 複製 /);
  assert.deepEqual(f.vms(), ['m27', 'm27-warm']);
  assert.equal(lockState(f.env), 'free');
});

test('起動済みの状態から再開できなければ、初めから起動して流し、次の回は再開を試さない', { skip }, async (t) => {
  const f = fixture(t), out = path.join(f.root, 'out');
  await warm(f);
  fs.writeFileSync(path.join(f.root, 'no-restore'), 'failed to restore\n');
  for (let i = 0; i < 2; i++) {
    const result = await start(f.env, ['run', 'm27', '--out', out, '--', 'sh', '-c', 'exit 7']);
    assert.equal(result.code, 7, result.stderr);
  }
  assert.match(fs.readFileSync(path.join(out, 'tart-warm.log'), 'utf8'), /failed to restore/);
  assert.equal(f.calls().match(/^clone m27-warm /gm).length, 1);
  assert.equal(f.calls().match(/^clone m27 m27-run-/gm).length, 2);
  assert.deepEqual(f.vms(), ['m27', 'm27-warm']);
  assert.equal(lockState(f.env), 'free');
});

test('ホストの画面のロック中で鍵を使えず再開できなければ、初めから起動して流し、使えるようになった回は再開する', { skip }, async (t) => {
  const f = fixture(t), out = path.join(f.root, 'out'), blocked = path.join(f.root, 'no-restore');
  const run = () => start(f.env, ['run', 'm27', '--out', out, '--', 'sh', '-c', 'exit 7']);
  await warm(f);
  // 実際に出た tart run の出力
  fs.writeFileSync(blocked, 'restoring VM state from a snapshot...\nError Domain=VZErrorDomain Code=12 "The virtual machine failed to restore with error “permission denied”." UserInfo={}\n');
  let result = await run();
  assert.equal(result.code, 7, result.stderr);
  assert.match(result.stderr, /ロックが解けた後の回は再開します/);
  assert.match(result.stderr, /準備にかかった時間: 再開の失敗 \d+秒・複製 /);
  fs.rmSync(blocked);
  result = await run();
  assert.equal(result.code, 7, result.stderr);
  assert.match(result.stderr, /準備にかかった時間: 再開 /);
  assert.deepEqual(f.vms(), ['m27', 'm27-warm']);
  assert.equal(lockState(f.env), 'free');
});

test('再開した VM の時計を合わせられなければ、その VM を止めて、初めから起動する', { skip }, async (t) => {
  const f = fixture(t);
  await warm(f);
  fs.writeFileSync(path.join(f.root, 'no-clock'), '');
  let result = await start(f.env, ['run', 'm27', '--out', path.join(f.root, 'out'), '--', 'sh', '-c', '"$VM_SH" exec "$VM_NAME" true && exit 7']);
  assert.equal(result.code, 7, result.stderr);
  assert.match(result.stderr, /準備にかかった時間: 再開の失敗 \d+秒・複製 /);
  assert.match(f.calls(), /^clone m27 m27-run-\d+$/m);
  assert.deepEqual(f.vms(), ['m27', 'm27-warm']);
  assert.equal(lockState(f.env), 'free');
});

test('再開した VM の壁紙が戻らなければ、初めから起動して流し、起動済みの状態は残す。壁紙の無い状態は保存しない', { skip }, async (t) => {
  const f = fixture(t), out = path.join(f.root, 'out'), blank = path.join(f.root, 'no-wallpaper');
  const run = () => start(f.env, ['run', 'm27', '--out', out, '--', 'sh', '-c', '"$VM_SH" exec "$VM_NAME" true && exit 7']);
  fs.writeFileSync(blank, '-warm-part');
  let result = await start(f.env, ['warm', 'm27']);
  assert.equal(result.code, 1, result.stderr);
  assert.deepEqual(f.vms(), ['m27']);
  fs.rmSync(blank);
  await warm(f);
  // 壁紙を見るのは、再開した回だけ (初めから起動した後にも見るなら、下の回は 7 で終わらない)
  fs.writeFileSync(blank, '-run-');
  result = await run();
  assert.equal(result.code, 7, result.stderr);
  assert.match(result.stderr, /壁紙が戻らないので、初めから起動します/);
  assert.match(result.stderr, /準備にかかった時間: 再開 \d+秒・再開の失敗 \d+秒・複製 /);
  assert.ok(fs.existsSync(path.join(out, 'tart-warm.log')));
  fs.rmSync(blank);
  result = await run();
  assert.equal(result.code, 7, result.stderr);
  assert.match(result.stderr, /準備にかかった時間: 再開 \d+秒・画面の片付け /);
  assert.deepEqual(f.vms(), ['m27', 'm27-warm']);
  assert.equal(lockState(f.env), 'free');
});

test('--cold は、起動済みの状態があっても初めから起動し、その状態は残す', { skip }, async (t) => {
  const f = fixture(t), run = ['run', 'm27', '--out', path.join(f.root, 'out')];
  await warm(f);
  let result = await start(f.env, [...run, '--cold', '--', 'true']);
  assert.equal(result.code, 0, result.stderr);
  assert.doesNotMatch(f.calls(), /^clone m27-warm /m);
  result = await start(f.env, [...run, '--', 'true']);
  assert.equal(result.code, 0, result.stderr);
  assert.match(f.calls(), /^clone m27-warm m27-run-\d+$/m);
});

test('prepare は、選んだ項目だけを VM の中で整える', { skip }, async (t) => {
  const f = fixture(t), out = path.join(f.root, 'out');
  // 1回の起動で、選んだ項目・項目なし・知らない項目を順に渡し、終了コードを1行ずつ残す。
  const codes = path.join(f.root, 'codes');
  const result = await start(f.env, ['run', 'm27', '--out', out, '--', 'sh', '-c',
    'for args in "--japanese --no-notifications" "" --unknown; do "$VM_SH" prepare "$VM_NAME" $args; echo "$args=$?" >> "$1"; done', 'sh', codes]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(fs.readFileSync(codes, 'utf8'), '--japanese --no-notifications=0\n=2\n--unknown=2\n', result.stderr);
  const prepared = f.calls().match(/^exec -i m27-run-\d+ bash -s.*$/gm);
  assert.equal(prepared.length, 1, '断った分は VM に送らない');
  assert.match(prepared[0], / bash -s -- japanese no-notifications$/);
});

// 上限は、戻らないと決まっている呼び出しにだけ短く渡す。流し手の側は、混んだマシンで偽物の tart が遅れても過ぎない長さにする
test('画面が止まると、撮影は上限で 124 を返し、流し手は VM と鍵を片付けて終わる', { skip }, async (t) => {
  const f = fixture(t), out = path.join(f.root, 'out'), codes = path.join(f.root, 'codes');
  const result = await start({ ...f.env, VM_CHECKS_CALL_LIMIT: '10' }, ['run', 'm27', '--out', out, '--', 'sh', '-c',
    `touch "$FAKE_TART_HOME/frozen"; export VM_CHECKS_CALL_LIMIT=1
    "$VM_SH" screenshot "$VM_NAME" "$VM_OUT_DIR/a.png"; echo "screenshot=$?" >> "$1"
    "$VM_SH" screenshot "$VM_NAME" "$VM_OUT_DIR/a.png" --window App; echo "window=$?" >> "$1"
    "$VM_SH" record "$VM_NAME" "$VM_OUT_DIR/a.mov" --seconds 1; echo "record=$?" >> "$1"
    "$VM_SH" prepare "$VM_NAME" --japanese; echo "prepare=$?" >> "$1"
    exit 7`, 'sh', codes]);
  assert.equal(result.code, 7, result.stderr);
  assert.equal(fs.readFileSync(codes, 'utf8'), 'screenshot=124\nwindow=124\nrecord=124\nprepare=124\n', result.stderr);
  assert.match(result.stderr, /画面の撮影 \(screencapture\) が時間内に戻りません/);
  assert.match(result.stderr, /窓の一覧の問い合わせ が時間内に戻りません/);
  assert.match(result.stderr, /終了時の画面を撮れませんでした/);
  assert.deepEqual(f.vms(), ['m27']);
  assert.equal(lockState(f.env), 'free');
});

test('起動の直後に画面が止まっていれば、ホストのコマンドを流さずに 124 で終わる', { skip }, async (t) => {
  const f = fixture(t), marker = path.join(f.root, 'marker');
  fs.writeFileSync(path.join(f.root, 'frozen'), '');
  const result = await start({ ...f.env, VM_CHECKS_CALL_LIMIT: '1' }, ['run', 'm27', '--out', path.join(f.root, 'out'), '--', 'touch', marker]);
  assert.equal(result.code, 124, result.stderr);
  assert.match(result.stderr, /起動の直後の撮影 \(screencapture\) が時間内に戻りません/);
  assert.equal(fs.existsSync(marker), false);
  assert.deepEqual(f.vms(), ['m27']);
  assert.equal(lockState(f.env), 'free');
});

test('起動の直後の撮影が戻っても、画面の操作が戻らなければ、ホストのコマンドを流さずに 124 で終わる', { skip }, async (t) => {
  const f = fixture(t), marker = path.join(f.root, 'marker');
  fs.writeFileSync(path.join(f.root, 'frozen'), 'allow-capture$');
  // 撮影は戻るので、混んだマシンで過ぎない長さにする
  const result = await start({ ...f.env, VM_CHECKS_CALL_LIMIT: '5' }, ['run', 'm27', '--out', path.join(f.root, 'out'), '--', 'touch', marker]);
  assert.equal(result.code, 124, result.stderr);
  assert.match(result.stderr, /画面の操作 \(desktop\.js allow-capture\) が時間内に戻りません/);
  assert.equal(fs.existsSync(marker), false);
  assert.deepEqual(f.vms(), ['m27']);
  assert.equal(lockState(f.env), 'free');
});

test('録画の上限には、録る秒数を足す', { skip }, async (t) => {
  const f = fixture(t), out = path.join(f.root, 'out');
  // 偽物の録画は 4 秒かかる。上限の 1 秒だけなら過ぎ、録る 10 秒を足せば収まる
  const result = await start(f.env, ['run', 'm27', '--out', out, '--', 'sh', '-c',
    'VM_CHECKS_CALL_LIMIT=1 "$VM_SH" record "$VM_NAME" "$VM_OUT_DIR/a.mov" --seconds 10']);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(fs.readFileSync(path.join(out, 'a.mov'), 'utf8'), 'PNG');
});

test('画面を片付ける desktop.js を、上限を付けても VM に送る', { skip }, async (t) => {
  const f = fixture(t);
  const result = await start(f.env, ['run', 'm27', '--out', path.join(f.root, 'out'), '--', 'true']);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(fs.readFileSync(path.join(f.root, 'desktop'), 'utf8'), fs.readFileSync(path.join(__dirname, 'desktop.js'), 'utf8'));
});

test('無いフォルダへの画面写真は断る', { skip }, async (t) => {
  const f = fixture(t), out = path.join(f.root, 'out');
  const result = await start(f.env, ['run', 'm27', '--out', out, '--', 'sh', '-c', '"$VM_SH" screenshot "$VM_NAME" "$VM_OUT_DIR/none/a.png"']);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /フォルダがありません/);
});

test('流し手が複製と撮影の VM に使う名前は断る', { skip }, async (t) => {
  const f = fixture(t);
  for (const name of ['m27-run-5', 'm27-staging', 'm27-staging-old', 'm27-warm', 'm27-warm-part']) {
    const result = await start(f.env, ['create', name, '--image', 'example/image:1']);
    assert.equal(result.code, 2, result.stderr);
  }
  assert.deepEqual(f.vms(), ['m27']);
});
