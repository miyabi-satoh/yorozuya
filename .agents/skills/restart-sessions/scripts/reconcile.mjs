#!/usr/bin/env node
// セッションの一覧・端末の生死・最終報告を突き合わせる。
// usage: reconcile.mjs [--peek] [--json]   相談役（hub）が、ユーザーと話すたびに流す
//        reconcile.mjs --children [--json]  親が、自分の子の様子を見る
//
// hub の形では、まだ伝えていない分だけを見出しごとに出し、出した分は伝えたものとして記録する（--peek なら記録しない）。
// マシンからの知らせ（ディスクの空きの見張りなど。lib/registry.mjs の notices）も、同じく一度だけ出す。
// 報告なしで消えた（落ちた・ユーザーが閉じた・マシンが止まった）セッションは、最終報告が残らないので、端末の生死から拾う。
// 一覧に無い生きた claude の端末は、親をユーザーとして一覧に足す（ユーザーが直に起動したセッションを、以後追うため）。
// 再起動・/clear で変わったセッションIDも、ここで今のものに揃える。
// 終了コード: 0 は出し終えた（何も無ければ「変わりなし」）。1 は SKIP（材料を集められない）。

import { homedir } from 'node:os';

import { reporter, takeFlag } from './lib/cli.mjs';
import { loadHubCwd } from './lib/config.mjs';
import { isHubCwd } from './lib/exit.mjs';
import { liveClaudeTerminals, machineMap, selfWho } from './lib/fleet.mjs';
import { hcError } from './lib/hc.mjs';
import { judge, judgeChildren, noticeLine, noticeOn } from './lib/reconcile.mjs';
import { callRegistry } from './lib/registry-client.mjs';
import { isOpenRow } from './lib/registry.mjs';

const { log, skip } = reporter('reconcile');
let { on: peek, rest } = takeFlag(process.argv.slice(2), '--peek');
let json;
({ on: json, rest } = takeFlag(rest, '--json'));
let childrenMode;
({ on: childrenMode, rest } = takeFlag(rest, '--children'));
if (rest.length) skip('usage: reconcile.mjs [--peek] [--json] | reconcile.mjs --children [--json]');

const call = (op, args) => {
  const outcome = callRegistry(op, args);
  for (const note of outcome.notes ?? []) log(note);
  if (outcome.disabled) skip('config.local.json に registry が無いので、一覧を使わない');
  if (outcome.error) skip(outcome.error);
  if (outcome.queued) skip(`一覧のマシンに届かない（${outcome.reason}）`);
  return outcome.result;
};

const map = machineMap();
if (!map) skip(`hc machine ls を読めない（${hcError()}）`);
const fleet = liveClaudeTerminals(map);
if (!fleet) skip(`hc の端末の一覧を読めない（${hcError()}）`);
const me = selfWho(map);

