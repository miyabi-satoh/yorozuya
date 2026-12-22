// node --test scripts/heavy-queue.test.cjs
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');

// 待つ間隔を縮める（読み込む前に決める）。並んだ処理の中で試しても、外の枠を引き継がない。
process.env.HEAVY_QUEUE_POLL_MS = '20';
process.env.HEAVY_QUEUE_SETTLE_MS = '200';
delete process.env.HEAVY_QUEUE_ID;
const ROOMY = { idle: 100, totalMB: 16384, availableMB: 12000, critical: false, diskGB: 100 };
process.env.HEAVY_QUEUE_MEASURE = JSON.stringify(ROOMY);
const queue = require('./heavy-queue.cjs');

const CLI = path.join(__dirname, 'heavy-queue.cjs');
const MINUTE = 60_000;
const CONFIG = { big: 1, small: 1, vm: 1, memoryFloorMB: 2048, vmMemoryFloorMB: 4500, diskFloorGB: 5 };

const dirs = [];
after(() => dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));
function home(config = { big: 1, small: 1 }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heavy-queue-'));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, '.claude'));
  fs.writeFileSync(path.join(dir, '.claude', 'heavy-queue.json'), JSON.stringify(config));
  return dir;
}
const waiting = (id, extra = {}) => ({ id, seq: Number(id.replace(/\D/g, '')), state: 'waiting', process: process.pid, size: 'big', ...extra });
const running = (id, extra = {}) => waiting(id, { state: 'running', started: 0, ...extra });
const ok = (jobs, config = CONFIG, now = 0) => [...queue.turns(jobs, config, now)].filter(([, turn]) => turn.ok).map(([id]) => id);

test('大きい処理は枠の数まで、並んだ順に始める', () => {
  assert.deepEqual(ok([waiting('b1'), waiting('b2')]), ['b1']);
  assert.deepEqual(ok([running('b1'), waiting('b2')]), []);
  assert.deepEqual(ok([running('b1'), waiting('b2'), waiting('b3')], { ...CONFIG, big: 2 }), ['b2']);
});

test('短い処理は別の枠で始め、大きい処理が待っていなければ空いた枠も使う', () => {
  const small = { size: 'small' };
  assert.deepEqual(ok([running('b1'), waiting('s2', small), waiting('s3', small)]), ['s2']);
  assert.deepEqual(ok([waiting('s1', small), waiting('s2', small), waiting('s3', small)]), ['s1', 's2']);
  assert.deepEqual(ok([running('s1', small), waiting('s2', small), waiting('b3')]), ['b3'], '大きい処理が待っていれば、その枠は残す');
});

test('長引いた短い処理は、大きい処理として数え直す。VM は短くても大きい処理', () => {
  assert.deepEqual(ok([running('s1', { size: 'small' }), waiting('b2')], CONFIG, 1 * MINUTE), ['b2']);
  assert.deepEqual(ok([running('s1', { size: 'small' }), waiting('b2')], CONFIG, 4 * MINUTE), []);
  assert.deepEqual(ok([running('b1'), waiting('v2', { size: 'small', vm: true })]), []);
});

test('VM の数で待つ処理は、後ろの処理を塞がない', () => {
  const two = { ...CONFIG, big: 2 };
  assert.deepEqual(ok([running('v1', { vm: true }), waiting('v2', { vm: true }), waiting('b3')], two), ['b3']);
});

