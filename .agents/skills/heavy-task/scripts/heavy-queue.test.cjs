// node --test scripts/heavy-queue.test.cjs
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');

// 待つ間隔を縮める（読み込む前に決める）。並んだ処理の中で試しても、外の枠を引き継がない。
process.env.HEAVY_QUEUE_POLL_MS = '20';
process.env.HEAVY_QUEUE_GRACE_MS = '500';
delete process.env.HEAVY_QUEUE_ID;
process.env.HEAVY_QUEUE_DISK_GB = '100';
const queue = require('./heavy-queue.cjs');

const CLI = path.join(__dirname, 'heavy-queue.cjs');
const { MINUTE } = queue;
const CONFIG = { big: 2, diskFloorGB: 5 };
const ONE = { ...CONFIG, big: 1 };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const dirs = [];
after(() => dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));
function home(config = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heavy-queue-'));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, '.claude'));
  fs.writeFileSync(path.join(dir, '.claude', 'heavy-queue.json'), JSON.stringify(config));
  return dir;
}
const waiting = (id, extra = {}) => ({ id, seq: Number(id.replace(/\D/g, '')), state: 'waiting', process: process.pid, size: 'big', ...extra });
const running = (id, extra = {}) => waiting(id, { state: 'running', started: 0, ...extra });
const ok = (jobs, config = CONFIG, now = 0) => [...queue.turns(jobs, config, now)].filter(([, turn]) => turn.ok).map(([id]) => id);

const small = { size: 'small' };
const vm = { vm: true };

// fields の処理が、始まってから ms で、終了コード code で終わった回を残す。
function ran(fields, dir, { ms = 0, code = 0, vm: usesVm } = {}) {
  const job = queue.join({ ...fields, process: process.pid }, { ...dir, now: 0 });
  queue.start(job.id, { ...dir, now: 0 });
  if (usesVm) queue.update(job.id, { vm: true }, dir);
  queue.leave(job.id, { code, options: { ...dir, now: ms } });
}

test('種類を問わず、並んだ順に2つまで始める', () => {
  assert.deepEqual(ok([waiting('b1'), waiting('b2'), waiting('b3')]), ['b1', 'b2']);
  assert.deepEqual(ok([running('b1'), waiting('s2', small), waiting('b3')]), ['s2']);
  assert.deepEqual(ok([running('b1'), running('b2'), waiting('s3', small)]), [], '短い処理も、2つに数える');
  assert.deepEqual(ok([running('b1'), running('b2'), running('b3'), waiting('b4')]), []);
});

test('VM は1つまで。待っている VM を、後ろの処理は追い越せる', () => {
  assert.deepEqual(ok([waiting('v1', vm), waiting('v2', vm), waiting('b3'), waiting('s4', small)]), ['v1', 'b3']);
  assert.deepEqual(ok([running('v1', vm), waiting('v2', vm), waiting('s3', small)]), ['s3']);
  assert.deepEqual(ok([running('v1', vm), waiting('v2', { ...vm, ...small })]), [], '短い VM も同じ');
  assert.deepEqual(ok([running('v1', { ...vm, vmStopped: true }), waiting('v2', vm)]), [], '同じ処理が次の VM を起動するかもしれない');
  assert.match(queue.turns([running('v1', vm), waiting('v2', vm)], CONFIG, 0).get('v2').why, /ほかの VM/);
});

test('待っている VM は、枠が空いたら、後ろの処理より先に始まる', () => {
  assert.deepEqual(ok([waiting('v2', vm), running('b3'), waiting('b4'), waiting('s5', small)]), ['v2']);
});

test('ディスクの空きを待つ処理は、枠を取っておかない', () => {
  const held = { note: 'ディスクの空きが足りない' };
  assert.deepEqual(ok([waiting('b1', held), waiting('b2', held), waiting('s3', small), waiting('s4', small), waiting('s5', small)]), ['b1', 'b2', 's3', 's4']);
  assert.deepEqual(ok([running('b0'), waiting('b1', held), waiting('s2', small)]), ['b1', 's2']);
});

test('ディスクを待った後に枠を待つことになったら、待っていた印を消す', async () => {
  const dir = { home: home({ big: 1 }) };
  const first = queue.join({ process: process.pid, size: 'big', what: 'a' }, dir);
  queue.start(first.id, dir);
  const abort = new AbortController();
  const turn = queue.takeTurn({ command: 'cargo test', root: dir.home }, { options: dir, signal: abort.signal });
  const second = () => queue.read(dir).find(({ id }) => id !== first.id);
  queue.update(second().id, { note: 'x' }, dir);
  for (let i = 0; i < 250 && second().note; i += 1) await sleep(20);
  const { note } = second();
  abort.abort(new Error('止めた'));
  await assert.rejects(turn, /止めた/);
  assert.equal(note, undefined);
});

