// node --test lib/exit.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { isHubCwd, isHubRow, parseExitArgs, sendMessageProblem } from './exit.mjs';

test('引数は --allow-background・--to-user と要約。印の順は問わず、要約が空なら null', () => {
  assert.deepEqual(parseExitArgs(['PR #12 をマージ', '済み']), { allowBackground: false, toUser: false, summary: 'PR #12 をマージ 済み' });
  assert.deepEqual(parseExitArgs(['--allow-background', 'x']), { allowBackground: true, toUser: false, summary: 'x' });
  assert.deepEqual(parseExitArgs(['--to-user', 'x']), { allowBackground: false, toUser: true, summary: 'x' });
  assert.deepEqual(parseExitArgs(['--to-user', '--allow-background', 'x']), { allowBackground: true, toUser: true, summary: 'x' });
  assert.deepEqual(parseExitArgs(['--allow-background', '--to-user', 'x']), { allowBackground: true, toUser: true, summary: 'x' });
  assert.equal(parseExitArgs(['--to-user']), null);
  assert.equal(parseExitArgs([]), null);
  assert.equal(parseExitArgs(['--allow-background', '  ']), null);
});

test('知らないオプション（--help・-h など）は要約にせず { unknown } で返す', () => {
  assert.deepEqual(parseExitArgs(['--help']), { unknown: '--help' });
  assert.deepEqual(parseExitArgs(['-h']), { unknown: '-h' });
  assert.deepEqual(parseExitArgs(['--to-user', '--bogus', '要約']), { unknown: '--bogus' });
});

test('要約の中のオプションの形の語は断らず、-- の後はすべて要約にする', () => {
  assert.deepEqual(parseExitArgs(['fix', '-p', 'の扱いを直した']), { allowBackground: false, toUser: false, summary: 'fix -p の扱いを直した' });
  assert.deepEqual(parseExitArgs(['--to-user', '--', '--help を直した']), { allowBackground: false, toUser: true, summary: '--help を直した' });
  assert.equal(parseExitArgs(['--']), null);
  // 要約が始まった後の -- とオプションの形の語は、そのまま要約に残す。
  assert.deepEqual(parseExitArgs(['fix', '--', 'bar']), { allowBackground: false, toUser: false, summary: 'fix -- bar' });
  assert.deepEqual(parseExitArgs(['--', 'fix', '--allow-background', 'の扱い']), { allowBackground: false, toUser: false, summary: 'fix --allow-background の扱い' });
  // Object の継承したプロパティの名前の語も、ふつうの語として要約にする。
  assert.deepEqual(parseExitArgs(['constructor', 'の扱いを直した']), { allowBackground: false, toUser: false, summary: 'constructor の扱いを直した' });
  assert.deepEqual(parseExitArgs(['__proto__']), { allowBackground: false, toUser: false, summary: '__proto__' });
  // 要約が始まった後の知らないオプションの形の語と、-1・- だけの語は要約にする。
  assert.deepEqual(parseExitArgs(['要約', '--help']), { allowBackground: false, toUser: false, summary: '要約 --help' });
  assert.deepEqual(parseExitArgs(['-1', '件', '-']), { allowBackground: false, toUser: false, summary: '-1 件 -' });
});

test('-- なしで要約の後ろに知っているオプションが来たら { misplaced } で返し、閉じない', () => {
  assert.deepEqual(parseExitArgs(['PR をマージ', '--to-user']), { misplaced: '--to-user' });
  assert.deepEqual(parseExitArgs(['fix', '--allow-background', 'の扱い']), { misplaced: '--allow-background' });
  assert.deepEqual(parseExitArgs(['要約', '--', '--to-user']), { misplaced: '--to-user' });
  assert.deepEqual(parseExitArgs(['--', '要約', '--to-user']), { allowBackground: false, toUser: false, summary: '要約 --to-user' });
});

