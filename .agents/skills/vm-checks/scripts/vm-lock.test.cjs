// node --test scripts/vm-lock.test.cjs
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

// 重い処理の列は、資源を測らずに試し、並んだ処理の中で試しても、外の枠を引き継がない。
process.env.HEAVY_QUEUE_DISK_GB = '100';
delete process.env.HEAVY_QUEUE_ID;

const queue = require('../../heavy-task/scripts/heavy-queue.cjs');
const vmLock = require('./vm-lock.cjs');

const CLI = path.join(__dirname, 'vm-lock.cjs');

function home(config) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-lock-'));
  fs.mkdirSync(path.join(dir, '.claude', 'sessions'), { recursive: true });
  if (config !== undefined) fs.writeFileSync(path.join(dir, '.claude', 'vm-checks.json'), JSON.stringify(config));
  return dir;
}

async function deadPid() {
  const child = spawn(process.execPath, ['-e', '']);
  const pid = child.pid;
  await new Promise((resolve) => child.on('exit', resolve));
  return pid;
}

// 待たずに答えを出させる（時計を進めず、待ちは 0 分）。止める VM は記録するだけにする。
function opts(dir, extra = {}) {
  const stopped = [];
  return { stopped, home: dir, root: '/p/a', kind: 'hyperv', wait: 0, stopVm: (meta) => (stopped.push(meta), true), ...extra };
}

test('枠の数は --max、設定の max、1 の順に決まる', () => {
  assert.equal(vmLock.maxSlots({ home: home() }), 1);
  assert.equal(vmLock.maxSlots({ home: home({ max: 2 }) }), 2);
  assert.equal(vmLock.maxSlots({ home: home({ max: 0 }) }), 1, '正の整数でなければ既定');
  assert.equal(vmLock.maxSlots({ home: home({ max: 2 }), max: 3 }), 3);
});

test('枠が1つなら、ほかの VM は空くまで取れず、待ちを過ぎると ok: false', () => {
  const dir = home();
  const first = vmLock.acquire(opts(dir, { vm: 'win10', pid: process.pid }));
  assert.equal(first.ok, true);
  assert.equal(first.slot, 'vm-1');
  assert.equal(first.lock.process, process.pid);
  assert.deepEqual(first.lock.meta, { vm: 'win10', kind: 'hyperv', runner: process.pid, ...(process.env.CLAUDE_CODE_SESSION_ID ? { claudeSession: process.env.CLAUDE_CODE_SESSION_ID } : {}) });
  const second = vmLock.acquire(opts(dir, { vm: 'win11', pid: process.ppid }));
  assert.equal(second.ok, false);
  assert.equal(second.heldBy[0].meta.vm, 'win10');
});

test('待つ間は知らせを出して測り直し、空いたら取る', () => {
  const dir = home();
  vmLock.acquire(opts(dir, { vm: 'win10', pid: process.pid }));
  let now = Date.now();
  let sleeps = 0;
  const waiting = opts(dir, {
    vm: 'win11',
    pid: process.ppid,
    wait: 1,
    clock: () => now,
    sleep: (ms) => {
      sleeps++;
      now += ms;
      vmLock.release({ home: dir, pid: process.pid });
    },
  });
  const result = vmLock.acquire(waiting);
  assert.equal(result.ok, true);
  assert.equal(sleeps, 1);
});

test('枠が2つなら別の VM は vm-2 を取るが、同じ VM は取れない', () => {
  const dir = home({ max: 2 });
  assert.equal(vmLock.acquire(opts(dir, { vm: 'a', pid: process.pid })).slot, 'vm-1');
  assert.equal(vmLock.acquire(opts(dir, { vm: 'a', pid: process.ppid })).ok, false);
  assert.equal(vmLock.acquire(opts(dir, { vm: 'b', pid: process.ppid })).slot, 'vm-2');
});

test('持ち主の落ちた鍵は、VM を止めてから外し、取り直す', async () => {
  const dir = home();
  const pid = await deadPid();
  vmLock.acquire(opts(dir, { vm: 'ubuntu', kind: 'qemu', pidfile: '/tmp/x.pid', pid }));
  const next = opts(dir, { vm: 'arch', pid: process.pid });
  const result = vmLock.acquire(next);
  assert.equal(result.ok, true);
  assert.equal(next.stopped.length, 1);
  assert.equal(next.stopped[0].vm, 'ubuntu');
  assert.equal(next.stopped[0].pidfile, path.resolve('/tmp/x.pid'));
  assert.equal(result.reaped[0].lock.meta.vm, 'ubuntu');
});

