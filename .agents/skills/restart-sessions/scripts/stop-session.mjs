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
import { addressOf, lookUpTerminal, refOf, requireFleet, sameTerminal, selfWho, splitAddress } from './lib/fleet.mjs';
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
const live = fleet.terminals;
const found = live.filter((t) => t.address === target || t.name === target || t.sid === target || t.title === target);
if (found.length > 1) skip(`${target} に当たる端末が複数ある（${found.map((t) => t.address).join('・')}）。address で指す`);
let terminal = found[0];
// 一覧の行と親（whoami の結果）。
let registered = null;
// 前面が claude でなく、動いているかを決められないときの、前面のプログラムの名前。
let undecided = '';
if (!terminal) {
  // 一覧の行を、セッションID（/clear・再起動の前のものも）か address で引く。
  const lookUp = (who) => {
    const outcome = callRegistryLogged(log, 'whoami', who);
    if (outcome.error) log(`一覧を読めない（${outcome.error}）`);
    return outcome.result?.self ? outcome.result : null;
  };
  const at = splitAddress(target, map);
  registered = lookUp({ sid: target }) ?? (at ? lookUp(at) : null);
  const address = registered ? addressOf(registered.self, map) : null;
  terminal = address ? live.find((t) => t.address === address) : undefined;
  // hc ls は、答えの遅いマシンの端末を落とす（lib/fleet.mjs の addUnlisted）ので、載っていなければ1つだけ引き直す。
  // 引き直すのは一覧に行のある端末だけ。セッションと関係のない端末を閉じないため。
  if (!terminal && address) {
    const looked = lookUpTerminal(address, map);
    if (looked.verdict === 'unsure' && !looked.terminal) skip(`${address} を引けない（${hcError()}）。少し待って流し直す`);
    if (looked.verdict === 'unsure') undecided = looked.program || '別のプログラム';
    terminal = looked.terminal ?? undefined;
  }
}
if (!terminal) skip(`${target} に当たる、claude が動いている端末が無い`);
const where = splitAddress(terminal.address, map);

const me = selfWho(map);
if (me && sameTerminal(me, where)) skip('自分自身は止めない。仕事が完了したら exit-self.mjs で終わる');

const current = callRegistry('whoami', { sid: terminal.sid, ...where }).result;
const { self: row = null, parent = null } = (current?.self ? current : registered) ?? {};
const sid = terminal.sid || row?.sid || '';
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
    skip(`${terminal.address} の前面は ${undecided} で、claude が動いているかを決められない。'hc read ${terminal.address}' で中身を読み、止めてよいかをユーザーに聞いてから --force で止める`);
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
process.stdout.write(`OK\t${terminal.address}\t${terminal.title}\tresume:${sid}\n`);
