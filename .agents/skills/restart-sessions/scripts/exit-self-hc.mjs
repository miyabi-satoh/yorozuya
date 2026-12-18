#!/usr/bin/env node
// 仕事を終えた呼び出し元自身のセッションが、記録を残して自分の hc の端末を閉じる。
// usage: exit-self.mjs [--allow-background] [--to-user] [--] <要約（最終報告の1行）>
// --to-user は、親でないセッションから受けた依頼の結果を返すときに付ける。親が生きていても、hub の突き合わせがユーザーへ伝える（exit-self.md「親でないセッションから受けた依頼」）。
//
// 終えてよい条件（終わらないとき）は exit-self.md。ここで確かめるのは機械的に分かること（hc の claude の端末か・hub でないか・モードラインに処理が出ていないか・
// 動いている子がいないか・会話ログの最後の SendMessage が届いたか）だけ。
// 要約はセッションの一覧（lib/registry.mjs）に最終報告として残す。相談役（hub）は、ユーザーが起動したセッションの結果と、届かなかった結果と、
// 閉じられなかった終了を、突き合わせ（reconcile.mjs）でここから拾う。
// /exit は送らない（終了の確認画面が出ることがある）。切り離したプロセスが 2 秒後に hc kill と hc rm をする。セッションIDは resume できる。
// 終了コード: 0 は閉じる手配を済ませた（この後は何も出力しない）。1 は SKIP（何も変えていない。理由を報告して続ける）。

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';

import { loadHubCwd } from './lib/config.mjs';
import { reporter } from './lib/cli.mjs';
import { closeSelfDetached, isHubCwd, parseExitArgs, sendMessageProblem } from './lib/exit.mjs';
import { liveClaudeTerminals, machineMap } from './lib/fleet.mjs';
import { judgeChildren } from './lib/reconcile.mjs';
import { callRegistry, localHost } from './lib/registry-client.mjs';
import { backgroundWorkHint, cwdOf, hcError, isClaude, selfId, sessionOf, terminalInfo } from './lib/hc.mjs';
import { transcriptsOf } from './lib/transcript.mjs';

const { log, skip } = reporter('exit-self');

// 要約の「残り:」に1項目を足す（exit-self.md「要約」）。
const withUndelivered = (summary, item) => (/残り:/.test(summary) ? `${summary}・${item}` : `${summary} 残り: ${item}`);

const USAGE = 'usage: exit-self.mjs [--allow-background] [--to-user] [--] <要約（最終報告の1行）>。要約は必須';
const args = parseExitArgs(process.argv.slice(2));
if (!args) skip(USAGE);
if (args.unknown) skip(`知らない引数 ${args.unknown}。端末は閉じていない。${USAGE}`);
if (args.misplaced) skip(`${args.misplaced} が要約の後ろにある。オプションは要約の前に置く（要約の語にするなら、要約の前に -- を置く）。端末は閉じていない。${USAGE}`);

const self = selfId();
const info = self ? terminalInfo(self) : null;
if (!info) skip(`自分の端末（HC_TERMINAL_ID=${self || '空'}）を hc から引けない（${hcError()}）`);
if (!isClaude(info)) skip(`この端末で動いているのは claude ではない: ${info.foreground?.name ?? '不明'}`);
const cwd = cwdOf(info);
const { hubCwd, error: configError } = loadHubCwd();
if (configError) skip(configError);
if (isHubCwd(cwd, homedir(), hubCwd)) skip('相談役（hub）のセッションは自分で終わらない');
const name = info.name || self;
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

// 会話ログ（lib/transcript.mjs）が見つからない・読めなければ、確かめずに進む。
const transcriptLines = (() => {
  try {
    const transcript = transcriptsOf(sid)[0];
    return transcript ? readFileSync(transcript, 'utf8').split('\n') : null;
  } catch {
    return null;
  }
})();
const problem = transcriptLines && sendMessageProblem(transcriptLines, args.summary);
if (problem) skip(problem);

const me = { sid, machine: localHost(), terminal: self, name, cwd };

