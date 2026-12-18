import assert from 'node:assert/strict';
import { test } from 'node:test';
import { backgroundStopMessage, dialogOpen, draftPresentMessage, draftUnreadableMessage, selfBackgroundStopMessage } from './screen.mjs';

test('画面末尾の選択式の問いを検出する', () => {
  assert.equal(dialogOpen('質問\nEnter to select · Esc to cancel\n────\n'), true);
  assert.equal(dialogOpen('Esc to cancel\n会話\n入力欄\n下枠\n状態'), false);
  assert.equal(dialogOpen(null), false);
});

test('止まるときの文は、場所の呼び名だけを変えて hc 版と Herdr 版で同じにする', () => {
  assert.equal(
    backgroundStopMessage('端末 t5', '1 shell'),
    '端末 t5 のモードラインに「1 shell」と出ている。対象の自己申告と食い違っていないか確かめること。対象に TaskStop で止めてもらい、モードラインから消えたのを確かめて同じ引数で呼び直す。--allow-background は、対象がセッションを終えても動かし続けたいと明言した独立したプロセスにだけ使う',
  );
  assert.equal(
    selfBackgroundStopMessage('1 shell', 'ペイン'),
    '自分のモードラインに「1 shell」と出ている。Monitor を TaskStop で止め、走らせ直すコマンドを資料に書いたか確かめること。--allow-background は、ペインを閉じても動き続けると確かめた独立したプロセスにだけ使う（Monitor やシェルはペインと一緒に止まる）',
  );
  assert.equal(draftUnreadableMessage('ペイン p1', 'ペイン', ''), 'ペイン p1 の入力欄を読めない（枠が見つからない）。書きかけがあるかもしれないので止まる。ペインを見ること');
  assert.equal(draftUnreadableMessage('端末 t5', '端末', 'timeout'), '端末 t5 の入力欄を読めない（timeout）。書きかけがあるかもしれないので止まる。端末を見ること');
  assert.equal(
    draftPresentMessage('端末 t5', 'a\n  b'),
    '端末 t5 の入力欄に書きかけがある（「a b」）。ユーザーが打っている最中かもしれないので止まる。送信されるか消えてから呼び直す',
  );
});