test('見込みを過ぎた鍵は、持ち主が生きていても固まったとみなして止める', () => {
  const dir = home();
  const start = Date.now();
  vmLock.acquire(opts(dir, { vm: 'ubuntu', pid: process.pid, minutes: 1, clock: () => start }));
  const later = opts(dir, { now: start + 2 * 60 * 1000 });
  const reaped = vmLock.reap(later);
  assert.equal(reaped.length, 1);
  assert.equal(later.stopped[0].vm, 'ubuntu');
  assert.equal(vmLock.status({ home: dir }).slots[0].state, 'free');
});

test('流し手が鍵を持つかは、見込みを過ぎても刈られるまでは true、刈られた後は false', () => {
  const dir = home();
  const start = Date.now();
  vmLock.acquire(opts(dir, { vm: 'ubuntu', pid: process.pid, minutes: 1, clock: () => start }));
  assert.equal(vmLock.holds({ home: dir, pid: process.pid, now: start + 2 * 60 * 1000 }).holds, true);
  assert.equal(vmLock.holds({ home: dir, pid: process.ppid }).holds, false);
  vmLock.reap(opts(dir, { now: start + 2 * 60 * 1000 }));
  assert.equal(vmLock.holds({ home: dir, pid: process.pid }).holds, false);
});

test('外せるのは自分の pid の鍵だけ', () => {
  const dir = home();
  vmLock.acquire(opts(dir, { vm: 'a', pid: process.pid }));
  assert.equal(vmLock.release({ home: dir, pid: process.ppid }).released, null);
  const mine = vmLock.release({ home: dir, pid: process.pid });
  assert.equal(mine.slot, 'vm-1');
  assert.equal(vmLock.status({ home: dir }).slots[0].state, 'free');
});

test('コマンド: 引数の誤りは 2、待っても空かなければ 3', () => {
  const dir = home();
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args, '--home', dir], { encoding: 'utf8' });
  assert.equal(run('acquire', '--vm', '../x', '--pid', '1', '--kind', 'hyperv').status, 2);
  assert.equal(run('acquire', '--vm', 'x', '--pid', '1', '--kind', 'qemu').status, 2, 'qemu には pidfile が要る');
  assert.equal(run('acquire', '--vm', 'x', '--pid', '1', '--kind', 'tart').status, 2, 'tart には pidfile が要る');
  assert.equal(run('acquire', '--vm', 'x', '--pid', '1', '--kind', 'vbox').status, 2);
  assert.equal(run('release').status, 2);
  assert.equal(run('acquire', '--vm', 'x', '--pid', '999999', '--kind', 'hyperv').status, 2, '生きていない pid は断る');
  const ok = run('acquire', '--vm', 'x', '--pid', String(process.pid), '--kind', 'hyperv', '--wait', '0');
  assert.equal(ok.status, 0);
  assert.equal(JSON.parse(ok.stdout).slot, 'vm-1');
  const busy = run('acquire', '--vm', 'y', '--pid', String(process.ppid), '--kind', 'hyperv', '--wait', '0');
  assert.equal(busy.status, 3);
  assert.equal(JSON.parse(busy.stdout).ok, false);
  assert.equal(JSON.parse(run('status').stdout).slots[0].lock.meta.vm, 'x');
});

test('止められなかった VM の枠は、片付け役の鍵が持ち、ほかの VM に渡さない', async () => {
  const dir = home();
  const pid = await deadPid();
  vmLock.acquire(opts(dir, { vm: 'ubuntu', pid }));
  const next = opts(dir, { vm: 'arch', pid: process.pid, stopVm: () => false });
  const result = vmLock.acquire(next);
  assert.equal(result.ok, false);
  const slot = vmLock.status({ home: dir }).slots[0];
  assert.equal(slot.state, 'held');
  assert.equal(slot.lock.meta.vm, 'ubuntu', '片付け役の鍵は、止める VM を持ったまま');
});

test('max を下げても、前の枠で動く VM を数え、落ちたら止める', async () => {
  const dir = home({ max: 2 });
  vmLock.acquire(opts(dir, { vm: 'a', pid: process.pid }));
  vmLock.acquire(opts(dir, { vm: 'b', pid: process.ppid }));
  fs.writeFileSync(path.join(dir, '.claude', 'vm-checks.json'), JSON.stringify({ max: 1 }));
  vmLock.release({ home: dir, pid: process.pid });
  assert.equal(vmLock.acquire(opts(dir, { vm: 'c', pid: process.pid })).ok, false, 'vm-2 の b が動いている間は、vm-1 が空いても max 1 を超えない');
  assert.deepEqual(vmLock.status({ home: dir }).slots.map((s) => s.slot), ['vm-1', 'vm-2']);
});