test('big を 1 にすると、大きい処理は1つずつで、もう1つの枠は短い処理だけが使う', () => {
  assert.deepEqual(ok([waiting('b1'), waiting('v2', vm), waiting('s3', small)], ONE), ['b1', 's3']);
  assert.deepEqual(ok([running('b1'), waiting('v2', { ...vm, ...small })], ONE), [], 'VM は短くても大きい処理');
  assert.deepEqual(ok([running('b1'), waiting('s2', small), waiting('s3', small)], ONE), ['s2']);
  assert.deepEqual(ok([running('s1', small), waiting('b2')], ONE, 1 * MINUTE), ['b2']);
  assert.deepEqual(ok([running('s1', small), waiting('b2')], ONE, 4 * MINUTE), [], '長引いた短い処理は、大きい処理として数え直す');
});

// 1分あけて測った2回分。seconds は、その間に各プロセスが使った CPU の秒。idle は、マシン全体の CPU の空きの割合。
// born は、間に始まったプロセス。
function samples(seconds, { idle = 0.9, parents = {}, born = [], groups = {}, cores = 10 } = {}) {
  const table = (used) => new Map(Object.entries(used).map(([pid, value]) => [Number(pid), { parent: parents[pid] ?? 1, group: groups[pid], seconds: value }]));
  const base = (pid) => (born.includes(Number(pid)) ? 0 : 100);
  const before = Object.fromEntries(Object.keys(seconds).filter((pid) => base(pid) > 0).map((pid) => [pid, base(pid)]));
  const after = Object.fromEntries(Object.entries(seconds).map(([pid, value]) => [pid, base(pid) + value]));
  return [
    { at: 1 * MINUTE, table: table(before), machine: { cores, idle: 0, all: 0 } },
    { at: 2 * MINUTE, table: table(after), machine: { cores, idle: idle * 1000, all: 1000 } },
  ];
}

test('CPU をほとんど使っていない処理を見分ける', () => {
  const job = running('b1', { process: 10 });
  const idle = (jobs, ...args) => queue.idleJobs(jobs, ...samples(...args));
  assert.deepEqual(idle([job], { 10: 1 }), ['b1']);
  assert.deepEqual(idle([job], { 10: 0, 11: 0, 12: 50 }, { parents: { 11: 10, 12: 11 } }), [], '子孫の CPU も数える');
  assert.deepEqual(idle([job], { 10: 0, 12: 50 }, { parents: { 12: 10 }, born: [12] }), [], '間に始まった子孫の CPU も数える');
  assert.deepEqual(idle([job], { 10: 0, 12: 50 }), ['b1'], 'ほかの処理の CPU は数えない');
  assert.deepEqual(idle([running('b1', { process: 10, also: [12, 77] })], { 10: 0, 12: 50 }), [], '同じ枠で流すタブの CPU も数える');
  assert.deepEqual(idle([job], { 10: 0 }, { idle: 0.6 }), [], 'どのプロセスにも出ない CPU が多ければ、短いプロセスを次々に起動しているかもしれない');
  assert.deepEqual(idle([job], { 10: 0 }, { idle: 0.8, cores: 16 }), [], 'コアが多くても、2コアを超えたら同じ');
  assert.deepEqual(idle([job], { 10: 0, 12: 180 }, { idle: 0.6 }), ['b1'], 'ほかの処理の分で説明が付けば、空ける');
  assert.deepEqual(idle([job], { 10: 1, 12: 500 }, { idle: 0.1 }), [], 'マシンの CPU が埋まっていれば、別のプロセスに仕事をさせているかもしれない');
  assert.deepEqual(idle([running('b1', { process: 99 })], { 10: 1 }), [], '測れなければ、使っているとみなす');
  assert.deepEqual(idle([running('b1', { process: 10, started: 1.5 * MINUTE })], { 10: 1 }), [], '測り始めた後に始まったものは、まだ決めない');
  assert.deepEqual(idle([running('v1', { process: 10, vm: true })], { 10: 1 }), [], 'VM はメモリを占め続ける');
  assert.deepEqual(idle([running('v1', { process: 10, vm: true, vmStopped: true })], { 10: 1 }), ['v1'], 'VM を止めた後は、ほかの処理と同じ');
  assert.deepEqual(idle([running('d1', { process: 10, outside: true })], { 10: 1 }), [], 'Docker の仕事は CPU に出ない');
  assert.deepEqual(idle([job], { 10: 0, 11: 0, 12: 50 }, { parents: { 11: 10 }, groups: { 12: 11 } }), [], '親が先に終わっても、同じグループなら数える');
});

