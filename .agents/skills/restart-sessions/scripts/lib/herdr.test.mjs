// node --test lib/herdr.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { backgroundHintFromScreen, draftIsRequest } from './herdr.mjs';

const request = '@/tmp/handoff-with-guide.md このセッション自身の再起動です。資料の先頭の「自己再起動の手順」に従うこと。';

test('入力欄に残った依頼は、折り返して改行や字下げが入っても依頼と見る', () => {
  assert.ok(draftIsRequest(request, request));
  assert.ok(draftIsRequest('@/tmp/handoff-with-guide.md このセッション自身の再起動です。資料の先頭の「自己再起動の手順」\n  に従うこと。', request));
});

test('空の入力欄・依頼と違う文は依頼と見ない', () => {
  assert.equal(draftIsRequest('', request), false);
  assert.equal(draftIsRequest(null, request), false);
  assert.equal(draftIsRequest('別の書きかけ', request), false);
  assert.equal(draftIsRequest('@/tmp/handoff-with-guide.md', request), false);
  assert.equal(draftIsRequest('に従うこと。', request), false);
});

const screenWith = (modeLine) => [
  '* Wrangling… (19s)',
  '',
  '──────────────── name ─',
  '❯ ',
  '────────────────',
  '  Model: Opus | Ctx Used: 22.0% | cwd: .../repo',
  modeLine,
].join('\n');

test('モードラインのバックグラウンドの処理を、2.1.353 より前の形と後の形のどちらでも見つける', () => {
  for (const line of [
    '  ⏵⏵ auto mode on · 1 shell · esc to interrupt · ↓ to manage',
    '  ⏵⏵ auto mode on · 2 shells · ← for agents',
    '  ⏵⏵ auto mode on · 1 monitor · ← for agents',
    '  ⏵⏵ auto mode on · 3 background tasks · esc to interrupt · ↓ to manage',
    '  ⏵⏵ auto mode on · 1 background task · ↓ to manage',
    '  ⏵⏵ auto mode on · 2 agents · ← for agents',
    '  ⏵⏵ auto mode on · 2 background shells · ↓ to manage',
    '  ⏵⏵ auto mode on · 2 local agents · ↓ to manage',
    '  ⏵⏵ auto mode on · 3 background t…',
  ]) {
    assert.equal(backgroundHintFromScreen(screenWith(line)), line.trim());
  }
});

test('バックグラウンドの処理が無いモードラインでは null', () => {
  assert.equal(backgroundHintFromScreen(screenWith('  ⏵⏵ auto mode on · ← for agents')), null);
  assert.equal(backgroundHintFromScreen(screenWith('  ⏵⏵ auto mode on (shift+tab to cycle)')), null);
  assert.equal(backgroundHintFromScreen(screenWith('  ⏵⏵ auto mode on · esc to interrupt · ↓ to manage')), null);
});

test('モードラインの下にエージェントの一覧が並んでも、モードラインを読む', () => {
  const line = '  ⏵⏵ auto mode on · 1 background task · ↓ to manage';
  assert.equal(backgroundHintFromScreen(`${screenWith(line)}\n  ⏺ main\n  ◯ general-purpose 3 tasks`), line.trim());
});
