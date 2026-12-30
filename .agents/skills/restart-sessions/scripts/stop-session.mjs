#!/usr/bin/env node
// 自分で終われないセッション（閉じられなかった・止まったまま）を止め、止めたことを一覧に記録する。
// usage: stop-session.mjs [--force] <端末の address（linux/t5 も可） | 端末の名前 | セッションID>
//
// 止めてよいのは、そのセッションの親と、親がいない（親が終わった）か親がユーザーのセッションについての相談役（hub）（exit-self.md「子を止める」）。
// 画面に問い（選択式の問い・承認）が出ているか、状態が blocked なら止めない。ユーザーの答えを待っているセッションを、答えを読まずに消さないため。
// 端末の前面が claude でなく、claude が動いているかを決められないときも止めない（claude が前面のプログラムの後ろで問いを出しているかを、画面から読めないため）。
// --force はこれらの確かめを飛ばす。ユーザーが止めてよいと答えたときだけ使う。
// 終了コード: 0 は止めた。1 は SKIP（何も変えていない）。

import { homedir } from 'node:os';

import { reporter, takeOnlyFlag } from './lib/cli.mjs';
import { loadHubCwd } from './lib/config.mjs';
import { isHubCwd } from './lib/exit.mjs';
import { findTarget, refOf, requireFleet, rowAt, sameTerminal, selfWho, splitAddress } from './lib/fleet.mjs';
import { closeTerminal, hcError, readScreen } from './lib/hc.mjs';
import { callRegistry, callRegistryLogged } from './lib/registry-client.mjs';
import { isOpenRow } from './lib/registry.mjs';
import { dialogOpen } from './lib/screen.mjs';

const { log, skip } = reporter('stop-session');
const USAGE = 'usage: stop-session.mjs [--force] <端末の address | 端末の名前 | セッションID>';
const { on: force, rest, unknown } = takeOnlyFlag(process.argv.slice(2), '--force');
if (unknown) skip(`知らない引数 ${unknown}。${USAGE}`);
const [target] = rest;
if (!target || rest.length > 1) skip(USAGE);

const { map, fleet } = requireFleet(skip);
const listed = callRegistryLogged(log, 'list', { running: true });
if (listed.error) log(`一覧を読めない（${listed.error}）`);
const rows = listed.result?.rows ?? [];
const found = findTarget(target, fleet, rows, map);
const hits = [...found.terminals, ...found.unsure];
if (hits.length > 1) skip(`${target} に当たる端末が複数ある（${hits.map((t) => t.address).join('・')}）。address で指す`);
const [terminal] = hits;
if (!terminal) {
  const away = [splitAddress(target, map), ...found.rows].find((at) => at && !map.connected.has(at.machine));
  if (away) skip(`${target} のマシン（${away.machine}）につながっていないので、動いているかが分からない。つながってから流し直す`);
  skip(`${target} に当たる、claude が動いている端末が無い${listed.error ? '（一覧を読めないので、答えの遅いマシンの端末は探せていない）' : ''}`);
}
// 動いているかを決められない端末。前面のプログラムの名前が無ければ、端末を読めていない。
const undecided = found.unsure.length > 0;
if (undecided && !terminal.program) skip(`${terminal.address || target} を引けない（マシンが答えない）。少し待って流し直す`);
const where = splitAddress(terminal.address, map);

const me = selfWho(map);
if (me && sameTerminal(me, where)) skip('自分自身は止めない。仕事が完了したら exit-self.mjs で終わる');

// 端末からセッションIDを引けなければ、一覧の行のものを使う。引けたら、端末が同じでも今のセッションで行を引く（別の作業に変わっていれば、前の行の親は止められない）。
const sid = terminal.sid || rowAt(rows, where)?.sid || '';
const looked = callRegistry('whoami', { sid, ...where }).result;
const row = looked?.self ?? null;
const parent = looked?.parent ?? null;
if (!force) {
  const mine = me && parent && sameTerminal(parent, me) && !parent.ended_at;
  const parentGone = !row || row.parent == null || !parent || !isOpenRow(parent);
  // 親でなく、親がいないときだけ、相談役（hub）かを設定で見る。設定が壊れていれば hub かを決められないので止まる。
  let hub = false;
  if (me && !mine && parentGone) {
    const { hubCwd, error: configError } = loadHubCwd();
    if (configError) skip(`相談役（hub）かを決められないので止まる: ${configError}`);
    hub = isHubCwd(me.cwd, homedir(), hubCwd);
  }
  if (!mine && !(hub && parentGone)) {
    skip(`${terminal.title || terminal.address} を止めるのは、その親（${parent ? parent.name || parent.terminal : 'ユーザー'}）か、親がいないときの相談役（hub）。止めるべきなら親に知らせる`);
  }
  if (undecided) {
    skip(`${terminal.address} の前面は ${terminal.program} で、claude が動いているかを決められない。'hc read ${terminal.address}' で中身を読み、止めてよいかをユーザーに聞いてから --force で止める`);
  }
  if (terminal.status === 'blocked' || dialogOpen(readScreen(terminal.address))) {
    skip(`${terminal.title || terminal.address} は問いを出してユーザーの答えを待っている。'hc read ${terminal.address}' で中身を読み、ユーザーに答えてもらう`);
  }
}

if (!closeTerminal(terminal.address)) skip(`${terminal.address} を閉じられなかった（${hcError()}）`);
const by = me ? refOf(me) : null;
const recorded = callRegistryLogged(log, 'stop', { target: { sid, ...where }, by });
if (recorded.error) log(`止めたが、一覧に記録できなかった（${recorded.error}）`);
else if (recorded.queued) log(`止めたが、一覧のマシンに届かないので記録を手元に溜めた（${recorded.reason}）`);
process.stdout.write(`OK\t${terminal.address}\t${terminal.title ?? ''}\tresume:${sid}\n`);
