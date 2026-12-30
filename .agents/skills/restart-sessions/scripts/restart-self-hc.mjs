#!/usr/bin/env node
// restart-self.mjs の hc 版。呼び出し元自身のセッションを、hc の新しい端末で立て直す。
// usage: restart-self.mjs [--allow-background] <資料の絶対パス> [name]
//
// 進め方は Herdr 版（restart-self-herdr.mjs）と同じ。新セッションを先に立て、旧の端末を閉じるのは資料を読み終えた新セッションに任せる。
// 起動や読み込みが失敗すれば呼び出し元は生き残る。終了コードと SKIP・FAIL の決まりも同じ。
// Herdr 版との違い:
// - hc は端末を分割しない。同じ cwd に新しい端末を作り、claude を起動のコマンドにして、依頼を claude の引数で渡す
//   （起動したばかりの claude に送った文は落ちることがあると hc の文書にある）。
// - hc は端末の名前を付け替えられず、名前は生きた端末の間で一意なので、旧の端末が生きている間は同じ名前を使えない。
//   新しい端末の名前は lib/hc.mjs の successorName（`<名前>` と `<名前>-2` を行き来する）。2つ目の引数で渡せばその名前にする。
// - 新しい端末は呼び出し元の子にしない（--no-parent）。子にすると、新セッションが旧の端末を閉じたときに自分も終わる。

import { basename, isAbsolute } from 'node:path';

import { DIALOG_STOP_MESSAGE, dialogOpen, draftPresentMessage, draftUnreadableMessage, selfBackgroundStopMessage } from './lib/screen.mjs';
import { reporter } from './lib/cli.mjs';
import { handoffProblem, selfRestartArgs } from './lib/handoff.mjs';
import {
  backgroundWorkHint,
  claudeFlagsOf,
  cwdOf,
  draftFromHcScreen,
  hcError,
  isClaude,
  liveNames,
  lastStartNote,
  NAME_PATTERN,
  noSelfMessage,
  noSessionMessage,
  notClaudeMessage,
  readScreen,
  resumeCommand,
  selfId,
  sessionOf,
  silentNote,
  slugName,
  startClaude,
  successorName,
  terminalInfo,
  waitForStart,
} from './lib/hc.mjs';
import { paceNote } from './lib/pace.mjs';
import { moveRow } from './lib/fleet.mjs';
import { attachGuide, selfRestartRequest, selfRestartSteps } from './lib/prompts.mjs';

const { log, skip, fail } = reporter('restart-self');
const { allowBackground, handoff, nameArg } = selfRestartArgs(process.argv.slice(2), skip);

// --- 何かを変える前に、確かめられることは全部ここで確かめる ---

const problem = handoffProblem(handoff, '新セッション');
if (problem) skip(problem);

const self = selfId();
const info = self ? terminalInfo(self) : null;
if (!info) skip(noSelfMessage(self));
// セッションIDは、資料が渡らなかったときに戻る手がかり。引けなければ止める。
const sid = sessionOf(info);
if (!sid) skip(noSessionMessage(`自分の端末 ${self}`));
// 時間がかかりうるので、照合の前に済ませる
const note = paceNote(self);

// 新セッションに旧の端末を閉じさせるので、claude 以外から呼ばれると無関係の端末を閉じさせることになる。
if (!isClaude(info)) skip(notClaudeMessage(info));

// 新しい端末は「このセッションと同じ場所」で起動する。別の場所で起動すると、CLAUDE.md も AGENTS.md も読まないセッションができる。
const cwd = cwdOf(info);
if (!isAbsolute(cwd)) skip('端末の cwd を hc から取れない。新しい端末をどこで起動するか決められないので止まる');

// 呼び出し元への依頼は名前で届くので、名前はできるだけ保つ（行き来する2つの名前のどちらか）。
const taken = liveNames();
if (taken === null) skip(`hc の端末の一覧を取得できない（${hcError()}）`);
const base = info.name || slugName(basename(cwd));
// 代わりの名前がどれも使われていれば ''（名前を付けずに起動する）。
const name = nameArg ?? successorName(base, taken);
if (name && !NAME_PATTERN.test(name)) skip(`hc の名前の規則（英小文字・数字と _ - のみ・32字以内）に合わない: ${name}。2つ目の引数で名前を渡すこと`);
if (name && taken.has(name)) skip(`名前 ${name} はほかの端末が使用中。別の名前を2つ目の引数で渡すこと`);