test('同じ流し手が取り直すと、自分の鍵を延ばす', () => {
  const dir = home();
  const first = vmLock.acquire(opts(dir, { vm: 'a', pid: process.pid, minutes: 10 }));
  const again = vmLock.acquire(opts(dir, { vm: 'a', pid: process.pid, minutes: 30 }));
  assert.equal(again.ok, true);
  assert.equal(again.slot, first.slot);
  assert.ok(again.lock.until > first.lock.until);
});

test('同じ流し手が別の VM の鍵を取ろうとすると断る', () => {
  const dir = home();
  vmLock.acquire(opts(dir, { vm: 'a', pid: process.pid }));
  assert.throws(() => vmLock.acquire(opts(dir, { vm: 'b', pid: process.pid })), /a の鍵を持っている/);
});

test('鍵に VM の無い自分の鍵は、別の VM でも延ばす', () => {
  const dir = home();
  require('../../machine-locks/scripts/locks.cjs').acquire('vm-1', { home: dir, root: '/p/a', session: `vm-run-${process.pid}`, what: 'old', ms: 60_000, processPid: process.pid });
  const result = vmLock.acquire(opts(dir, { vm: 'b', pid: process.pid }));
  assert.equal(result.ok, true);
  assert.equal(result.lock.meta.vm, 'b');
});

test('片付け役は、止める VM を鍵に書いてから止める', async () => {
  const dir = home();
  const pid = await deadPid();
  vmLock.acquire(opts(dir, { vm: 'ubuntu', pid }));
  const during = [];
  const next = opts(dir, { vm: 'arch', pid: process.pid, stopVm: (meta) => (during.push(vmLock.status({ home: dir }).slots[0].lock), true) });
  assert.equal(vmLock.acquire(next).ok, true);
  assert.equal(during[0].meta.vm, 'ubuntu');
  assert.match(during[0].session, /^vm-reap-/);
});

test('落ちた流し手の tart run は、名前を確かめてから止める', { skip: process.platform === 'win32' }, async () => {
  const dir = home();
  // tart の名前で動くプロセス（中身は sleep）と、名前の違うプロセス（pid の使い回しの代わり）
  const bin = path.join(dir, 'tart');
  fs.copyFileSync('/bin/sleep', bin);
  fs.chmodSync(bin, 0o755);
  const vm = spawn(bin, ['60']);
  const other = spawn('/bin/sleep', ['60']);
  try {
    const owner = await deadPid();
    const pidfile = path.join(dir, 'tart.pid');
    fs.writeFileSync(pidfile, `${other.pid}\n`);
    vmLock.acquire({ home: dir, root: '/p/a', wait: 0, vm: 'macos-27', kind: 'tart', pidfile, pid: owner });
    vmLock.reap({ home: dir, root: '/p/a' });
    assert.equal(other.exitCode, null, '名前が tart でないプロセスは止めない');
    fs.writeFileSync(pidfile, `${vm.pid}\n`);
    vmLock.acquire({ home: dir, root: '/p/a', wait: 0, vm: 'macos-27', kind: 'tart', pidfile, pid: owner });
    const exited = new Promise((resolve) => vm.on('exit', resolve));
    vmLock.reap({ home: dir, root: '/p/a' });
    await exited;
    assert.equal(vmLock.status({ home: dir, root: '/p/a' }).slots[0].state, 'free');
  } finally {
    vm.kill('SIGKILL');
    other.kill('SIGKILL');
  }
});