test('CPU をほとんど使っていない処理は枠を使わない。古い結果は使わない', () => {
  const jobs = [running('b0'), running('b1', { idleAt: 10 * MINUTE }), waiting('b2')];
  assert.deepEqual(ok(jobs, CONFIG, 11 * MINUTE), ['b2']);
  assert.deepEqual(ok(jobs, CONFIG, 12 * MINUTE), []);
  assert.deepEqual(ok([running('b0'), running('v1', { idleAt: 10 * MINUTE, vm: true }), waiting('b2')], CONFIG, 11 * MINUTE), [], '途中で VM を使い始めたら、すぐ数える');
});

test('並んだ処理の中から作ったタブは、同じ枠の処理に足す', async () => {
  const dir = { home: home() };
  const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  try {
    const outer = await queue.takeTurn({ command: 'cargo build', root: dir.home, process: other.pid }, { options: dir, deadline: Date.now() + 5000 });
    process.env.HEAVY_QUEUE_ID = outer.id;
    assert.equal(await queue.takeTurn({ command: 'cargo test', root: dir.home }, { options: dir }), null);
    assert.deepEqual(queue.read(dir).map(({ also }) => also), [[process.pid]]);
  } finally {
    delete process.env.HEAVY_QUEUE_ID;
    other.kill();
  }
});

test('待っている処理が測り、CPU を使わなくなった処理の枠で始める', async () => {
  const dir = { home: home({ big: 1 }) };
  const first = await queue.takeTurn({ command: 'cargo build', root: dir.home }, { options: dir });
  let used = 0;
  let step = 0;
  // 始めは CPU を使い、5回目に測るまでに待つだけになる。枠が空くのは、続けて2回目の6回目。時刻を1分前にして、間隔を待たずに続けて測らせる。
  const sampleCpu = () => {
    step += 1;
    if (step <= 4) used += 300;
    return { at: Date.now() - MINUTE, table: new Map([[process.pid, { parent: 1, seconds: used }]]), machine: { cores: 10, idle: step * 90, all: step * 100 } };
  };
  queue.update(first.id, { started: 0 }, dir);
  const second = await queue.takeTurn({ command: 'cargo test', root: dir.home }, { options: { ...dir, sampleCpu }, deadline: Date.now() + 20_000 });
  assert.equal(second?.state, 'running');
  assert.ok(step >= 6, `使っている間は始めない（${step} 回目で始めた）`);
});

// from 分から1分の間に used 秒使ったと測らせ、枠を空けた時刻（分）を返す関数を作る。
function marker() {
  const dir = { home: home() };
  const mine = queue.join({ process: process.pid, size: 'big' }, dir);
  queue.start(mine.id, { ...dir, now: 0 });
  return (from, used) => {
    const pair = samples({ [process.pid]: used }).map((sample) => ({ ...sample, at: sample.at + (from - 1) * MINUTE }));
    queue.markIdle(queue.read(dir), ...pair, dir);
    const { idleAt } = queue.read(dir).find(({ id }) => id === mine.id);
    return idleAt === undefined ? null : idleAt / MINUTE;
  };
}

test('続けて2回、CPU をほとんど使っていなければ枠を空け、また使い始めたら1回で戻す', () => {
  const mark = marker();
  assert.equal(mark(1, 1), null, '1回だけでは空けない');
  assert.equal(mark(2, 60), null);
  assert.equal(mark(3, 1), null, '間に使っていたら、数え直す');
  assert.equal(mark(4, 1), 5);
  assert.equal(mark(5, 1), 6, '空けた後は、測るたびに延ばす');
  assert.equal(mark(6, 60), null);
  assert.equal(mark(7, 1), null);
});

test('枠を空けるかは、重ならない、間の空きすぎない2回で決める', () => {
  const overlapped = marker();
  assert.equal(overlapped(1, 1), null);
  assert.equal(overlapped(1.5, 1), null, '重なる間を測った2回では、1つのプロセスの終わりを2回見ていることがある');
  assert.equal(overlapped(2.5, 1), 3.5);
  const handed = marker();
  handed(1, 1);
  assert.equal(handed(2.5, 1), 3.5, '測る処理が入れ替わって少し空いても、続けて測ったものとみなす');
  const apart = marker();
  apart(1, 1);
  assert.equal(apart(3, 1), null, '間が空きすぎたら、測っていない間に動いていたかもしれないので、数え直す');
  assert.equal(apart(4, 1), 5);
});

