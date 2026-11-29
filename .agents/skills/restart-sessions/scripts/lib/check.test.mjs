// node --test lib/check.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { checksDir, claudeArgs, dirsUpTo, markUncheckedUsed, codexArgs, combineVerdict, fillTemplate, formatGaps, lastFailure, parseClaudeOutput, prUrlsIn, sinceOf, VERDICT_SCHEMA } from './check.mjs';

test('テンプレートは1回で埋め、値の中の {{…}} は埋め直さない。知らない名前は残す', () => {
  assert.equal(fillTemplate('a {{x}} b {{y}} {{z}}', { x: '{{y}}', y: 'Y' }), 'a {{y}} b Y {{z}}');
});

test('開始時刻は最初に読める記録の時刻。引き継いだセッションは24時間さかのぼる', () => {
  const lines = ['not json', JSON.stringify({ type: 'x' }), JSON.stringify({ timestamp: '2026-11-29T03:00:00.000Z' }), JSON.stringify({ timestamp: '2026-11-29T04:00:00.000Z' })];
  assert.equal(sinceOf(lines), '2026-11-29T03:00:00.000Z');
  assert.equal(sinceOf(lines, { inherited: true }), '2026-11-28T03:00:00.000Z');
  assert.equal(sinceOf(['']), null);
});

test('PR の URL を重なりなく出た順に拾う', () => {
  const text = 'https://github.com/o/r/pull/12 と https://github.com/o/r-2/pull/3、また https://github.com/o/r/pull/12/files';
  assert.deepEqual(prUrlsIn(text), ['https://github.com/o/r/pull/12', 'https://github.com/o/r-2/pull/3']);
});

test('どの件も止める判定でなければ合格。済んでいない・根拠が無い件があれば止める', () => {
  const ok = combineVerdict({ request: 'r', notes: '', items: [{ condition: 'a', status: 'met', evidence: 'e' }, { condition: 'b', status: 'handed', evidence: 'e' }, { condition: 'c', status: 'user_decided', evidence: 'e' }] });
  assert.equal(ok.pass, true);
  assert.equal(ok.gaps.length, 0);
  const ng = combineVerdict({ request: 'r', notes: '', items: [{ condition: 'a', status: 'met', evidence: 'e' }, { condition: 'b', status: 'not_met', evidence: 'x' }, { condition: 'c', status: 'unknown', evidence: 'y' }] });
  assert.equal(ng.pass, false);
  assert.equal(formatGaps(ng), '- [済んでいない] b（x）\n- [根拠が見つからない] c（y）');
});

test('件が無い・状態が知らない値・形が違う答えは、確かめていないものとして null', () => {
  assert.equal(combineVerdict(null), null);
  assert.equal(combineVerdict({ items: [] }), null);
  assert.equal(combineVerdict({ items: [{ condition: 'a', status: 'done', evidence: '' }] }), null);
  assert.equal(combineVerdict({ items: 'x' }), null);
  assert.equal(combineVerdict({ items: [{ condition: 'a', status: 'handed', evidence: ' ' }] }), null, '通す判定で根拠が空の件は退ける');
  const bare = combineVerdict({ items: [{ condition: 'a', status: 'not_met', evidence: '' }] });
  assert.equal(bare.pass, false, '止める判定は根拠が空でも止める');
  assert.equal(formatGaps(bare), '- [済んでいない] a（確かめ役は根拠を書いていない）');
  assert.equal(formatGaps(combineVerdict({ items: [{ condition: 'a', status: 'unknown' }] })), '- [根拠が見つからない] a（確かめ役は根拠を書いていない）');
  assert.equal(combineVerdict({ items: [{ condition: '', status: 'met', evidence: 'e' }] }), null, '条件が空の件は退ける');
});

test('Codex の形は全部の項目を required にし、余計な項目を許さない', () => {
  const walk = (schema) => {
    if (schema.type === 'object') {
      assert.equal(schema.additionalProperties, false);
      assert.deepEqual([...schema.required].sort(), Object.keys(schema.properties).sort());
      Object.values(schema.properties).forEach(walk);
    }
    if (schema.type === 'array') walk(schema.items);
  };
  walk(VERDICT_SCHEMA);
});

