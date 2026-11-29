// node --test lib/exit.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { askedSince, exitLogLine, hubNoticeProblem, isHubCwd, parseExitArgs, remainderProblem, sendMessageProblem } from './exit.mjs';

test('引数は --allow-background・--unchecked・--check-only と要約。要約が空なら null', () => {
  assert.deepEqual(parseExitArgs(['PR #12 をマージ', '済み']), { allowBackground: false, unchecked: false, checkOnly: false, summary: 'PR #12 をマージ 済み' });
  assert.deepEqual(parseExitArgs(['--allow-background', 'x']), { allowBackground: true, unchecked: false, checkOnly: false, summary: 'x' });
  assert.deepEqual(parseExitArgs(['--unchecked', 'x']), { allowBackground: false, unchecked: true, checkOnly: false, summary: 'x' });
  assert.deepEqual(parseExitArgs(['--check-only', 'x']), { allowBackground: false, unchecked: false, checkOnly: true, summary: 'x' });
  assert.equal(parseExitArgs([]), null);
  assert.equal(parseExitArgs(['--allow-background', '  ']), null);
});

test('記録の1行は TSV（時刻・端末名・cwd・セッションID・要約・確かめの結果）で、タブと改行は空白にする', () => {
  const line = exitLogLine({ time: new Date('2026-11-25T01:02:03.000Z'), name: 'knowledge-4b', cwd: '/w', sid: 'abc', summary: '調査\tを終えた\n報告済み', check: '確かめ: 合格\t(codex)' });
  assert.equal(line, '2026-11-25T01:02:03.000Z\tknowledge-4b\t/w\tabc\t調査 を終えた 報告済み\t確かめ: 合格 (codex)\n');
  assert.equal(line.trimEnd().split('\t').length, 6);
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
  assert.match(sendMessageProblem([use('s1', 'rencon-d6', 'm1'), bash('m1')], '返信は未達'), /結果がまだ会話ログに無い/);
});

test('前の手番の SendMessage に結果が残っていなければ、「返信は未達」と書けば通す', () => {
  const lines = [use('s1', 'rencon-d6', 'm1'), bash('m2')];
  assert.match(sendMessageProblem(lines, '済み'), /結果が会話ログに残っていない/);
  assert.equal(sendMessageProblem(lines, '済み。返信は未達'), null);
});

test('success:false なら止め、送り直して届けば止めない', () => {
  const refused = { success: false, message: "No agent is named 'rencon-d6' exactly. Re-send with the ref" };
  assert.match(sendMessageProblem([use('s1', 'rencon-d6'), result('s1', refused)]), /届いていない.*Re-send with the ref/);
  const ok = { success: true, message: '"x" → rencon-d6/mac (a Claude session on another machine, over Remote Control; not confirmed read)' };
  assert.equal(sendMessageProblem([use('s1', 'rencon-d6'), result('s1', refused), use('s2', 'rencon-d6/mac [b33426]'), result('s2', ok)]), null);
});