test('長く動いたプロセスが測る直前に終わっても、枠を空けない', () => {
  const dir = { home: home() };
  const mine = queue.join({ process: process.pid, size: 'big' }, dir);
  queue.start(mine.id, { ...dir, now: 0 });
  const parents = { 77: process.pid, 78: process.pid };
  // 1コアを使い続けたビルド（77）が消え、次のテスト（78）が始まる。
  const sample = (at, idle, seconds) => ({ at: at * MINUTE, table: new Map(Object.entries({ [process.pid]: 0, ...seconds }).map(([pid, used]) => [Number(pid), { parent: parents[pid] ?? 1, seconds: used }])), machine: { cores: 8, idle, all: at * 480 } });
  const steps = [sample(1, 420, { 77: 60 }), sample(2, 840, { 77: 120 }), sample(3, 1260, {}), sample(4, 1620, { 78: 120 })];
  assert.deepEqual(queue.idleJobs(queue.read(dir), steps[1], steps[2]), [mine.id], '終わったビルドの CPU は見えない');
  for (let i = 1; i < steps.length; i += 1) {
    queue.markIdle(queue.read(dir), steps[i - 1], steps[i], dir);
    assert.equal(queue.read(dir)[0].idleAt, undefined, `${i} 回目`);
  }
});

test('測った値に、自分のプロセスの CPU とマシン全体の CPU が入る', () => {
  let sample = queue.sampleCpu();
  // マシンが混んでいると、時間切れで読めないことがある。
  for (let i = 0; i < 3 && !sample.table; i += 1) sample = queue.sampleCpu();
  const { table, machine } = sample;
  assert.ok(table, 'プロセスの一覧を読めなかった');
  assert.ok(table.get(process.pid).seconds >= 0);
  assert.equal(table.get(process.pid).parent, process.ppid);
  if (process.platform !== 'win32') assert.ok(Number.isInteger(table.get(process.pid).group), 'プロセスグループを読めていない');
  assert.equal(table.has(0), false, 'Windows の pid 0 は、空き時間を持つ');
  assert.ok(machine.all > machine.idle && machine.idle > 0);
});

test('枠が空いてディスクを待つ間も測り続け、枠の待ちに戻らない', async () => {
  const dir = { home: home({ big: 1, diskFloorGB: 1000 }) };
  const first = queue.join({ process: process.pid, size: 'big', what: 'wait' }, dir);
  queue.start(first.id, { ...dir, now: 0 });
  let step = 0;
  const said = [];
  // 時刻を1分前にして、間隔を待たずに続けて測らせる。印は、測り続けなければ30秒で古くなる。
  const sampleCpu = () => ({ at: Date.now() - MINUTE, table: new Map([[process.pid, { parent: 1, seconds: 0 }]]), machine: { cores: 10, idle: (step += 1) * 90, all: step * 100 } });
  const result = await queue.takeTurn({ command: 'cargo test', root: dir.home }, { options: { ...dir, sampleCpu }, say: (text) => said.push(text), deadline: Date.now() + 3000 });
  assert.equal(result, undefined);
  assert.match(said.at(-1), /ディスク/);
  assert.ok(step > 3, `ディスクを待つ間に測っていない（${step} 回）`);
});

test('先頭へ移すと、先に始まる', () => {
  const dir = { home: home({ big: 1 }) };
  const add = (what) => queue.join({ process: process.pid, size: 'big', what, keys: [what], repo: 'r' }, dir);
  const [, b, c] = [add('a'), add('b'), add('c')];
  queue.top(c.id, dir);
  assert.deepEqual(queue.read(dir).map((job) => job.what), ['c', 'a', 'b']);
  queue.top(b.id, dir);
  assert.deepEqual(queue.read(dir).map((job) => job.what), ['b', 'c', 'a']);
  assert.equal(queue.start(c.id, dir), null, '番でなければ始めない');
  assert.equal(queue.start(b.id, dir).state, 'running');
  assert.equal(queue.top(b.id, dir), null, '動いている処理は移さない');
});

test('ディスクの空きが下限を切っている間は、大きい処理を始めない', () => {
  const hold = (diskGB, job = waiting('b1')) => queue.holdReason(job, diskGB, CONFIG, 0);
  assert.equal(hold(5), null);
  assert.match(hold(4), /ディスク/);
  assert.equal(hold(null), null, '測れなければ止めない');
  assert.equal(hold(4, waiting('s1', { size: 'small' })), null);
});

test('ふだんの長さを覚え、短いと分かった処理を短い処理にする。失敗した回は覚えない', () => {
  const dir = { home: home() };
  const root = dir.home;
  const describe = (command, at = root) => queue.describe({ command, root: at }, dir);
  const size = () => describe('cargo test').size;
  const once = (ms, code) => ran(describe('cargo test'), dir, { ms, code });
  assert.equal(size(), 'big', '初めての処理は大きいとみなす');
  once(10_000, 1);
  assert.equal(size(), 'big');
  once(10_000, 0);
  assert.equal(size(), 'small');
  once(5 * MINUTE, 0);
  assert.equal(size(), 'big', '直近のうち一番長い回で決める');
  assert.equal(describe('cargo test one_case').usualMs, undefined, '引数が違えば別の処理');
  assert.equal(describe('ONLY=a cargo test').usualMs, undefined);
  assert.equal(describe('cargo test', os.tmpdir()).usualMs, undefined, '場所が違えば別の処理');
  assert.equal(describe('cargo test 2>&1 | tail -40').usualMs, 5 * MINUTE, '出力の扱いだけの違いは同じ処理');
  assert.equal(describe('cargo test 2>&1 | tail -40\ncargo build').usualMs, undefined, '後ろの行まで見分ける');
});

