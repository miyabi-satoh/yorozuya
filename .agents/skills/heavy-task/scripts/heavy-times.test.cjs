// node --test scripts/heavy-times.test.cjs
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { readRuns, summarize } = require('./heavy-times.cjs');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'heavy-times-test-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const START = Date.parse('2026-01-10T00:00:00Z');
let made = 0;

function project(name) {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.claude', 'heavy-commands.json'), JSON.stringify({ heavy: ['just ci', 'just vm-check'] }));
  assert.equal(spawnSync('git', ['init', '-q', dir]).status, 0);
  return dir;
}

// 記録を1回分作る。exit が null なら、まだ終わっていない回。started が false なら、まだ始まっていない回。
function record(runs, { command, cwd, seconds = 60, at = START, code = 0, exit = {}, job = {}, started = true }) {
  const dir = path.join(runs, `run-${(made += 1)}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify({ command, cwd, queued: true, ...job }));
  if (started) fs.writeFileSync(path.join(dir, 'started.json'), JSON.stringify({ startedAt: new Date(at).toISOString() }));
  if (exit) fs.writeFileSync(path.join(dir, 'exit.json'), JSON.stringify({ code, signal: null, interruptedBy: null, startedAt: new Date(at).toISOString(), seconds, ...exit }));
}

const runsDir = () => fs.mkdtempSync(path.join(root, 'runs-'));
const read = (runs, options) => readRuns(runs, { light: [], ...options });

test('リポジトリと処理ごとに、合計の長い順に集計する', () => {
  const app = project('my-app');
  const web = project('my-web');
  const runs = runsDir();
  record(runs, { command: 'just ci', cwd: app, seconds: 100 });
  record(runs, { command: 'A=1 just ci > log 2>&1', cwd: path.join(app, '.claude', 'worktrees', 'gone'), seconds: 300 });
  record(runs, { command: 'just ci', cwd: app, seconds: 50, code: 1 });
  record(runs, { command: 'just ci', cwd: app, seconds: 40, exit: { interruptedBy: 'SIGHUP' } });
  record(runs, { command: `cd '${web}' && just vm-check a`, cwd: app, seconds: 1000 });
  record(runs, { command: 'just vm-check a && just vm-check b', cwd: web, seconds: 900 });

  const rows = summarize(read(runs));
  assert.deepEqual(
    rows.map(({ repo, name, totalSeconds, count, failed, minSeconds, medianSeconds, maxSeconds }) => [repo, name, totalSeconds, count, failed, minSeconds, medianSeconds, maxSeconds]),
    [
      ['my-web', 'just vm-check', 1000, 1, 0, 1000, 1000, 1000],
      ['my-web', 'just vm-check ×2', 900, 1, 0, 900, 900, 900],
      ['my-app', 'just ci', 490, 4, 2, 100, 200, 300],
    ],
    '失敗と中断は合計にだけ入れ、続けて流した回は別の処理にする',
  );
  assert.deepEqual(rows[2].variants.map(({ command, count }) => [command, count]), [['just ci', 4]], '環境変数・出力先・worktree の違いは、同じ形とみなす');
  assert.deepEqual(rows[1].variants.map(({ command }) => command), ['just vm-check a && just vm-check b']);
});

test('数えない回を除く', () => {
  const app = project('app-skip');
  const runs = runsDir();
  record(runs, { command: 'sleep 5; gh run watch 1', cwd: app });
  record(runs, { command: 'just ci', cwd: app, job: { ticket: 'abc' } });
  record(runs, { command: 'just ci', cwd: app, exit: null });
  record(runs, { command: 'just ci', cwd: app, at: START - 1000 });
  record(runs, { command: 'just ci', cwd: app, seconds: 5000, started: false, exit: { code: 129, interruptedBy: 'SIGHUP' } });
  fs.mkdirSync(path.join(runs, 'empty'));
  fs.writeFileSync(path.join(runs, 'note.txt'), '');
  record(runs, { command: 'pnpm install && pnpm dev', cwd: app, seconds: 9000 });
  fs.writeFileSync(path.join(runs, `run-${made}`, 'settled.json'), '{}');
  assert.deepEqual(read(runs, { since: START }), []);
  record(runs, { command: 'just ci', cwd: app, job: { queued: undefined }, started: false });
  assert.equal(read(runs, { since: START }).length, 1, '列に並ぶ前の版の記録は数える');
  assert.deepEqual(read(path.join(runs, 'missing')), []);
});

test('長さを比べられない回を、中央値に混ぜない', () => {
  const app = project('app-mixed');
  const runs = runsDir();
  record(runs, { command: 'just ci', cwd: app, seconds: 300 });
  record(runs, { command: 'just ci 2>&1 | tail -50', cwd: app, seconds: 6 });
  record(runs, { command: 'just ci; echo done', cwd: app, seconds: 5 });
  record(runs, { command: 'for i in 1 2 3; do just ci; done', cwd: app, seconds: 900 });
  const rows = summarize(read(runs));
  assert.deepEqual(
    rows.map(({ name, count, failed, medianSeconds }) => [name, count, failed, medianSeconds]),
    [
      ['just ci（繰り返し）', 1, 1, null],
      ['just ci', 3, 2, 300],
    ],
  );
});

test('一時フォルダーのスクリプトは、名前が同じでも場所ごとに分ける', () => {
  const app = project('app-temp');
  const runs = runsDir();
  record(runs, { command: 'bash /x/tmp/a/run.sh', cwd: app, seconds: 100 });
  record(runs, { command: 'bash /x/tmp/b/run.sh', cwd: app, seconds: 200 });
  record(runs, { command: 'bash scripts/check.sh', cwd: app, seconds: 30 });
  record(runs, { command: 'bash scripts/check.sh > /tmp/log/x.log', cwd: path.join(app, '.claude', 'worktrees', 'gone'), seconds: 30 });
  assert.deepEqual(
    summarize(read(runs)).map(({ name, count, totalSeconds }) => [name, count, totalSeconds]),
    [
      ['bash run.sh', 1, 200],
      ['bash run.sh', 1, 100],
      ['bash check.sh', 2, 60],
    ],
  );
});

test('--repo は、名前の一部が同じほかのリポジトリを混ぜない', () => {
  const app = project('shop');
  const other = project('shop-admin');
  const runs = runsDir();
  record(runs, { command: 'just ci', cwd: app, seconds: 120, at: Date.now() - 1000 });
  record(runs, { command: 'just ci', cwd: other, seconds: 1200, at: Date.now() - 1000 });
  assert.deepEqual(read(runs, { repo: 'shop' }).map(({ repo }) => repo), ['shop']);

  const script = path.join(__dirname, 'heavy-times.cjs');
  // このマシンの設定（~/.claude/heavy-queue.json の light）を読ませない。
  const env = { ...process.env, HOME: root, USERPROFILE: root };
  const run = (...args) => spawnSync(process.execPath, [script, '--dir', runs, ...args], { encoding: 'utf8', env });
  const shown = run('--repo', 'shop');
  assert.equal(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, /2\.0分 \| 1回 \| 2\.0 \/ 2\.0 \/ 2\.0分 \| shop: just ci/);
  assert.doesNotMatch(shown.stdout, /shop-admin/);
  assert.match(run().stdout, /20\.0 \/ 20\.0 \/ 20\.0分（15分超） \| shop-admin: just ci/);
  assert.deepEqual(JSON.parse(run('--json').stdout).rows.map(({ repo }) => repo), ['shop-admin', 'shop']);
  assert.match(run('--repo', 'none').stdout, /記録がない/);
  assert.equal(run('--days', '0').status, 1);
});