const when = (iso) => (iso ? new Date(iso).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', hour12: false }) : '');
const where = (row) => `${row.machine}/${row.terminal}`;
const label = (row, state) => {
  const name = state?.terminal?.title || row.name || '名前なし';
  return `${name}${row.title ? `「${row.title}」` : ''}`;
};
const parentLabel = (parent) => (parent ? `${parent.name || parent.terminal}${parent.title ? `「${parent.title}」` : ''}` : 'ユーザー');

if (childrenMode) {
  if (!me) skip('自分の端末で claude が動いていない（HC_TERMINAL_ID の端末を引けない）');
  const { self, children } = call('children', { sid: me.sid, machine: me.machine, terminal: me.terminal });
  if (!self) {
    process.stdout.write(json ? '[]\n' : '子はいない（自分が一覧に無い）\n');
    process.exit(0);
  }
  const judged = judgeChildren({ children, liveTerminals: fleet.terminals, unsure: fleet.unsure, connected: map.connected });
  if (json) {
    process.stdout.write(`${JSON.stringify(judged.map(({ row, state }) => ({ ...row, state })))}\n`);
    process.exit(0);
  }
  if (!judged.length) {
    process.stdout.write('子はいない\n');
    process.exit(0);
  }
  for (const { row, state } of judged) {
    const head = `- ${label(row, state)}（${where(row)}、セッションID ${row.sid || '未取得'}）`;
    if (state.kind === 'live') process.stdout.write(`${head}: 実行中（${state.terminal.status || '状態不明'}）\n`);
    else if (state.kind === 'ended') {
      process.stdout.write(`${head}: 終わった ${when(row.ended_at)}${state.closeFailed ? '。端末を閉じられず残っている（止める）' : ''}\n  ${row.summary}\n`);
    } else if (state.kind === 'vanished') process.stdout.write(`${head}: 報告なしで消えた。戻すなら claude --resume ${row.sid}（${row.cwd}）\n`);
    else if (state.kind === 'stopped') process.stdout.write(`${head}: 止めた ${when(row.stopped_at)}\n`);
    else process.stdout.write(`${head}: マシンにつながらず分からない\n`);
  }
  process.exit(0);
}

// 伝えたものとして記録するのは hub だけ。ほかのセッションが記録すると、hub がユーザーに伝える前に消える。
if (!peek) {
  const { hubCwd, error: configError } = loadHubCwd();
  if (configError) skip(configError);
  if (!(me && isHubCwd(me.cwd, homedir(), hubCwd))) skip('伝えたものとして記録するのは相談役（hub）だけ。ほかのセッションは --children か --peek で見る');
}

const { rows, notices = [] } = call('snapshot', {});
// hub の行（呼び出し元）。hub が親の子の結果は SendMessage で hub に届いているので、伝え直さない。
const mine = me ? rows.find((row) => row.machine === me.machine && row.terminal === me.terminal && isOpenRow(row)) : null;
const { report, apply } = judge({ rows, liveTerminals: fleet.terminals, unsure: fleet.unsure, connected: map.connected, hubId: mine?.id ?? null });
call('apply', peek ? { ...apply, seen: [] } : apply);
// 知らせは出してから既読にする。出す前に落ちると、片付けのきっかけ（disk-low）を失うため。既読にできずに次も出るほうが害が小さい。
const markNotices = () => {
  if (!peek && notices.length) call('apply', { noticesSeen: notices.map((notice) => notice.id) });
};

if (json) {
  const plain = Object.fromEntries(Object.entries(report).map(([k, list]) => [k, list.map(({ row, state, parent }) => ({ ...row, state, parent: parent?.id ?? null }))]));
  plain.notices = notices.map((notice) => ({ ...notice, on: noticeOn(notice, map) }));
  process.stdout.write(`${JSON.stringify(plain)}\n`);
  markNotices();
  process.exit(0);
}

const sections = [
  ['報告なしで消えた', report.vanished, ({ row, parent }) => `- ${label(row)}（${where(row)}、親 ${parentLabel(parent)}）: 戻すなら claude --resume ${row.sid || '（セッションID 未取得）'}（${row.cwd}）`],
  ['閉じられなかった（止める）', report.closeFailed, ({ row, state, parent }) => `- ${label(row, state)}（${where(row)}、親 ${parentLabel(parent)}）: ${row.summary}`],
  ['親がいない（止めるか引き取る）', report.orphans, ({ row, state, parent }) => `- ${label(row, state)}（${where(row)}、${state.terminal?.status || '状態不明'}、親 ${parentLabel(parent)} は終わった）`],
  ['終わった', report.finished, ({ row, parent }) => `- ${label(row)}（${where(row)}、親 ${parentLabel(parent)}、${when(row.ended_at)}）: ${row.summary}`],
];
const noticeLines = notices.length ? ['## マシンの通知', ...notices.map((notice) => noticeLine(notice, map, when))] : [];
const lines = [...noticeLines, ...sections.filter(([, list]) => list.length).flatMap(([head, list, line]) => [`## ${head}`, ...list.map(line)])];
process.stdout.write(lines.length ? `${lines.join('\n')}\n` : '変わりなし\n');
markNotices();