test('記録がそろうまでは、--expect の普段の長さが3分を超えていれば大きい処理とみなす', () => {
  const dir = { home: home() };
  const size = (minutes) => queue.describe({ command: 'cargo build', root: dir.home, expectMs: minutes * MINUTE }, dir).size;
  const once = () => ran(queue.describe({ command: 'cargo build', root: dir.home }, dir), dir, { ms: 1000, code: 0 });
  once();
  assert.equal(size(60), 'big', 'すぐ終わった1回だけでは、短い処理にしない');
  assert.equal(size(6), 'small', '--expect は普段の2倍を書く');
  assert.equal(size(undefined), 'small');
  for (let i = 0; i < 4; i += 1) once();
  assert.equal(size(60), 'small', '5回そろえば、記録で決める');
});

// push を重い処理とする設定のある git のリポジトリと、その worktree を作る。
function repository() {
  const dir = { home: home() };
  const repo = path.join(dir.home, 'app');
  const tree = path.join(repo, '.claude', 'worktrees', 'w');
  const git = (...args) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo }).status, 0, args.join(' '));
  fs.mkdirSync(path.join(repo, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.claude', 'heavy-commands.json'), JSON.stringify({ heavy: ['git push', 'just ci'] }));
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'x');
  git('worktree', 'add', '-q', tree);
  const describe = (command, root = repo) => queue.describe({ command, root }, dir);
  return {
    repo,
    tree,
    describe,
    size: (...args) => describe(...args).size,
    once: (command, ms, options) => ran(describe(command), dir, { ms, ...options }),
  };
}

test('ブランチや worktree の違う push は、同じ種類の処理の長さで見積もる', () => {
  const { repo, tree, describe, size, once } = repository();
  assert.equal(size('git push -u origin a'), 'big', '初めての種類は大きいとみなす');
  once('git push -u origin a', 5000);
  assert.equal(size('git push -u origin b'), 'small');
  assert.equal(size('git push origin b 2>&1 | tail -3', tree), 'small');
  assert.equal(size(`cd ${tree} && git push -u origin c && gh pr create --title "x y" --body "z"`, os.tmpdir()), 'small');
  assert.equal(size(`git -C ${repo} push`, os.tmpdir()), 'small');
  assert.equal(size('just ci && git push origin b'), 'big', '前に検査が付けば別の種類');
  assert.equal(size('git push origin b && gh run watch'), 'big', '後ろで待てば別の種類');
  assert.equal(size('LEFTHOOK=0 git push origin b'), 'big', '環境変数が付けば別の種類');
  assert.equal(describe('git push -u origin b').usualMs, undefined, '終わりの見込みには使わない');
  assert.equal(repository().size('git push -u origin b'), 'big', '覚えるのはマシンごと');
  once('git push -u origin c', 5 * MINUTE);
  assert.equal(size('git push -u origin d'), 'big', '長い検査が流れた push があれば、大きいとみなす');
  assert.equal(size('git push -u origin a'), 'big', '前に短く終わったコマンドでも同じ');
  for (let i = 0; i < 5; i += 1) once('git push -u origin a', 5000);
  assert.equal(size('git push -u origin d'), 'small', '最近の5回がどれも短ければ、短い処理に戻る');
  assert.equal(size('git push -u origin c'), 'big', '長かったコマンド自身は、その記録で決める');
});

test('push のほかは、引数・環境変数・場所が同じときだけ、同じ種類にする', () => {
  const { tree, describe, size, once } = repository();
  once('CARGO_TARGET_DIR=/a/target cargo clippy --tests', 5000);
  assert.equal(size('CARGO_TARGET_DIR=/b/target cargo clippy --tests', tree), 'small');
  assert.equal(size(`cd ${tree} && CARGO_TARGET_DIR=/b/target cargo clippy --tests`, os.tmpdir()), 'small');
  assert.equal(size('CARGO_TARGET_DIR=/a/target cargo clippy'), 'big');
  once('cargo check', 5000, { vm: true });
  assert.equal(describe('cargo check').vm, true);
  assert.equal(size('cd . && cargo check'), 'big', 'VM を使った回は、種類では覚えない');
  // 絞ったテストの長さを、全体のテストに使わない。
  const kind = (command) => describe(command).kind;
  assert.ok(kind('cargo test'));
  assert.equal(kind('cd . && cargo test'), kind('cargo test'));
  for (const command of ['ONLY=a cargo test', 'SPEC=e2e/a.ts cargo test', 'git clean -fdx && cargo test']) assert.notEqual(kind(command), kind('cargo test'), command);
  for (const command of ['cargo test "a b"', 'cargo test $(cat one.txt)', 'cargo test $ONLY', "bash -c 'ONLY=a cargo test'", 'for i in 1; do cargo test; done', 'cargo test - <<EOF\nx\nEOF', 'cargo test; sleep 1']) assert.equal(kind(command), undefined, command);
});