// 自分の申告は記憶違いで実際の追跡と食い違いうるので、旧の端末を道連れにする前にモードラインで照合する（Herdr 版と同じ）。
const screen = readScreen(self);
if (dialogOpen(screen)) skip(DIALOG_STOP_MESSAGE);
// 入力欄の書きかけは、旧の端末と一緒に消える。薄字の候補は手番の間は出ないので、呼び出し元が作業中の今は、字があれば書きかけとみなす。
const draft = draftFromHcScreen(screen);
if (draft === null) skip(draftUnreadableMessage(`自分の端末 ${self}`, '端末', hcError()));
if (draft) skip(draftPresentMessage(`自分の端末 ${self}`, draft));

if (!allowBackground) {
  const hint = backgroundWorkHint(self);
  if (hint) {
    skip(selfBackgroundStopMessage(hint, '端末'));
  }
}

// 起動の --model・--effort は旧の端末から引き継ぐ（/model で後から変えた分は引き継げない）。
const flags = claudeFlagsOf(info);
const steps = selfRestartSteps({
  where: `hc の端末 ${self}`,
  sid,
  close: `'hc kill ${self}' のあと 'hc rm ${self}' で前セッションの端末を閉じる`,
  old: '旧の端末',
  // 動き出した後は旧の端末が閉じられるので、状態を知らせない claude（lib/hc.mjs の silentNote）かは、新セッションに見させる。
  also: `。自分の端末（環境変数 HC_TERMINAL_ID の値）を 'hc get --json <端末>' で引き、reported が false なら、状態が hc に伝わらず、問いが入力待ちとして出ないので、claude を終わらせてから、このマシンで「${resumeCommand({ cwd, name, flags, sid: '<新セッションのID>' })}」を実行すると直ることも伝える（<新セッションのID> は、前セッションのものでなく、環境変数 CLAUDE_CODE_SESSION_ID の値に置き換える）`,
});
const { path: sent, error: guideProblem } = attachGuide(handoff, note, steps);
if (guideProblem) skip(guideProblem);

const request = selfRestartRequest(sent);
if (flags.length) log(`旧の端末の起動の引数を引き継ぐ: ${flags.join(' ')}`);
const created = startClaude({ cwd, name, request, replaces: info.address, flags });
if (lastStartNote()) log(lastStartNote());
if (!created) skip(`新しい端末で claude を起動できなかった（${hcError()}）。何も変えていない`);
log(`新しい端末 ${created}${name ? `（${name}）` : ''}`);

// --- ここから先は、失敗したら何が残ったかを必ず伝える ---

// 起動に失敗しても新しい端末は閉じない。信頼ダイアログのように「ユーザーがその端末で答えれば進む」種類の失敗があり、
// 閉じると答えようとした画面が目の前で消える（Herdr 版と同じ。2026-09-12 に実際に起こしている）。
const started = waitForStart(created);
if (started.result === 'exited') {
  fail(`新しい端末 ${created} の claude がすぐに終わった（終了コード ${started.info?.exit_code ?? '不明'}）。'hc read ${created}' で理由を見て、'hc rm ${created}' で外してから呼び直す。旧セッションはそのまま`);
}
// 一覧の行を新しい端末へ移す（親子のつながりと作業の題を、立て直した後のセッションへ引き継ぐ）。記録できなくても立て直しは進める。
moveRow({ from: self, to: created, sid, name }, log);
if (started.result === 'blocked') {
  fail(
    `新しい端末 ${created} がダイアログで止まっている。端末で答えれば資料を読み始め、読み終えたら旧の端末を閉じる。呼び直さない（端末が増える）。` +
      `やめるなら 'hc kill ${created}' と 'hc rm ${created}' で閉じる。旧セッションはそのまま`,
  );
}
if (started.result !== 'started') {
  const reason = hcError() || '60秒たっても動き出さない';
  const silent = silentNote(created, sessionOf(terminalInfo(created)));
  if (silent) log(silent);
  fail(
    `新しい端末 ${created} の新セッションが資料を読み始めたのを確かめられない（${reason}）。呼び直さない（端末が増える）。` +
      `'hc read ${created}' で画面を見て、ダイアログには答え、入力欄に依頼が残っていれば Enter を押す（'hc keys ${created} enter'）。claude が終わっていれば 'hc rm ${created}' で外してから呼び直す。旧セッションはそのまま`,
  );
}

process.stdout.write(`OK\t${self}\t${created}\t${name}\t${handoff}\tresume:${sid}\n`);
log('ここで止まる。報告は不要（この先の出力は読まれないまま消える）');