test('hub の cwd（と配下）は自分で終わらない。ほかは終わってよい', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'exit-test-'));
  fs.mkdirSync(path.join(home, 'Projects', 'hub', 'sub'), { recursive: true });
  fs.mkdirSync(path.join(home, 'Projects', 'hub2'), { recursive: true });
  try {
    assert.equal(isHubCwd(path.join(home, 'Projects', 'hub'), home), true);
    assert.equal(isHubCwd(path.join(home, 'Projects', 'hub', 'sub'), home), true);
    assert.equal(isHubCwd(path.join(home, 'Projects', 'hub2'), home), false);
    assert.equal(isHubCwd(path.join(home, 'Projects', 'knowledge'), home), false);
    assert.equal(isHubCwd('', home), false);
    assert.equal(isHubCwd(path.join(home, 'Projects', 'hub2'), home, '~/Projects/hub2'), true);
    assert.equal(isHubCwd(path.join(home, 'Projects', 'hub'), home, path.join(home, 'Projects', 'hub2')), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// 会話ログの行の形は 2.1.332 の JSONL で実測（2026-11-25 に返信が届かなかったセッションのもの）。
const use = (id, to, msg = `m-${id}`) => JSON.stringify({ type: 'assistant', message: { id: msg, content: [{ type: 'tool_use', id, name: 'SendMessage', input: { to, message: 'x' } }] } });
const result = (id, body) => JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: typeof body === 'string' ? body : JSON.stringify(body) }] } });
const bash = (msg) => JSON.stringify({ type: 'assistant', message: { id: msg, content: [{ type: 'tool_use', id: `b-${msg}`, name: 'Bash', input: {} }] } });
const other = bash('m-other');

test('SendMessage を使っていなければ止めない', () => {
  assert.equal(sendMessageProblem([other, 'not json', '']), null);
});

test('同じ手番に並べて結果がまだ無ければ、「返信は未達」でも止める', () => {
  assert.match(sendMessageProblem([use('s1', 'myapp-d6', 'm1'), bash('m1')], '返信は未達'), /結果がまだ会話ログに無い/);
});

test('前の手番の SendMessage に結果が残っていなければ、「返信は未達」と書けば通す', () => {
  const lines = [use('s1', 'myapp-d6', 'm1'), bash('m2')];
  assert.match(sendMessageProblem(lines, '済み'), /結果が会話ログに残っていない/);
  assert.equal(sendMessageProblem(lines, '済み。返信は未達'), null);
});

test('success:false なら止め、送り直して届けば止めない', () => {
  const refused = { success: false, message: "No agent is named 'myapp-d6' exactly. Re-send with the ref" };
  assert.match(sendMessageProblem([use('s1', 'myapp-d6'), result('s1', refused)]), /届いていない.*Re-send with the ref/);
  const ok = { success: true, message: '"x" → myapp-d6/mac (a Claude session on another machine, over Remote Control; not confirmed read)' };
  assert.equal(sendMessageProblem([use('s1', 'myapp-d6'), result('s1', refused), use('s2', 'myapp-d6/mac [b33426]'), result('s2', ok)]), null);
});

test('queued のときは、要約に「返信は未達」とあれば止めない。題や宛名の語では queued と見ない', () => {
  const queued = { success: true, message: 'not confirmed read; it is offline right now — delivery is queued until that machine reconnects' };
  const lines = [use('s1', 'myapp-63/mac'), result('s1', queued)];
  assert.match(sendMessageProblem(lines, '確かめを終えた'), /queued/);
  assert.equal(sendMessageProblem(lines, '確かめを終えた。返信は未達のおそれ（queued）'), null);
  // 題に queued の語があっても、届いていれば止めない。
  const delivered = { success: true, message: '"merge queued" → myapp-d6/mac (a Claude session on another machine, over Remote Control; not confirmed read)' };
  assert.equal(sendMessageProblem([use('s1', 'myapp-d6/mac'), result('s1', delivered)], '済み'), null);
  const named = { success: true, message: '"offline migration" → offline-bot/mac (a Claude session on another machine, over Remote Control; not confirmed read)' };
  assert.equal(sendMessageProblem([use('s1', 'offline-bot/mac'), result('s1', named)], '済み'), null);
});