// 動いている子が残っていれば終わらない。子の結果を受けてから親へ返すため（exit-self.md「子に依頼したあと」）。
// 一覧のマシンに届かないなど、確かめられないときは止めずに進む（一覧のマシンが止まっている間も終われるように）。
const kids = callRegistry('children', me);
for (const note of kids.notes ?? []) log(note);
if (kids.result?.children?.length) {
  const map = machineMap();
  const fleet = map ? liveClaudeTerminals(map) : null;
  if (!map || !fleet) log(`子が生きているかを確かめられない（${hcError()}）。確かめずに進む`);
  else {
    // 中身を読めなかった子の端末（unsure）も、生きているものとして止まる側に倒す。
    const unsure = new Set(fleet.unsure.map((t) => `${t.machine}\t${t.terminal}`));
    const running = judgeChildren({ children: kids.result.children, liveTerminals: fleet.terminals, unsure: fleet.unsure, connected: map.connected }).filter(
      ({ row, state }) => state.terminal || (!row.ended_at && !row.stopped_at && unsure.has(`${row.machine}\t${row.terminal}`)),
    );
    if (running.length) {
      const names = running.map(({ row, state }) => `${state.terminal?.title || state.terminal?.address || `${row.machine}/${row.terminal}`}${row.title ? `「${row.title}」` : ''}`).join('・');
      skip(`子のセッションが実行中（${names}）。結果を受けるか、stop-session.mjs で止めてから呼び直す`);
    }
  }
} else if (kids.error) {
  log(`子がいるかを確かめられない（${kids.error}）。確かめずに進む`);
}

let recorded = callRegistry('exit', { ...me, summary: args.summary, ...(args.toUser ? { toUser: true } : {}) });
for (const note of recorded.notes ?? []) log(note);
if (recorded.error) skip(`最終報告を一覧に記録できない（${recorded.error}）。記録が残らないので終わらない`);
if (recorded.disabled) log('config.local.json に registry が無いので、最終報告を一覧に記録していない');
if (recorded.queued) log(`一覧のマシンに届かないので、最終報告を手元に溜めた（${recorded.reason}）`);
// 前の版の一覧のマシンは --to-user の印を黙って捨てる（exit が toUser を返さない）。要約に「返信は未達」を足して記録し直し、
// 印が無くても hub の突き合わせがユーザーへ伝えるようにする（lib/reconcile.mjs の undelivered）。
if (args.toUser && recorded.result && recorded.result.toUser !== true) {
  const summary = withUndelivered(args.summary, '返信は未達（依頼元へ。一覧のマシンが --to-user を記録できなかった）');
  const again = callRegistry('exit', { ...me, summary });
  if (again.result) log('一覧のマシンが --to-user を記録できなかったので、要約に「返信は未達」を足して記録し直した');
  else if (again.queued) log(`一覧のマシンが --to-user を記録できなかったので、要約に「返信は未達」を足した記録を手元に溜めた（${again.reason}）`);
  else log(`一覧のマシンが --to-user を記録できず、記録し直しも失敗した（${again.error ?? '不明'}）。ユーザーへ伝わらないおそれがある`);
  if (again.result || again.queued) recorded = again;
}

const failure = recorded.disabled ? undefined : { moduleUrl: new URL('./lib/registry-client.mjs', import.meta.url).href, args: me };
const pid = closeSelfDetached(self, new URL('./lib/hc.mjs', import.meta.url).href, { failure });
if (!pid) {
  const noted = recorded.disabled ? null : callRegistry('close-failed', me);
  const note = !noted ? '' : noted.error ? `一覧への CLOSE FAILED の記録も失敗した（${noted.error}）。一覧では終わったと読めるので、手で直す` : '一覧には閉じられなかったと記録した';
  skip(`端末を閉じるプロセスを起動できない。端末は閉じていない（${note}）。終わらずに続ける`);
}
process.stdout.write(`OK\t${self}\t${info.name ?? ''}\tresume:${sid}\n`);
process.stderr.write(`[exit-self] 2秒後にこの端末 ${self} を閉じる。戻るなら 'claude --resume ${sid}'。ここで止まる（この先の出力は読まれない）\n`);
