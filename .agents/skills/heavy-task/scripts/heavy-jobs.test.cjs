// node --test scripts/heavy-jobs.test.cjs
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const jobs = require('./heavy-jobs.cjs');

const GIB = 1024 ** 3;
// 一覧は試しのフォルダーに置き、ほんとうの一覧に触れない。CLAUDE_PID を外し、持ち主の Claude Code を引かせない。
delete process.env.CLAUDE_PID;
const home = () => ({ home: fs.mkdtempSync(path.join(os.tmpdir(), 'heavy-jobs-')) });
const reserve = (options, fields = {}) => jobs.admit({ ...options, mode: 'force', session: 'a', root: '/w/app', what: 'just ci', tab: true, command: 'just ci', ms: 60_000, ...fields }).job;

test('タブの待つ側は、自分のセッションの予約を、同じコマンド・最後の予約・渡された id の順で見つける', () => {
  const options = home();
  const first = reserve(options, { command: 'just ci' });
  const second = reserve(options, { command: 'just test' });
  assert.equal(jobs.claimTab({ ...options, session: 'a', command: 'just ci' }), first.id);
  assert.equal(jobs.claimTab({ ...options, session: 'a', command: "形の違う 'just test'" }), second.id);
  assert.equal(jobs.claimTab({ ...options, session: 'b', command: 'just ci' }), null);
  assert.equal(jobs.claimTab({ ...options, session: 'a', command: 'just ci' }), null, '見つけた予約は、ほかの待つ側に渡さない');
  assert.equal(jobs.claimTab({ ...options, session: 'b', command: 'x', id: first.id }), first.id);
  // サブエージェントの予約（a:one）も、呼び出し元のセッションの待つ側が見つける。
  const sub = reserve(options, { session: 'a:one', command: 'cargo test' });
  assert.equal(jobs.claimTab({ ...options, session: 'a', command: 'cargo test' }), sub.id);
});

test('同じセッションのタブの予約は、待つ側が見つけないまま30秒を過ぎたら、次の処理を出したときに外す', () => {
  const options = home();
  const now = Date.now();
  reserve({ ...options, now: now - 31_000 });
  const kept = reserve({ ...options, now: now - 5_000 });
  const latest = reserve({ ...options, now });
  assert.deepEqual(jobs.list(options).map((job) => job.id), [kept.id, latest.id]);
});

test('タブの側が引き取った処理は、そのプロセスが生きている間だけ載り、終われば外れる', () => {
  const options = home();
  const job = reserve(options);
  jobs.adopt(job.id, { process: process.pid, label: 'CI', expectMs: 10 * 60_000 }, options);
  const [adopted] = jobs.list(options);
  assert.equal(adopted.adopted, true);
  assert.equal(adopted.label, 'CI');
  assert.ok(adopted.expectEnd > Date.now());
  assert.equal(jobs.end(job.id, options), true);
  assert.deepEqual(jobs.list(options), []);
  // 終わったプロセスの処理は、一覧に残っていても外れたものとみなす。
  const dead = spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' });
  const other = reserve(options);
  jobs.adopt(other.id, { process: Number(dead.stdout.trim()) }, options);
  assert.deepEqual(jobs.list(options), []);
});

test('予約が切れた後に引き取っても、処理は始まっているので載せ直す', () => {
  const options = home();
  jobs.adopt('beef', { process: process.pid, session: 'a', root: '/w/app', what: 'just ci' }, options);
  assert.equal(jobs.list(options)[0].id, 'beef');
});

test('予約は見込みの時刻を過ぎると外れる', () => {
  const options = home();
  reserve(options, { ms: 1000 });
  assert.equal(jobs.list({ ...options, now: Date.now() + 2000 }).length, 0);
});

test('メモリの尽きかけと、判断を求める少なさ', () => {
  assert.equal(jobs.memoryOf({ total: 8 * GIB, available: 0.7 * GIB, level: null }).critical, true);
  assert.equal(jobs.memoryOf({ total: 64 * GIB, available: 5 * GIB, level: null }).critical, false);
  assert.equal(jobs.memoryOf({ total: 64 * GIB, available: 3 * GIB, level: null }).critical, true);
  assert.equal(jobs.memoryOf({ total: 8 * GIB, available: 1.5 * GIB, level: null }).tight, true);
  assert.equal(jobs.memoryOf({ total: 8 * GIB, available: 4 * GIB, level: null }).tight, false);
  // macOS は OS の判定を使う。空きの見積もりが少なくても、判定が正常なら尽きかけとはみなさない。
  assert.equal(jobs.memoryOf({ total: 8 * GIB, available: 0.5 * GIB, level: 1 }).critical, false);
  assert.equal(jobs.memoryOf({ total: 8 * GIB, available: 3 * GIB, level: 4 }).critical, true);
  assert.equal(jobs.memoryOf({ total: 8 * GIB, available: 3 * GIB, level: 2 }).tight, true);
  assert.equal(jobs.memoryOf({ total: 8 * GIB, available: null, level: null }).critical, false);
});

test('材料の文に、実行中の処理・セッションの状態・資源を並べる', () => {
  const now = new Date(2026, 11, 22, 2, 20).getTime();
  const text = jobs.materials({
    jobs: [
      { id: 'ab12', session: 's1', terminal: 't1', root: '/Users/me/Projects/app-a', what: 'just macos-check-vm', label: 'VM の確認', adopted: true, since: now - 11 * 60_000, expectEnd: now + 20 * 60_000, until: now + 1e7 },
      { id: 'cd34', session: 's2', terminal: 't2', root: '/Users/me/Projects/app-b/.claude/worktrees/os-check', what: 'just ci', tab: true, since: now, until: now + 60_000 },
    ],
    measured: { idle: 12.4, cpus: 8, load: [9.3, 7, 5], memory: jobs.memoryOf({ total: 8 * GIB, available: 1.8 * GIB, level: 2 }) },
    terms: [
      { address: 't1', name: 'app-a-macos', agent: 'claude-code', status: 'working' },
      { address: 't2', name: 'app-b-tooltips', agent: 'claude-code', status: 'blocked' },
      { address: 't3', name: 'hub', agent: 'claude-code', status: 'idle' },
      { address: 't4', name: 'app-a-ci', agent: 'node' },
    ],
    self: 's2',
    selfTerminal: 't2',
    now,
  });
  assert.match(text, /CPU の空き 12%（8 論理 CPU・ロードアベレージ 9\.3（1分））・メモリの空き 1\.8 GiB \/ 8\.0 GiB、OS の判定: 注意/);
  assert.match(text, /- app-a-macos（app-a）: 「VM の確認」（just macos-check-vm） 02:09 から（11 分）・見込みの終わり 02:40/);
  assert.match(text, /- app-b-tooltips（このセッション）（app-b の worktree os-check）: 「just ci」 02:20 から（0 分）・始めるところ/);
  assert.match(text, /同じマシンのセッション: app-a-macos 作業中（重い処理あり）・app-b-tooltips（自分） 入力待ち（重い処理あり）・hub 待機$/);
});