test('先頭へ移すと、先に始まる', () => {
  const dir = { home: home() };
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

test('測った値は、始めるのを遅らせる向きにだけ働く', () => {
  const hold = (measured, { job = waiting('b1'), jobs = [], waited = 0 } = {}) => queue.holdReason(job, jobs, { ...ROOMY, ...measured }, CONFIG, 0, waited);
  assert.equal(hold({}), null);
  assert.match(hold({ availableMB: 1000 }), /メモリの空き/);
  assert.equal(hold({ availableMB: 1000 }, { waited: 6 * MINUTE }), null, '届かない下限で止まったままにしない');
  assert.match(hold({ availableMB: 1000 }, { waited: 6 * MINUTE, jobs: [running('b9')] }), /メモリの空き/, 'ほかの処理が終われば空くので、長く待つ');
  assert.equal(hold({ availableMB: 1000 }, { waited: 31 * MINUTE, jobs: [running('b9')] }), null);
  assert.match(hold({ critical: true }, { waited: 600 * MINUTE }), /尽きかけている/);
  assert.match(hold({ idle: 3 }), /CPU/);
  assert.equal(hold({ idle: 3 }, { waited: 11 * MINUTE }), null);
  assert.match(hold({ diskGB: 4 }, { waited: 600 * MINUTE }), /ディスク/);
  const small = waiting('s1', { size: 'small' });
  assert.equal(hold({ idle: 3, availableMB: 1000, diskGB: 4 }, { job: small }), null, '短い処理は、尽きかけているときだけ待つ');
  assert.match(hold({ critical: true }, { job: small }), /尽きかけている/);
  assert.match(hold({ availableMB: 4000 }, { job: waiting('v1', { vm: true }) }), /4\.4 GiB に足りない/, 'VM の下限は別に決める');
  assert.match(hold({ availableMB: 5000 }, { jobs: [running('v9', { vm: true })] }), /使う見込み/, '始めたばかりの処理が使う分を引く');
});

test('ふだんの長さを覚え、短いと分かった処理を短い処理にする。失敗した回は覚えない', () => {
  const dir = { home: home() };
  const root = dir.home;
  const size = () => queue.describe({ command: 'cargo test', root }, dir).size;
  const once = (ms, code) => {
    const job = queue.join({ ...queue.describe({ command: 'cargo test', root }, dir), process: process.pid }, { ...dir, now: 0 });
    queue.start(job.id, { ...dir, now: 0 });
    queue.leave(job.id, { code, options: { ...dir, now: ms } });
  };
  assert.equal(size(), 'big', '初めての処理は大きいとみなす');
  once(10_000, 1);
  assert.equal(size(), 'big');
  once(10_000, 0);
  assert.equal(size(), 'small');
  once(5 * MINUTE, 0);
  assert.equal(size(), 'big', '直近のうち一番長い回で決める');
  assert.equal(queue.describe({ command: 'cargo test one_case', root }, dir).usualMs, undefined, '引数が違えば別の処理');
  assert.equal(queue.describe({ command: 'ONLY=a cargo test', root }, dir).usualMs, undefined);
  assert.equal(queue.describe({ command: 'cargo test', root: os.tmpdir() }, dir).usualMs, undefined, '場所が違えば別の処理');
  assert.equal(queue.describe({ command: 'cargo test 2>&1 | tail -40', root }, dir).usualMs, 5 * MINUTE, '出力の扱いだけの違いは同じ処理');
  assert.equal(queue.describe({ command: 'cargo test 2>&1 | tail -40\ncargo build', root }, dir).usualMs, undefined, '後ろの行まで見分ける');
});

test('VM を使った処理は、失敗した回からも覚える', () => {
  const dir = { home: home() };
  const describe = () => queue.describe({ command: 'node check.mjs', root: dir.home }, dir);
  assert.equal(describe().vm, false);
  const job = queue.join({ ...describe(), process: process.pid }, dir);
  queue.start(job.id, dir);
  queue.update(job.id, { vm: true }, dir);
  queue.leave(job.id, { code: 1, options: dir });
  assert.equal(describe().vm, true);
});

test('設定が無ければ、枠はメモリの量で決める。読めない値は既定にする', () => {
  assert.equal(queue.configOf({ home: home({}) }).big, os.totalmem() < 12 * 1024 ** 3 ? 1 : 2);
  const config = queue.configOf({ home: home({ big: 0, small: 'x', diskFloorGB: 10, memoryFloorMB: 3000 }) });
  assert.equal(config.small, 1);
  assert.equal(config.diskFloorGB, 10);
  assert.equal(config.vmMemoryFloorMB, 5500);
  assert.ok(queue.configOf({ home: home({}) }).memoryFloorMB >= 2048);
});

test('受け持ちのプロセスが落ちた処理は、枠を使わない', () => {
  const dir = { home: home() };
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  queue.join({ process: dead, size: 'big' }, dir);
  assert.deepEqual(queue.read(dir), []);
});

test('落ちた処理の pid をほかのプロセスが使っていれば、列から外す', async () => {
  const dir = { home: home() };
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  try {
    await new Promise((resolve) => setTimeout(resolve, 1200));
    queue.join({ process: child.pid, what: 'old' }, { ...dir, now: Date.now() - 60 * MINUTE });
    queue.join({ process: child.pid, what: 'mine' }, dir);
    assert.equal(queue.prune(queue.read(dir), dir), 1);
    assert.deepEqual(queue.read(dir).map((job) => job.what), ['mine']);
  } finally {
    child.kill();
  }
});

test('枠が空くまで待ち、空いたら始める', async () => {
  const dir = { home: home() };
  const first = await queue.takeTurn({ command: 'cargo build', root: dir.home }, { options: dir });
  assert.equal(first.state, 'running');
  const said = [];
  const second = queue.takeTurn({ command: 'cargo test', root: dir.home }, { options: dir, say: (text) => said.push(text) });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(queue.read(dir).filter((job) => job.state === 'running').length, 1);
  assert.match(said[0], /大きい処理の枠が空くのを待っている/);
  assert.equal(said.length, 1, '同じことを繰り返し言わない');
  queue.leave(first.id, { code: 0, options: dir });
  assert.equal((await second).state, 'running');
});

test('待つのをやめたら、列から外れる', async () => {
  const dir = { home: home() };
  await queue.takeTurn({ command: 'cargo build', root: dir.home }, { options: dir });
  const abort = new AbortController();
  const stopped = queue.takeTurn({ command: 'cargo test', root: dir.home }, { options: dir, signal: abort.signal });
  setTimeout(() => abort.abort(new Error('止めた')), 60);
  await assert.rejects(stopped, /止めた/);
  assert.equal(await queue.takeTurn({ command: 'cargo test', root: dir.home }, { options: dir, deadline: 0 }), undefined);
  assert.equal(queue.read(dir).length, 1);
});

test('測った値で待たせた後は、足りている状態が続くまで始めない', async () => {
  const dir = { home: home() };
  process.env.HEAVY_QUEUE_MEASURE = JSON.stringify({ ...ROOMY, availableMB: 100 });
  const turn = queue.takeTurn({ command: 'cargo build', root: dir.home }, { options: dir });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.match(queue.read(dir)[0].note, /メモリの空き/);
  process.env.HEAVY_QUEUE_MEASURE = JSON.stringify(ROOMY);
  const enough = Date.now();
  assert.equal((await turn).note, undefined);
  assert.ok(Date.now() - enough >= 180);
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

test('測っている間に止められたら、始めない', async () => {
  const dir = { home: home() };
  const abort = new AbortController();
  const measuring = process.env.HEAVY_QUEUE_MEASURE;
  const turn = queue.takeTurn({ command: 'cargo build', root: dir.home }, { options: dir, signal: abort.signal });
  abort.abort(new Error('止めた'));
  await assert.rejects(turn, /止めた/);
  assert.deepEqual(queue.read(dir), []);
  assert.equal(process.env.HEAVY_QUEUE_MEASURE, measuring);
});

test('同じ空きを見た2つの処理が、同時に始めない', async () => {
  const dir = { home: home({ big: 2, small: 0, memoryFloorMB: 2048 }) };
  process.env.HEAVY_QUEUE_MEASURE = JSON.stringify({ ...ROOMY, availableMB: 3000 });
  try {
    const both = ['cargo build', 'cargo test'].map((command) => queue.takeTurn({ command, root: dir.home }, { options: dir, deadline: Date.now() + 300 }));
    assert.equal((await Promise.all(both)).filter(Boolean).length, 1);
  } finally {
    process.env.HEAVY_QUEUE_MEASURE = JSON.stringify(ROOMY);
  }
});

test('列のファイルが消されても、並び直して始まる', async () => {
  const dir = { home: home() };
  await queue.takeTurn({ command: 'cargo build', root: dir.home }, { options: dir });
  const second = queue.takeTurn({ command: 'cargo test', root: dir.home }, { options: dir });
  await new Promise((resolve) => setTimeout(resolve, 60));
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

test('コマンド: run は、動き続けるものの枠を始めの間だけ使い、止めれば子孫まで止める', { skip: process.platform === 'win32' && 'Windows には POSIX のシグナルが無い' }, async () => {
  const dir = home();
  fs.writeFileSync(path.join(dir, '.claude', 'heavy-commands.json'), JSON.stringify({ resident: ['sh serve.sh'] }));
  fs.writeFileSync(path.join(dir, 'serve.sh'), "(trap '' TERM; exec sleep 60) & echo $! > pid; wait\n");
  const child = spawn(process.execPath, [CLI, 'run', '--', 'sh serve.sh; true'], { cwd: dir, stdio: 'ignore', env: { ...process.env, HOME: dir, HEAVY_QUEUE_ID: '', HEAVY_QUEUE_RESIDENT_MS: '1500' } });
  const pause = () => new Promise((resolve) => setTimeout(resolve, 50));
  while (!fs.existsSync(path.join(dir, 'pid')) || !fs.readFileSync(path.join(dir, 'pid'), 'utf8').trim()) await pause();
  assert.equal(queue.read({ home: dir }).length, 1);
  while (queue.read({ home: dir }).length > 0) await pause();
  assert.equal(child.exitCode, null, '枠を空けても動き続ける');
  child.kill('SIGTERM');
  await new Promise((resolve) => child.on('exit', resolve));
  const grandchild = Number(fs.readFileSync(path.join(dir, 'pid'), 'utf8'));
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

test('並べて流しても、大きい処理は重ならない', async () => {
  const dir = home({ big: 1, small: 0 });
  const file = path.join(dir, 'log');
  const body = `const fs=require('node:fs');fs.appendFileSync(${JSON.stringify(file)},'+');setTimeout(()=>fs.appendFileSync(${JSON.stringify(file)},'-'),100)`;
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, HEAVY_QUEUE_ID: '' };
  const runs = Array.from({ length: 5 }, () => spawn(process.execPath, [CLI, 'run', '--', process.execPath, '-e', body], { cwd: dir, env, stdio: 'ignore' }));
  await Promise.all(runs.map((child) => new Promise((resolve) => child.on('exit', resolve))));
  assert.equal(fs.readFileSync(file, 'utf8'), '+-'.repeat(5));
});
