#!/usr/bin/env node
// 自分で再起動する条件に当たったら、手番の終わったセッションを起こして知らせる見張り。Stop の hook として、裏で動かす（hc のみ）。
// usage: watch-self-restart.mjs [--quiet <秒>] [--poll <秒>]   標準入力に Stop の hook の入力
//
// 登録の仕方は README.md「自分で再起動する見張り」。登録した設定を読むセッションだけで動く。
// 条件（どちらか）と、起こされたセッションがすることは restart-self.md「見張りに起こされたとき」。
//
// - 手番が終わるたびに1つ起動し、同じ端末の前の見張りは、次の見張りが始まると自分で終わる。
// - 手番のない時間が --quiet（既定 600 秒）続くまで待つ。ユーザーが返答を読んでいる・続けて話している間に再起動しないため。
// - 条件に当たるまで --poll（既定 60 秒）ごとに見続ける。最後の子は、結果を返した後に端末を閉じるので、手番の終わりに一度見るだけでは数え損ねる。
// - 起こすのは、誰かが話した手番の後に1回だけ（lib/self-restart.mjs の shouldWatch）。
// - 再起動はしない。問いが残っていないかなど、画面や記録から決められないことは、起こされたセッションが判断する。
// 終了コード: 2 は起こした（stderr の文がセッションに渡る。asyncRewake の決まり）。0 は起こさずに終わった。1 は SKIP（使い方の誤りなど）。

import { randomUUID } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { reporter } from './lib/cli.mjs';
import { draftFromHcScreen, hcErrorKind, isClaude, readScreen, selfId, sessionOf, settledDraft, terminalInfo } from './lib/hc.mjs';
import { aloneAfterWork, readTranscript, shouldWatch, trackQuiet } from './lib/self-restart.mjs';

const { skip } = reporter('watch-self-restart');
const USAGE = 'usage: watch-self-restart.mjs [--quiet <秒>] [--poll <秒>]（標準入力に Stop の hook の入力）';
const seconds = { '--quiet': 600, '--poll': 60 };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 2) {
  if (!(argv[i] in seconds)) skip(`知らない引数 ${argv[i]}。${USAGE}`);
  const value = Number(argv[i + 1]);
  if (!(value > 0)) skip(`${argv[i]} は 0 より大きい秒数にする。${USAGE}`);
  seconds[argv[i]] = value;
}

const self = selfId();
// hc の端末でないか、claude -p（端末の環境変数を引き継いで動く）なら、立て直す端末が無い。
if (!self || /^sdk/.test(process.env.CLAUDE_CODE_ENTRYPOINT ?? '')) process.exit(0);

let input;
try {
  input = JSON.parse(readFileSync(0, 'utf8'));
} catch (error) {
  skip(`標準入力を Stop の hook の入力として読めない（${error.message}）。${USAGE}`);
}
const { session_id: sessionId, transcript_path: transcriptPath, stop_hook_active: stopHookActive } = input ?? {};
if (!sessionId || !transcriptPath) skip(`標準入力に session_id と transcript_path が無い。${USAGE}`);

// 同じ端末の見張りどうしの引き継ぎ。/clear の後の見張りも前のものを終わらせるよう、セッションIDでなく端末で分ける。
const MARK = path.join(tmpdir(), `claude-self-restart-${self.replace(/[^\w-]/g, '_')}.json`);
const readMark = () => {
  try {
    return JSON.parse(readFileSync(MARK, 'utf8'));
  } catch {
    return null;
  }
};
if (!shouldWatch(readMark(), { sessionId, stopHookActive })) process.exit(0);
const token = randomUUID();
const saveMark = (extra = {}) => writeFileSync(MARK, JSON.stringify({ token, ...extra }));
saveMark();
// 印のファイルが消えた（一時フォルダの掃除など）だけなら、続ける。
const superseded = () => (readMark()?.token ?? token) !== token;

// 会話の記録は大きくなるので、書き足されたときだけ読み直す。読めなければ null。
let transcript = { size: -1, facts: null };
function transcriptFacts() {
  try {
    const { size } = statSync(transcriptPath);
    if (size !== transcript.size) transcript = { size, facts: readTranscript(readFileSync(transcriptPath, 'utf8')) };
    return transcript.facts;
  } catch {
    return null;
  }
}

let quiet = null;
let aloneSeen = 0;
let knownDraft = '';
for (;;) {
  await delay(seconds['--poll'] * 1000);
  if (superseded()) process.exit(0);
  const info = terminalInfo(self);
  if (info ? !isClaude(info) : hcErrorKind() === 'not_found') process.exit(0);
  quiet = trackQuiet(quiet, info, Date.now());
  if (quiet.since === null || Date.now() - quiet.since < seconds['--quiet'] * 1000) {
    aloneSeen = 0;
    continue;
  }
  const facts = transcriptFacts();
  if (!facts) continue;
  const reasons = [];
  if (facts.compacts > 0) reasons.push(`この会話で auto-compact が ${facts.compacts} 回あった`);
  // 並びから一時落ちただけのセッションを「いない」と読まないよう、続けて2回そうだったときに数える。
  aloneSeen = aloneAfterWork({ self, sessionId, startedAt: facts.startedAt }) ? aloneSeen + 1 : 0;
  if (aloneSeen >= 2) reasons.push('ほかの claude のセッションがどのマシンにもなくなった');
  if (!reasons.length) continue;

  // 入力欄の書きかけは、端末と一緒に消える。確かめには1字打つので、同じ書きかけには繰り返さない。
  const draft = draftFromHcScreen(readScreen(self));
  if (draft === null || (draft && draft === knownDraft)) continue;
  // /clear などで端末の会話が替わっていれば、この見張りの材料は古い。
  const now = sessionOf(info);
  if (now && now !== sessionId) process.exit(0);
  if (!now) continue;
  if (draft) {
    const settled = settledDraft(self);
    if (settled === null) {
      // 入力欄が元のままなら、画面を読み損ねただけなので見直す。変わっていれば、確かめに打った字が残ったかもしれない。
      // 見直すたびに打って字を増やさないよう、見張りをやめる（次の手番の終わりに、また始まる）。
      if (draftFromHcScreen(readScreen(self)) === draft) continue;
      process.exit(0);
    }
    if (settled) {
      knownDraft = draft;
      continue;
    }
  }
  // 調べている間に手番が始まっていれば、終わるのを待ち直す。
  if (superseded()) process.exit(0);
  const again = trackQuiet(quiet, terminalInfo(self), Date.now());
  if (again.since !== quiet.since) {
    quiet = again;
    continue;
  }
  saveMark({ firedFor: sessionId });
  const guide = fileURLToPath(new URL('../restart-self.md', import.meta.url));
  process.stderr.write(`自分で再起動する条件に当たった（${reasons.join('。')}）。${guide} の「見張りに起こされたとき」を Read し、そのとおりにする。\n`, () => process.exit(2));
  await new Promise(() => {});
}