test('VM を使った処理は、失敗した回からも覚える', () => {
  const dir = { home: home() };
  const describe = () => queue.describe({ command: 'node check.mjs', root: dir.home }, dir);
  assert.equal(describe().vm, false);
  ran(describe(), dir, { code: 1, vm: true });
  assert.equal(describe().vm, true);
});

test('設定の読めない値は既定にする', () => {
  const config = queue.configOf({ home: home({ big: 'x', diskFloorGB: 10 }) });
  assert.equal(config.big, 2);
  assert.equal(config.diskFloorGB, 10);
});

test('受け持ちのプロセスが落ちた処理は、枠を使わない', () => {
  const dir = { home: home() };
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  queue.join({ process: dead, size: 'big' }, dir);
  assert.deepEqual(queue.read(dir), []);
});

test('落ちた処理の pid をほかのプロセスが使っていれば、列から外す', () => {
  const dir = { home: home() };
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  try {
    queue.join({ process: child.pid, what: 'old' }, { ...dir, now: Date.now() - 60 * MINUTE });
    queue.join({ process: child.pid, what: 'mine' }, dir);
    assert.equal(queue.prune(queue.read(dir), dir), 1);
    assert.deepEqual(queue.read(dir).map((job) => job.what), ['mine']);
  } finally {
    child.kill();
  }
});

test('枠が空くまで待ち、空いたら始める', async () => {
  const dir = { home: home({ big: 1 }) };
  const first = await queue.takeTurn({ command: 'cargo build', root: dir.home }, { options: dir });
  assert.equal(first.state, 'running');
  const said = [];
  const second = queue.takeTurn({ command: 'cargo test', root: dir.home }, { options: dir, say: (text) => said.push(text) });
  await sleep(200);
  assert.equal(queue.read(dir).filter((job) => job.state === 'running').length, 1);
  assert.match(said[0], /大きい処理の枠が空くのを待っている/);
  assert.equal(said.length, 1, '同じことを繰り返し言わない');
  queue.leave(first.id, { code: 0, options: dir });
  assert.equal((await second).state, 'running');
});

test('既定では2つまで同時に始まり、3つめは待つ', async () => {
  const dir = { home: home() };
  const take = (command) => queue.takeTurn({ command, root: dir.home }, { options: dir, deadline: 0 });
  assert.equal((await take('cargo build')).state, 'running');
  assert.equal((await take('cargo test')).state, 'running');
  assert.equal(await take('cargo clippy'), undefined);
});

test('順番を待つ間に作業フォルダーが消えたら、列から外れて、そう分かる理由で止まる', async () => {
  const dir = { home: home({ big: 1 }) };
  const root = path.join(dir.home, 'worktree');
  fs.mkdirSync(root);
  await queue.takeTurn({ command: 'cargo build', root: dir.home }, { options: dir });
  const turn = queue.takeTurn({ command: 'cargo test', root }, { options: dir, deadline: Date.now() + 5000 });
  setTimeout(() => fs.rmSync(root, { recursive: true }), 60);
  await assert.rejects(turn, /作業フォルダーが無い/);
  assert.equal(queue.read(dir).length, 1);
});

test('待つのをやめたら、列から外れる', async () => {
  const dir = { home: home({ big: 1 }) };
  await queue.takeTurn({ command: 'cargo build', root: dir.home }, { options: dir });
  const abort = new AbortController();
  const stopped = queue.takeTurn({ command: 'cargo test', root: dir.home }, { options: dir, signal: abort.signal });
  setTimeout(() => abort.abort(new Error('止めた')), 60);
  await assert.rejects(stopped, /止めた/);
  assert.equal(await queue.takeTurn({ command: 'cargo test', root: dir.home }, { options: dir, deadline: 0 }), undefined);
  assert.equal(queue.read(dir).length, 1);
});

test('ディスクの空きが戻るまで待ち、戻ったら始める', async () => {
  const dir = { home: home() };
  process.env.HEAVY_QUEUE_DISK_GB = '1';
  try {
    const turn = queue.takeTurn({ command: 'cargo build', root: dir.home }, { options: dir });
    await sleep(100);
    assert.match(queue.read(dir)[0].note, /ディスクの空き/);
    process.env.HEAVY_QUEUE_DISK_GB = '100';
    assert.equal((await turn).note, undefined);
  } finally {
    process.env.HEAVY_QUEUE_DISK_GB = '100';
  }
});