test('queued のときは、要約に「返信は未達」とあれば止めない。題や宛名の語では queued と見ない', () => {
  const queued = { success: true, message: 'not confirmed read; it is offline right now — delivery is queued until that machine reconnects' };
  const lines = [use('s1', 'rencon-63/mac'), result('s1', queued)];
  assert.match(sendMessageProblem(lines, '確かめを終えた'), /queued/);
  assert.equal(sendMessageProblem(lines, '確かめを終えた。返信は未達のおそれ（queued）'), null);
  // 題に queued の語があっても、届いていれば止めない。
  const delivered = { success: true, message: '"merge queued" → rencon-d6/mac (a Claude session on another machine, over Remote Control; not confirmed read)' };
  assert.equal(sendMessageProblem([use('s1', 'rencon-d6/mac'), result('s1', delivered)], '済み'), null);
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

test('残り: の各件が → <引き受け手> で終わらなければ止める。残りが無い要約は通す', () => {
  assert.equal(remainderProblem('PR #12 をマージ'), null);
  assert.equal(remainderProblem('PR #12 をマージ。残り: Nano の確かめ → rencon-24/x1；Aero の入れ直し → hub'), null);
  assert.equal(remainderProblem('調査を終えた。残り：メール5件の片付け → ユーザー; a への返信は未達（相手が終了済み） → hub'), null);
  // 2026-11-29 に、引き受け手の無い残りを書いたまま終わったセッションの要約。
  const incident =
    'rencon の PR #119 をマージ。残り: マージ前の Aero・Nano の確認を飛ばした（マージ後に Aero で check.sh は合格、Nano は未実施）。Aero・Nano の常用版の入れ直しは未依頼（両方の rencon のセッションが不在）';
  assert.match(remainderProblem(incident), /で終わらない件がある/);
  assert.match(remainderProblem('残り: A → hub；B は未依頼'), /「B は未依頼」/);
  assert.doesNotMatch(remainderProblem('残り: A → hub；B は未依頼'), /「A → hub」/);
  assert.match(remainderProblem('残り: A →'), /で終わらない件/);
  assert.match(remainderProblem('PR をマージ。残り:'), /件が無い/);
});

test('残り: の件は止まる側に倒して読む', () => {
  // 見出しの前の文字を問わない。
  assert.match(remainderProblem('PR をマージ、残り: Nano の確認'), /で終わらない件/);
  assert.match(remainderProblem('完了残り: Nano の確認'), /で終わらない件/);
  // ASCII の ;・。・箇条書きの - でも割り、まとまった件が1つの矢印で通らない。
  assert.match(remainderProblem('残り: A → hub; B の確認'), /「B の確認」/);
  assert.match(remainderProblem('残り: A の再起動が未済。B の確認 → hub'), /「A の再起動が未済」/);
  assert.match(remainderProblem('残り: - A の再起動が未済 - B の確認 → hub'), /「A の再起動が未済」/);
  // 矢印の後ろが件の終わりまで1語でなければ止める（後ろに続く文の矢印で通らない）。
  assert.match(remainderProblem('残り: A が未済、なお X → Y に改名した'), /で終わらない件/);
  for (const owner of ['！', '…', '-', '）', '→', '？']) assert.match(remainderProblem(`残り: A が未済 → ${owner}`), /で終わらない件/, owner);
  // 矢印の前に空白が要る（名前の変更の foo→bar を引き受け手と読まない）。
  assert.match(remainderProblem('残り: 設定の名前を確かめていない foo→bar'), /で終わらない件/);
  assert.match(remainderProblem('残り: → hub'), /で終わらない件/);
  assert.match(remainderProblem('残り: 確認 →hub'), /で終わらない件/);
  // 見出しのコロンの前の空白を許す。
  assert.match(remainderProblem('PR をマージ。残り : Nano の確認'), /で終わらない件/);
  // 最初の見出しで読むので、後の件の中の語で見出しが動かない。
  assert.match(remainderProblem('残り: A（未依頼）；B の 残り: 3件 → x'), /「A（未依頼）」/);
  // -> は引き受け手の印にしない（コマンドや名前の変更に出る）。
  assert.match(remainderProblem('残り: a への返信は未達 -> hub'), /矢印は `→`/);
  // バッククォートの中は伏せる: 語の引用は見出しにならず、中の ; では割らない。
  assert.equal(remainderProblem('`残り:` の書き方を直した。完了'), null);
  assert.equal(remainderProblem('`残り:` の書き方を直した。残り: hub の再起動 → hub'), null);
  assert.equal(remainderProblem('残り: Nano で `rm a; ls b` を流す → rencon-24/x1'), null);
  assert.equal(remainderProblem('残り: Nano の確認 → `rencon-24/x1`'), null);
  assert.match(remainderProblem('残り: Nano で `rm a; ls b` を流す'), /「Nano で CODE を流す」/);
  // バッククォートの数が奇数なら伏せない（本文の残りを伏せて通さない）。
  assert.match(remainderProblem('`foo を直した。残り: B は未依頼；A → `x`'), /「B は未依頼」/);
});

test('→ hub の件があれば、hub へ届いた SendMessage が会話ログに無いと止める', () => {
  const summary = 'PR をマージ。残り: rencon-71/aero への返信は未達（相手が終了済み） → hub';
  const sent = { success: true, message: 'sent' };
  assert.equal(hubNoticeProblem([other], 'PR をマージ'), null);
  assert.equal(hubNoticeProblem([other], 'PR をマージ。残り: Nano の確かめ → rencon-24/x1'), null);
  assert.match(hubNoticeProblem([other], summary), /hub へ届いた SendMessage が無い/);
  // ほかの相手に送っただけでは足りない。
  assert.match(hubNoticeProblem([use('s1', 'rencon-71/aero'), result('s1', sent)], summary), /hub へ届いた/);
  // hub に届けば通す。名前はマシン名が後ろでも前でもよい。
  assert.equal(hubNoticeProblem([use('s1', 'hub-55/mac'), result('s1', sent)], summary), null);
  assert.equal(hubNoticeProblem([use('s1', 'mac/hub-55'), result('s1', sent)], summary), null);
  // 結果がまだ無い・届かなかった hub への呼び出しは数えない。
  assert.match(hubNoticeProblem([use('s1', 'hub-55/mac')], summary), /hub へ届いた/);
  assert.match(hubNoticeProblem([use('s1', 'hub-55/mac'), result('s1', { success: false, message: 'no such agent' })], summary), /hub へ届いた/);
  // 引き受け手の語として hub を見る（件の中の hub の語では反応しない）。
  assert.equal(hubNoticeProblem([other], '残り: hub の CLAUDE.md の読み直し → ユーザー'), null);
  assert.match(hubNoticeProblem([other], '残り: Aero の入れ直し → hub-55/mac'), /hub へ届いた/);
  assert.match(hubNoticeProblem([other], '残り: 返信は未達 → mac/hub-55'), /hub へ届いた/);
  assert.match(hubNoticeProblem([other], '残り: 返信は未達 → hub）'), /hub へ届いた/);
  assert.equal(hubNoticeProblem([use('s1', 'hub/mac'), result('s1', sent)], summary), null);
  assert.equal(hubNoticeProblem([use('s1', 'hub'), result('s1', sent)], summary), null);
  assert.equal(hubNoticeProblem([other], '残り: 確かめ → hubble'), null);
});

test('--unchecked の了承: 時刻より後の AskUserQuestion で「確かめずに閉じる」が選ばれていれば true', () => {
  const ask = (id, timestamp) => JSON.stringify({ type: 'assistant', timestamp, message: { id: `m-${id}`, content: [{ type: 'tool_use', id, name: 'AskUserQuestion', input: {} }] } });
  const answer = (id, chosen, extra = {}) => JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: `Your questions have been answered: "閉じてよいですか？"="${chosen}". You can now continue.`, ...extra }] } });
  const since = '2026-11-29T04:00:00.000Z';
  const after = '2026-11-29T04:01:00.000Z';
  assert.equal(askedSince([ask('a', after), answer('a', '確かめずに閉じる (Recommended)')], since), true);
  assert.equal(askedSince([ask('a', after), answer('a', '確かめずに閉じる')], since), true);
  assert.equal(askedSince([ask('a', after), answer('a', '閉じずに待つ')], since), false, 'ほかの選択肢は了承でない');
  assert.equal(askedSince([ask('a', after), answer('a', '確かめずに閉じるのは待つ')], since), false, '前方一致では通さない');
  assert.equal(askedSince([ask('a', after), answer('a', '確かめずに閉じる', { is_error: true })], since), false, '断られた問いは数えない');
  assert.equal(askedSince([ask('a', '2026-11-29T03:59:00.000Z'), answer('a', '確かめずに閉じる')], since), false, '失敗より前の問いは数えない');
  assert.equal(askedSince([ask('a', after)], since), false, '答えの無い問いは数えない');
  assert.equal(askedSince([ask('a', after), answer('a', '確かめずに閉じる')], ''), false, '時刻が読めなければ通さない');
});
