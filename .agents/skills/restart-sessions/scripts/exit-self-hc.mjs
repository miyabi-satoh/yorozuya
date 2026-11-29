#!/usr/bin/env node
// 仕事を終えた呼び出し元自身のセッションが、記録を残して自分の hc の端末を閉じる。
// usage: exit-self.mjs [--allow-background] [--unchecked] [--check-only] <要約（最終報告の1行）>
// --check-only は、終わる前の確かめまで流して結果を出し、記録も書かず端末も閉じない（終了コード 0 は合格）。
//
// 終えてよい条件（終わらないとき）は exit-self.md。ここで確かめるのは機械的に分かること（hc の claude の端末か・hub でないか・モードラインに処理が出ていないか・会話ログの最後の SendMessage が届いたか・要約の残りの各件に引き受け手が書いてあるか・`→ hub` の件を hub へ送ったか）。
// それを通ったら、依頼が済んだか・やり残しが無いかを、作業したセッションとは別の確かめ役に判定させる（lib/check.mjs。exit-self.md「終わる前の確かめ」）。
// 要約は確かめの結果と一緒に ~/.claude/session-exits.log に1行で残す。
// /exit は送らない（終了の確認画面が出ることがある）。切り離したプロセスが 2 秒後に hc kill と hc rm をする。セッションIDは resume できる。
// 終了コード: 0 は閉じる手配を済ませた（この後は何も出力しない）。1 は SKIP（何も変えていない。理由を報告して続ける）。

import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import { loadConfig } from './lib/config.mjs';
import { reporter } from './lib/cli.mjs';
import { UNCHECKED_LABEL, askedSince, closeSelfDetached, exitLogLine, hubNoticeProblem, isHubCwd, parseExitArgs, remainderProblem, sendMessageProblem } from './lib/exit.mjs';
import { formatGaps, lastFailure, markUncheckedUsed, runCheck } from './lib/check.mjs';
import { backgroundWorkHint, claudeBinOf, cwdOf, hcError, isClaude, selfId, sessionOf, terminalInfo } from './lib/hc.mjs';
import { transcriptsOf } from './lib/transcript.mjs';

const { log, skip } = reporter('exit-self');

const args = parseExitArgs(process.argv.slice(2));
if (!args) skip('usage: exit-self.mjs [--allow-background] [--unchecked] [--check-only] <要約（最終報告の1行）>。要約は必須');
const remainder = remainderProblem(args.summary);
if (remainder) skip(remainder);

const self = selfId();
const info = self ? terminalInfo(self) : null;
if (!info) skip(`自分の端末（HC_TERMINAL_ID=${self || '空'}）を hc から引けない（${hcError()}）`);
if (!isClaude(info)) skip(`この端末で動いているのは claude ではない: ${info.foreground?.name ?? '不明'}`);
const cwd = cwdOf(info);
const { config, error: configError } = loadConfig();
if (configError) skip(configError);
if (config.hubCwd !== undefined && (typeof config.hubCwd !== 'string' || !config.hubCwd.trim())) skip('config.local.json の hubCwd は空でないパスにすること');
if (isHubCwd(cwd, homedir(), config.hubCwd)) skip('相談役（hub）のセッションは自分で終わらない');
const sid = sessionOf(info);
if (!sid) skip(`自分の端末 ${self} のセッションIDを claude agents から引けない（${hcError() || '前景の pid に当たる項目が無い'}）。resume の手がかりが無いまま終わらない`);

if (!args.allowBackground) {
  const hint = backgroundWorkHint(self);
  if (hint) {
    skip(
      `自分のモードラインに「${hint}」と出ている。端末を閉じると一緒に止まる。TaskStop で止めて消えたのを確かめてから呼び直す。` +
        `--allow-background は、端末を閉じても動き続けると確かめた独立したプロセスにだけ使う`,
    );
  }
}

// 会話ログ（lib/transcript.mjs）が見つからない・読めなければ、ここでは確かめずに進む（終わる前の確かめが、材料が無いとして落ちる）。
let transcriptLines = null;
const transcript = (() => {
  try {
    return transcriptsOf(sid)[0] ?? null;
  } catch {
    return null;
  }
})();
if (transcript) {
  let lines = null;
  try {
    lines = readFileSync(transcript, 'utf8').split('\n');
  } catch {
    // 読めなければ、見つからないときと同じく確かめずに進む。
  }
  const problem = lines && (sendMessageProblem(lines, args.summary) ?? hubNoticeProblem(lines, args.summary));
  if (problem) skip(problem);
  transcriptLines = lines;
}