test('結果の形が読めないとき（JSON でない・配列の text）は止めない', () => {
  assert.equal(sendMessageProblem([use('s1', 'a'), result('s1', 'sent')]), null);
  const arrayContent = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 's1', content: [{ type: 'text', text: JSON.stringify({ success: false, message: 'no' }) }] }] } });
  assert.match(sendMessageProblem([use('s1', 'a'), arrayContent]), /届いていない/);
});

test('会話でない行（api-request-blob）に写った同じ tool_use は数えない', () => {
  const blob = JSON.stringify({ type: 'api-request-blob', message: { content: [{ type: 'tool_use', id: 's1', name: 'SendMessage', input: { to: 'a' } }] } });
  assert.equal(sendMessageProblem([use('s1', 'a'), result('s1', { success: true, message: 'sent' }), blob]), null);
});

test('送り直せない失敗は、要約に「返信は未達」と書けば通す（「未達成」では通さない）。結果がまだ無いときは通さない', () => {
  const refused = [use('s1', 'a'), result('s1', { success: false, message: 'no' })];
  assert.match(sendMessageProblem(refused, '済み'), /未達/);
  assert.equal(sendMessageProblem(refused, '済み。返信は未達（相手が終わっていた）'), null);
  assert.match(sendMessageProblem(refused, '目標は未達成'), /届いていない/);
  assert.match(sendMessageProblem([use('s1', 'a', 'm1'), bash('m1')], '返信は未達'), /結果がまだ会話ログに無い/);
});

test('is_error の結果は失敗として扱い、サブエージェントの行は数えない', () => {
  const errored = JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 's1', is_error: true, content: 'Error: denied' }] } });
  assert.match(sendMessageProblem([use('s1', 'a'), errored]), /届いていない（Error: denied）/);
  const side = JSON.stringify({ type: 'assistant', isSidechain: true, message: { content: [{ type: 'tool_use', id: 'x1', name: 'SendMessage', input: { to: 'b' } }] } });
  assert.equal(sendMessageProblem([use('s1', 'a'), result('s1', { success: true, message: 'sent' }), side]), null);
});

test('手番は message.id が両方あるときだけ分ける。同じ手番の2通目に結果が無ければ止める', () => {
  const noId = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'x' }] } });
  assert.match(sendMessageProblem([use('s1', 'a', 'm1'), noId], '返信は未達'), /結果がまだ会話ログに無い/);
  const lines = [use('s1', 'a', 'm1'), result('s1', { success: true, message: 'sent' }), use('s2', 'b', 'm1'), bash('m1')];
  assert.match(sendMessageProblem(lines, '返信は未達'), /宛先 b）の結果がまだ会話ログに無い/);
});

test('ほかのマシンの行は、ホームの場所の違いを越えて hub か見分ける', () => {
  const at = (cwd, hubCwd) => isHubRow({ machine: 'my-mac', cwd }, { local: 'my-linux', home: '/home/me', hubCwd });
  assert.equal(at('/Users/me/Projects/hub'), true);
  assert.equal(at('/Users/me/Projects/hub/sub'), true);
  assert.equal(at('C:\\Users\\me\\Projects\\hub'), true);
  assert.equal(at('/Users/me/Projects/hub2'), false);
  assert.equal(at('/Users/me/Projects/app-a'), false);
  assert.equal(at(''), false);
  assert.equal(at('/Users/me/desk', '~/desk'), true);
  assert.equal(at('/Users/me/Projects/hub', '~/desk'), false);
  assert.equal(isHubRow(null, { local: 'my-linux' }), false);
  // 設定がホームの下の絶対パスでも、ほかのマシンの行と比べられる。同じマシンの行は isHubCwd で見る。
  const home = path.join(path.sep, 'home', 'me');
  assert.equal(isHubRow({ machine: 'my-mac', cwd: '/Users/me/desk' }, { local: 'my-linux', home, hubCwd: path.join(home, 'desk') }), true);
  assert.equal(isHubRow({ machine: 'my-linux', cwd: path.join(home, 'Projects', 'hub') }, { local: 'my-linux', home }), true);
  assert.equal(isHubRow({ machine: 'my-linux', cwd: path.join(home, 'Projects', 'app-a') }, { local: 'my-linux', home }), false);
});
