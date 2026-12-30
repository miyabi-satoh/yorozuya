import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./extract-transcript.mjs', import.meta.url));
const sid = '01234567-89ab-cdef-0123-456789abcdef';
function extract(records) {
  const home = mkdtempSync(join(tmpdir(), 'transcript-test-'));
  try {
    const dir = join(home, '.claude', 'projects', 'project');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${sid}.jsonl`), records.map((r) => JSON.stringify(r)).join('\n'));
    return execFileSync(process.execPath, [script, sid], { env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: 'utf8' });
  } finally { rmSync(home, { recursive: true, force: true }); }
}
const record = (type, content) => ({ type, message: { content } });

test('選択式の問いと対応する回答を順に残し、他のツールは落とす', () => {
  const output = extract([
    record('assistant', [{ type: 'text', text: '最初' }, { type: 'tool_use', id: 'q1', name: 'AskUserQuestion', input: { questions: [{ question: '進めますか？', options: [{ label: 'はい' }, { label: 'いいえ' }] }] } }, { type: 'tool_use', id: 'b1', name: 'Bash', input: {} }]),
    record('user', [{ type: 'tool_result', tool_use_id: 'b1', content: '除外' }, { type: 'tool_result', tool_use_id: 'q1', content: 'The user answered: "進めますか？"="はい"' }]),
    record('assistant', [{ type: 'tool_use', id: 'q2', name: 'AskUserQuestion', input: { questions: [{ question: '次は？', options: [] }] } }]),
    record('user', [{ type: 'tool_result', tool_use_id: 'q2', is_error: true, content: 'User rejected the request' }]),
  ]);
  assert.match(output, /最初[\s\S]*進めますか？\n- はい\n- いいえ[\s\S]*The user answered:[\s\S]*次は？[\s\S]*User rejected/);
  assert.doesNotMatch(output, /除外/);
});

test('Windows の絶対パスの前の資料を認識する', () => {
  for (const path of ['C:\\missing\\handoff.md', 'C:/missing/handoff.md']) {
    const output = extract([record('user', `@${path} 前セッションの引き継ぎ資料です`)]);
    assert.ok(output.includes(`最初の発言で読んでいた ${path} は、もう無かった`));
  }
});

const queued = (prompt, over = {}) => ({ type: 'attachment', attachment: { type: 'queued_command', prompt, commandMode: 'prompt', ...over } });

test('作業の途中に届いたメッセージを、届いた順に、送り手を分けて残す', () => {
  const output = extract([
    record('user', '最初の依頼'),
    queued('途中の指示', { origin: { kind: 'human' }, source_uuid: 'a' }),
    queued('ほかのセッションの返信', { origin: { kind: 'peer' }, isMeta: true, source_uuid: 'b' }),
    queued('処理が終わった', { commandMode: 'task-notification', source_uuid: 'c' }),
    { type: 'attachment', attachment: { type: 'todo_reminder', prompt: '載せない添付' } },
    queued([{ type: 'text', text: '画像と一緒の指示' }], { origin: { kind: 'human' } }),
    record('assistant', [{ type: 'text', text: '返答' }]),
  ]);
  const heads = [...output.matchAll(/^===== (.*) =====$/gm)].map((m) => m[1]);
  assert.deepEqual(heads, ['ユーザー', 'ユーザー', '他のセッション・サブエージェントからのメッセージ', 'バックグラウンドの処理の知らせ', 'ユーザー', 'アシスタント']);
  assert.match(output, /最初の依頼[\s\S]*途中の指示[\s\S]*ほかのセッションの返信[\s\S]*処理が終わった[\s\S]*画像と一緒の指示[\s\S]*返答/);
  assert.doesNotMatch(output, /載せない添付/);
});

test('途中に届いたメッセージが発言の行にもあれば、1回だけ載せる', () => {
  const output = extract([queued('同じ指示', { origin: { kind: 'human' }, source_uuid: 'a' }), { ...record('user', '同じ指示'), uuid: 'a' }]);
  assert.equal(output.split('同じ指示').length - 1, 1);
});

test('自動の圧縮の要約は載せない', () => {
  const output = extract([record('user', '依頼'), { ...record('user', 'This session is being continued. 要約'), isCompactSummary: true }, record('assistant', '続き')]);
  assert.doesNotMatch(output, /This session is being continued/);
  assert.match(output, /===== ユーザー =====\n\n依頼\n\n===== アシスタント =====\n\n続き/);
});