// 終わる前の確かめ。--unchecked は、直前の回で確かめ役がどちらも答えず、ユーザーが確かめずに閉じると了承したときだけ使う。
let check;
if (args.unchecked && args.checkOnly) skip('--unchecked と --check-only は一緒に使えない');
if (args.unchecked) {
  const failure = lastFailure(sid);
  if (!failure) {
    skip('--unchecked は、直前の確かめで確かめ役がどちらも答えなかったときにだけ使える。付けずに呼び直す（確かめが流れる）');
  }
  if (!transcriptLines) {
    skip('会話ログが見つからない・読めないので、ユーザーの了承を確かめられず、--unchecked は通らない。端末は残し、そのことをユーザーに伝える');
  }
  if (!askedSince(transcriptLines, failure.time)) {
    skip(`--unchecked の前に、確かめ役が答えなかった後で、確かめずに閉じてよいかを AskUserQuestion でユーザーに聞き（了承の選択肢の名前は「${UNCHECKED_LABEL}」）、ユーザーがそれを選んでから呼び直す`);
  }
  check = `確かめ: 省いた（${failure.reason}。ユーザーの了承）`;
} else {
  log('終わる前の確かめを流す。合格なら端末を閉じる（最大9分30秒）');
  const result = runCheck({ sid, cwd, transcript: transcript ?? '（見つからない）', lines: transcriptLines ?? [], summary: args.summary, claudeBin: claudeBinOf(info) || 'claude', log });
  if (result.outcome === 'failed') {
    skip(
      `確かめ役が答えなかった（${result.reason}）。端末は閉じていない。` +
        `AskUserQuestion でユーザーに確かめずに閉じてよいかを聞き（了承の選択肢の名前は「${UNCHECKED_LABEL}」）、それが選ばれたら --unchecked を付けて呼び直す。選ばれなければ、時間をおいて付けずに呼び直す`,
    );
  }
  if (result.outcome === 'gaps') {
    skip(
      `別の目の確かめ（${result.checker}）で、閉じられない件があった。端末は閉じていない（全文 ${result.resultFile}）:\n${formatGaps(result.verdict)}\n` +
        '済んでいない件は、済ませるか、引き受け手に渡して要約の `残り:` に書く（exit-self.md「終わる条件」）。根拠が見つからない件は、確かめるコマンドを流して出力を会話に残す。' +
        '判定が誤りだと考える件は、AskUserQuestion でユーザーに聞いて決める（答えは会話に残り、次の確かめで汲まれる）。それから呼び直す',
    );
  }
  check = `確かめ: 合格（${result.checker}、${result.resultFile}）`;
}
if (args.checkOnly) {
  process.stdout.write(`CHECK-ONLY\t${check}\n`);
  process.exit(0);
}

const logPath = path.join(homedir(), '.claude', 'session-exits.log');
const line = exitLogLine({ name: info.name || self, cwd, sid, summary: args.summary, check });
try {
  mkdirSync(path.dirname(logPath), { recursive: true });
  appendFileSync(logPath, line);
} catch (error) {
  skip(`終了の記録を ${logPath} に書けない（${error.message}）。記録が残らないので終わらない`);
}

// 了承は、記録を書けて閉じる直前に使ったことにする（その前で止まったら、同じ了承で呼び直せる）。
if (args.unchecked) {
  try {
    markUncheckedUsed(sid);
  } catch (error) {
    skip(`了承を使ったことを記録できない（${error.message}）。終わらずに続ける（終了の記録は書いた後なので、${logPath} の最後の行は手で消す）`);
  }
}

const failure = { path: logPath, line: exitLogLine({ name: info.name || self, cwd, sid, summary: `CLOSE FAILED: 端末 ${self} が閉じたことを確かめられなかった（前の行の終了は済んでいないかもしれない）` }) };
const pid = closeSelfDetached(self, new URL('./lib/hc.mjs', import.meta.url).href, { failure });
if (!pid) {
  let note = '記録には CLOSE FAILED を追記した';
  try {
    appendFileSync(logPath, failure.line);
  } catch (error) {
    note = `記録への CLOSE FAILED の追記も失敗した（${error.message}）。${logPath} の最後の行は終わったと読めるので、手で直す`;
  }
  skip(`端末を閉じるプロセスを起動できない。端末は閉じていない（${note}）。終わらずに続ける`);
}
process.stdout.write(`OK\t${self}\t${info.name ?? ''}\tresume:${sid}\n`);
process.stderr.write(`[exit-self] 2秒後にこの端末 ${self} を閉じる。戻るなら 'claude --resume ${sid}'。ここで止まる（この先の出力は読まれない）\n`);