test('コマンド: 鍵を取る前に重い処理の列に並び、外すと列からも外れる', () => {
  const dir = home();
  const run = (env, ...args) => spawnSync(process.execPath, [CLI, ...args, '--home', dir], { encoding: 'utf8', env: { ...process.env, ...env } });
  const mine = ['--vm', 'x', '--pid', String(process.pid), '--kind', 'hyperv', '--wait', '0'];
  const taken = JSON.parse(run({}, 'acquire', ...mine).stdout);
  const [job] = queue.read({ home: dir });
  assert.equal(taken.ticket, job.id);
  assert.equal(job.vm, true);
  assert.equal(job.process, process.pid);
  run({}, 'release', '--pid', String(process.pid));
  assert.deepEqual(queue.read({ home: dir }), []);
  // 枠が埋まっていれば、鍵が空いていても始めない。
  fs.writeFileSync(path.join(dir, '.claude', 'heavy-queue.json'), JSON.stringify({ big: 1 }));
  const build = queue.join({ process: process.ppid, size: 'big', what: 'build' }, { home: dir });
  queue.start(build.id, { home: dir });
  const busy = run({}, 'acquire', ...mine);
  assert.equal(busy.status, 3);
  assert.match(busy.stderr, /大きい処理の枠/);
  assert.equal(queue.read({ home: dir }).length, 1);
  // もう並んだ処理の中なら、その枠で起動し、VM を使う処理として覚える。
  const nested = run({ HEAVY_QUEUE_ID: build.id }, 'acquire', ...mine);
  assert.equal(JSON.parse(nested.stdout).ticket, build.id);
  assert.equal(queue.read({ home: dir })[0].vm, true);
  assert.equal(queue.read({ home: dir })[0].vmStopped, false);
  // VM を使うと列が知らなかった処理は、ほかの VM の鍵を待つ間、枠を空けられる印にする。
  const other = queue.join({ process: process.ppid, size: 'big', what: 'check' }, { home: dir });
  queue.update(other.id, { state: 'running', started: Date.now() }, { home: dir });
  assert.equal(run({ HEAVY_QUEUE_ID: other.id }, 'acquire', '--vm', 'y', '--pid', String(process.ppid), '--kind', 'hyperv', '--wait', '0').status, 3);
  const waiting = queue.read({ home: dir }).find(({ id }) => id === other.id);
  assert.deepEqual([waiting.vm, waiting.vmStopped], [true, true]);
  queue.leave(other.id, { options: { home: dir } });
  run({ HEAVY_QUEUE_ID: build.id }, 'release', '--pid', String(process.pid));
  assert.equal(queue.read({ home: dir }).length, 1, '外の処理は残す');
  assert.equal(queue.read({ home: dir })[0].vmStopped, true, 'VM を止めたことを書く');
  assert.equal(queue.read({ home: dir })[0].vm, true, 'VM を使う処理であることは覚えたままにする');
  // 次の VM を起動しようとして、ほかの VM の鍵を待つ間も、止めた後の印のままにする。
  vmLock.acquire(opts(dir, { vm: 'z', kind: 'hyperv', pid: process.pid }));
  assert.equal(run({ HEAVY_QUEUE_ID: build.id }, 'acquire', '--vm', 'x', '--pid', String(process.ppid), '--kind', 'hyperv', '--wait', '0').status, 3);
  assert.equal(queue.read({ home: dir })[0].vmStopped, true);
});

test('コマンド: 見込みを過ぎて止めた VM の流し手は、列の枠も空ける', () => {
  const dir = home();
  const past = Date.now() - 10 * 60 * 1000;
  const direct = queue.join({ process: process.pid, size: 'big', vm: true, what: 'vm a' }, { home: dir });
  queue.start(direct.id, { home: dir });
  vmLock.acquire(opts(dir, { vm: 'a', kind: 'qemu', pidfile: path.join(dir, 'none.pid'), pid: process.pid, minutes: 1, clock: () => past }));
  const reap = () => JSON.parse(spawnSync(process.execPath, [CLI, 'reap', '--home', dir], { encoding: 'utf8' }).stdout).reaped.length;
  assert.equal(reap(), 1);
  assert.deepEqual(queue.read({ home: dir }), []);
  // もう並んだ処理の中で起動した VM なら、その処理の枠は残し、VM を使う印だけを外す。
  const outer = queue.join({ process: process.ppid, size: 'big', vm: true, what: 'check' }, { home: dir });
  queue.start(outer.id, { home: dir });
  vmLock.acquire(opts(dir, { vm: 'a', kind: 'qemu', pidfile: path.join(dir, 'none.pid'), pid: process.pid, ticket: outer.id, minutes: 1, clock: () => past }));
  assert.equal(reap(), 1);
  assert.equal(queue.read({ home: dir })[0].vm, false);
  // 一度止め損ねて片付け役が鍵を引き継いだ後でも、流し手の枠を空ける。
  const stuck = queue.join({ process: process.pid, size: 'big', vm: true, what: 'vm b' }, { home: dir });
  queue.start(stuck.id, { home: dir });
  vmLock.acquire(opts(dir, { vm: 'b', kind: 'qemu', pidfile: path.join(dir, 'none.pid'), pid: process.pid, minutes: 1, clock: () => past }));
  vmLock.reap(opts(dir, { now: past + 2 * 60 * 1000, stopVm: () => false }));
  assert.equal(reap(), 1);
  assert.deepEqual(queue.read({ home: dir }).map((job) => job.what), ['check']);
});