test('並ばなくてよい処理と、もう並んだ処理の中は、並ばずに始める', async () => {
  const dir = { home: home() };
  assert.equal(await queue.takeTurn({ command: 'sleep 1', root: dir.home }, { options: dir }), null);
  const outer = await queue.takeTurn({ command: 'cargo build', root: dir.home }, { options: dir });
  process.env.HEAVY_QUEUE_ID = outer.id;
  try {
    assert.equal(await queue.takeTurn({ command: 'cargo test', root: dir.home }, { options: dir }), null);
  } finally {
    delete process.env.HEAVY_QUEUE_ID;
  }
});

test('列のファイルが消されても、並び直して始まる', async () => {
  const dir = { home: home({ big: 1 }) };
  await queue.takeTurn({ command: 'cargo build', root: dir.home }, { options: dir });
  const second = queue.takeTurn({ command: 'cargo test', root: dir.home }, { options: dir });
  await sleep(60);
  fs.rmSync(path.join(dir.home, '.claude', 'locks', 'heavy-queue.json'));
  assert.equal((await second).state, 'running');
});

function cli(dir, ...args) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, HOME: dir, USERPROFILE: dir, HEAVY_QUEUE_ID: '' } });
}

test('コマンド: run は終了コードを返し、中のコマンドに列の番号を渡して、終われば外れる', () => {
  const dir = home();
  const print = 'console.log(process.env.HEAVY_QUEUE_ID + " " + require("node:os").getPriority()); process.exit(3)';
  const result = cli(dir, 'run', '--label', '試し', '--', process.execPath, '-e', print);
  assert.equal(result.status, 3, result.stderr);
  assert.match(result.stdout, /^[0-9a-f]{4} [1-9]\d*$/m, '優先度を下げて流す');
  assert.deepEqual(queue.read({ home: dir }), []);
  assert.equal(cli(dir, 'run', '--', 'exit 4').status, 4, '1つにまとめたコマンドはシェルで流す');
  assert.equal(cli(dir, 'run').status, 2);
});

test('VM の実行中に始めた短い処理にだけ、優先度をさらに下げる印を付ける', () => {
  const startBeside = (other, fields) => {
    const dir = { home: home() };
    if (other) queue.start(queue.join({ process: process.pid, size: 'big', what: '先の処理', ...other }, dir).id, dir);
    return Boolean(queue.start(queue.join({ process: process.pid, what: '後の処理', ...fields }, dir).id, dir).besideVm);
  };
  assert.equal(startBeside(vm, small), true);
  assert.equal(startBeside(vm, { size: 'big' }), false, '大きい処理');
  assert.equal(startBeside({}, small), false, 'VM でない処理の隣');
  assert.equal(startBeside({ ...vm, vmStopped: true }, small), false, '止めた VM の隣');
  assert.equal(startBeside(null, small), false);
});

const onlyMac = { skip: process.platform !== 'darwin' && 'taskpolicy は macOS にしか無い' };

test('印の付いた処理だけを、taskpolicy を通して起動する', onlyMac, () => {
  assert.deepEqual(queue.lowered({ besideVm: true }, 'sh', ['-c', 'x']), ['/usr/sbin/taskpolicy', ['-c', 'utility', 'sh', '-c', 'x']]);
  assert.deepEqual(queue.lowered({}, 'sh', ['-c', 'x']), ['sh', ['-c', 'x']]);
  assert.deepEqual(queue.lowered(null, 'sh', ['-c', 'x']), ['sh', ['-c', 'x']]);
});

test('コマンド: run は、VM の実行中に始めた短い処理を抑えた優先度で流し、終了コードを返す', onlyMac, () => {
  const dir = home({ big: 1 });
  const at = { home: dir };
  const command = 'sh probe.sh';
  fs.writeFileSync(path.join(dir, 'probe.sh'), 'node -e 0\nps -o pri= -p $$\nexit 3\n');
  // 前にすぐ終わった回を覚えさせて、短い処理にする。場所は、流す側の process.cwd() と同じく symlink をたどった形にする。
  const fields = queue.describe({ command, root: fs.realpathSync(dir) }, at);
  assert.ok(fields, '列に並ぶ処理でない');
  ran(fields, at);
  queue.start(queue.join({ process: process.pid, size: 'big', what: 'vm', vm: true }, at).id, at);
  const result = cli(dir, 'run', '--', command);
  assert.equal(result.status, 3, result.stderr);
  assert.match(result.stderr, /優先度をさらに下げて流す/);
  // utility に抑えたスレッドの優先度は 20 が上限（抑えなければ 31）。
  assert.ok(Number(result.stdout) <= 20, result.stdout);
});