test('Codex は読み取りだけで、ユーザーの設定を読まず、認証の置き場は auth.json の有無で決める。Windows ではサンドボックスを unelevated にする', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'check-test-'));
  try {
    const mac = codexArgs({ cwd: '/w', schemaFile: 's', resultFile: 'r', platform: 'darwin', home });
    assert.deepEqual(mac.slice(0, 3), ['exec', '-s', 'read-only']);
    assert.ok(mac.includes('--ignore-user-config'));
    assert.ok(mac.includes('cli_auth_credentials_store=keyring'));
    assert.ok(!mac.includes('windows.sandbox=unelevated'));
    assert.ok(!mac.some((arg) => /dangerously|full-auto|yolo|danger-full-access/.test(arg)));
    assert.equal(mac.at(-1), '-');
    fs.mkdirSync(path.join(home, '.codex'));
    fs.writeFileSync(path.join(home, '.codex', 'auth.json'), '{}');
    const linux = codexArgs({ cwd: '/w', schemaFile: 's', resultFile: 'r', platform: 'linux', home });
    assert.ok(linux.includes('cli_auth_credentials_store=file'));
    assert.ok(codexArgs({ cwd: 'C:\\w', schemaFile: 's', resultFile: 'r', platform: 'win32', home }).includes('windows.sandbox=unelevated'));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('claude -p は safe-mode で、道具は読むものと git の読み取りだけ（branch は許さず、--output は断る）。--allowedTools は最後に置く', () => {
  const args = claudeArgs({ schema: VERDICT_SCHEMA });
  assert.ok(!args.some((arg) => /git (-C|branch)/.test(arg)));
  assert.deepEqual(args.slice(args.indexOf('--disallowedTools') + 1, args.indexOf('--disallowedTools') + 4), ['Bash(*--ou*)', 'Bash(*--ext*)', 'Bash(*--textc*)']);
  assert.ok(args.includes('--safe-mode'));
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'dontAsk');
  const allowed = args.slice(args.indexOf('--allowedTools') + 1);
  assert.ok(allowed.length > 3);
  assert.ok(allowed.every((tool) => /^(Read|Grep|Glob|Bash\(git (log|show|status|diff) \*\))$/.test(tool)));
});

test('claude -p の出力から structured_output を取り出す。エラー・欠け・JSON でない出力は null', () => {
  assert.deepEqual(parseClaudeOutput(JSON.stringify({ is_error: false, structured_output: { items: [] } })), { items: [] });
  assert.equal(parseClaudeOutput(JSON.stringify({ is_error: true, structured_output: { items: [] } })), null);
  assert.equal(parseClaudeOutput(JSON.stringify({ is_error: false })), null);
  assert.equal(parseClaudeOutput('oops'), null);
});

test('--unchecked を許すのは、最後の回で確かめ役が落ちたときだけ', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'check-test-'));
  try {
    assert.equal(lastFailure('s1', home), null);
    fs.mkdirSync(checksDir('s1', home), { recursive: true });
    const last = path.join(checksDir('s1', home), 'last.json');
    fs.writeFileSync(last, JSON.stringify({ outcome: 'failed', reason: 'Codex が答えなかった' }));
    assert.deepEqual(lastFailure('s1', home), { reason: 'Codex が答えなかった', time: '' });
    markUncheckedUsed('s1', home);
    assert.equal(lastFailure('s1', home), null, '了承を使ったら、もう通らない');
    fs.writeFileSync(last, JSON.stringify({ outcome: 'gaps' }));
    assert.equal(lastFailure('s1', home), null);
    fs.writeFileSync(last, JSON.stringify({ outcome: 'running' }));
    assert.equal(lastFailure('s1', home), null);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('指示ファイルを探す階層は、cwd から git のルートまで。ルートが祖先でなければ cwd とルートの2つ', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'check-dirs-')));
  try {
    fs.mkdirSync(path.join(root, 'r', 'a', 'b'), { recursive: true });
    fs.symlinkSync(path.join(root, 'r'), path.join(root, 'link'));
    const r = path.join(root, 'r');
    assert.deepEqual(dirsUpTo(path.join(r, 'a', 'b'), r), [path.join(r, 'a', 'b'), path.join(r, 'a'), r]);
    assert.deepEqual(dirsUpTo(r, r), [r]);
    assert.equal(dirsUpTo(path.join(r, 'a', 'b'), r.toUpperCase(), 'darwin').length, 3, '大文字と小文字を区別しないファイルシステムでは、そろえて比べる');
    assert.deepEqual(dirsUpTo(path.join(root, 'link', 'a'), r), [path.join(r, 'a'), r], 'symlink を通った cwd も実パスで比べる');
    assert.deepEqual(dirsUpTo(path.join(root, 'r', 'a'), path.join(root, 'elsewhere')), [path.join(r, 'a'), path.join(root, 'elsewhere')], '祖先でなければ両方');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
