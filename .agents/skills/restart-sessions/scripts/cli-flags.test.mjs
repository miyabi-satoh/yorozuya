// node --test cli-flags.test.mjs
// 入口のスクリプトに --help・-h・知らないオプションを渡すと、何も変えずに使い方を添えて止まる（終了コード 1）。
// 2026-12-13・14 に、exit-self.mjs --help が要約 "--help" として記録され、端末が閉じた。
// 退行しても端末に触れないよう、HC_TERMINAL_ID・HERDR_ENV を外して走らせ、閉じる・起動する所まで進める引数は渡さない。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const env = { ...process.env };
delete env.HC_TERMINAL_ID;
delete env.HERDR_ENV;
const run = (script, args) =>
  spawnSync(process.execPath, [fileURLToPath(new URL(script, import.meta.url)), ...args], { encoding: 'utf8', env, timeout: 30_000 });

// expect は stderr に出るはずの文。null は文面を見ない（reconcile は前から知らない引数を使い方だけで断っている）。
const cases = [
  ['exit-self-hc.mjs', ['--help'], '知らない引数 --help'],
  ['exit-self-hc.mjs', ['-h'], '知らない引数 -h'],
  ['exit-self-hc.mjs', ['--to-user', '--bogus', 'PR #1 をマージ'], '知らない引数 --bogus'],
  ['exit-self-hc.mjs', ['PR #1 をマージ', '--to-user'], '--to-user が要約の後ろにある'],
  ['restart-hc.mjs', ['--help'], '知らない引数 --help'],
  ['restart-herdr.mjs', ['--help'], '知らない引数 --help'],
  ['restart-self-hc.mjs', ['--help'], '知らない引数 --help'],
  ['restart-self-herdr.mjs', ['-h'], '知らない引数 -h'],
  ['stop-session.mjs', ['--help'], '知らない引数 --help'],
  ['sessions.mjs', ['--help'], '操作は parent・hub・register・'],
  ['sessions.mjs', ['status'], '知らない操作 status'],
  ['extract-transcript.mjs', ['--help'], '知らない引数 --help'],
  ['launch.mjs', ['--dry-run', '--help', '--', 'claude', 'x'], '知らない引数 --help'],
  ['reconcile.mjs', ['--help'], null],
  ['watch-self-restart.mjs', ['--help'], '知らない引数 --help'],
];

for (const [script, args, expect] of cases) {
  test(`${script} ${args.join(' ')} は使い方を出して止まる`, () => {
    const result = run(script, args);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /usage: /);
    // extract-transcript は接頭辞を付けずに止まる（前からの形）。
    if (script !== 'extract-transcript.mjs') assert.match(result.stderr, /^\[[a-z-]+\] SKIP: /m);
    if (expect) assert.ok(result.stderr.includes(expect), result.stderr);
  });
}

test('exit-self-hc.mjs は要約の前の -- の後の --help を要約として読み、オプションとして断らない', () => {
  // オプションとして断らなければ、次の確かめ（自分の端末を hc から引く）で止まる。HC_TERMINAL_ID を外しているので端末には触れない。
  const result = run('exit-self-hc.mjs', ['--', '--help を直した']);
  assert.equal(result.status, 1, result.stderr);
  assert.doesNotMatch(result.stderr, /知らない引数/);
  assert.match(result.stderr, /HC_TERMINAL_ID=空/);
});