test('コマンド: run は、動き続けるものを並ばせずに流し、止めれば子孫まで止める', { skip: process.platform === 'win32' && 'Windows には POSIX のシグナルが無い' }, async () => {
  const dir = home({ big: 1 });
  fs.writeFileSync(path.join(dir, '.claude', 'heavy-commands.json'), JSON.stringify({ resident: ['sh serve.sh'] }));
  fs.writeFileSync(path.join(dir, 'serve.sh'), "(trap '' TERM; : > trapped; exec sleep 60) & echo $! > pid; wait\n");
  const busy = queue.join({ process: process.pid, size: 'big', what: 'build' }, { home: dir });
  queue.start(busy.id, { home: dir });
  const child = spawn(process.execPath, [CLI, 'run', '--', 'sh serve.sh; true'], { cwd: dir, stdio: 'ignore', env: { ...process.env, HOME: dir, HEAVY_QUEUE_ID: '' } });
  const pause = () => sleep(50);
  // 大きい処理が動いていても始まる。並んでしまったら、ここで失敗にする。
  for (let i = 0; i < 400 && !(fs.existsSync(path.join(dir, 'trapped')) && fs.existsSync(path.join(dir, 'pid')) && fs.readFileSync(path.join(dir, 'pid'), 'utf8').trim()); i += 1) await pause();
  const grandchild = fs.existsSync(path.join(dir, 'pid')) ? Number(fs.readFileSync(path.join(dir, 'pid'), 'utf8')) : 0;
  const jobs = queue.read({ home: dir }).map(({ id }) => id);
  child.kill('SIGTERM');
  await new Promise((resolve) => (child.exitCode === null && child.signalCode === null ? child.on('exit', resolve) : resolve()));
  assert.ok(grandchild > 0, '始まらなかった');
  assert.deepEqual(jobs, [busy.id], '列に載らない');
  const alive = () => {
    try {
      return process.kill(grandchild, 0);
    } catch {
      return false;
    }
  };
  for (let i = 0; i < 60 && alive(); i += 1) await pause();
  assert.equal(alive(), false);
});

test('コマンド: status は、待っている短い処理にだけ「短い処理」と出す（VM は短くても大きい処理に数える）', () => {
  const dir = home();
  const add = (what, extra) => queue.join({ process: process.pid, size: 'small', what, keys: [what], repo: 'app-a', name: 'app-a-01', ...extra }, { home: dir });
  add('lint');
  add('vm ubuntu', { vm: true });
  const { stdout } = cli(dir, 'status');
  assert.match(stdout, /「lint」.*・短い処理$/m);
  assert.match(stdout, /「vm ubuntu」/);
  assert.doesNotMatch(stdout, /「vm ubuntu」.*短い処理/);
});

test('コマンド: status は動いている処理と待っている処理を順に出し、top は順番を変える', () => {
  const dir = home();
  const add = (what) => queue.join({ process: process.pid, size: 'big', what, keys: [what], repo: 'app-a', name: 'app-a-01' }, { home: dir });
  const [a, b, c] = [add('build'), add('test'), add('e2e')];
  queue.start(a.id, { home: dir });
  assert.match(cli(dir, 'top', c.id).stdout, /先頭へ動かした/);
  const { stdout } = cli(dir, 'status');
  assert.match(stdout, /実行中 1・順番待ち 2/);
  assert.match(stdout, new RegExp(`1\\. \\[${c.id}\\] app-a-01（app-a）: 「e2e」.*先頭へ動かした\n2\\. \\[${b.id}\\]`));
  assert.equal(JSON.parse(cli(dir, 'status', '--json').stdout).jobs.length, 3);
  assert.equal(cli(dir, 'top', 'zzzz').status, 1);
});

test('並べて流しても、big が 1 なら大きい処理は重ならない', async () => {
  const dir = home({ big: 1 });
  const file = path.join(dir, 'log');
  // 失敗で終わらせて、長さを覚えさせない。覚えると、後から並ぶ分が短い処理になり、もう1つの枠で始まる。
  const body = `const fs=require('node:fs');fs.appendFileSync(${JSON.stringify(file)},'+');setTimeout(()=>fs.appendFileSync(${JSON.stringify(file)},'-'),100);process.exitCode=1`;
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, HEAVY_QUEUE_ID: '' };
  const runs = Array.from({ length: 5 }, () => spawn(process.execPath, [CLI, 'run', '--', process.execPath, '-e', body], { cwd: dir, env, stdio: 'ignore' }));
  await Promise.all(runs.map((child) => new Promise((resolve) => child.on('exit', resolve))));
  assert.equal(fs.readFileSync(file, 'utf8'), '+-'.repeat(5));
});
