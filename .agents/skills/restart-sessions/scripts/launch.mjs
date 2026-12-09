#!/usr/bin/env node
// claude のセッションを起動し、起動したセッションを、呼び出し元の子として一覧に記録する。`hc run` を直に使わず、これを通す。
// usage: launch.mjs --title <作業の題> --cwd <作業フォルダー> [--on <hc のマシン名>] [--name <端末の名前>] [--alongside] [--parent-user] -- claude [--model M --effort E] "<依頼>"
//
// 0. --cwd を起動先のマシンの形にする。呼び出し元は自分のマシンの形で書く（シェルが ~ を自分のホームに展開する）が、ホームは OS ごとに違う
//    （/Users・/home・C:\Users）ので、呼び出し元のホームの下のパスは相手のホームの下に読み替える。起動先にフォルダーが無ければ SKIP する。
//    hc run は cwd が無いと「cannot start "claude"」と program が無いような文で落ち、読み違えるため（2026-12-09 に Aero で起きた）。
// 1. 同じリポジトリ（worktree も含む）で動いている claude のセッションを、全マシン分並べる。あれば起動せずに SKIP する。
//    渡す・新しく起動する・todo にするは、呼び出し元のセッションが決める（判断はセッションが持つ）。起動すると決めたら --alongside で流し直す。
// 2. 起動は `hc run --bg --no-parent`。--no-parent は、呼び出し元の program が終わっても道連れにしないため（親が先に終わることもある）。
//    hc は core が起動し直しても program を流し直さないので、同じ会話の claude が2つ動くことは無い。
//    端末には作業の題を task のラベルで付ける（hc の画面で見分けるため。ラベルは hc rm で消えるので、記録には使わない）。
// 3. 一覧に、親（呼び出し元。claude の端末でなければユーザー）・作業の題・マシン・端末・セッションIDを記録する。
//    --parent-user なら、呼び出し元が claude の端末でも親をユーザーにする。結果を呼び出し元が使わない依頼のため。
//    子は親に返さずに終わり、結果は相談役（hub）が突き合わせ（reconcile.mjs）で拾う。
//    セッションIDを引けないまま（起動の時のダイアログで止まっているなど）でも記録し、後の突き合わせが埋める。
// 終了コード: 0 は起動した（一覧に記録できなかったときは stderr に書く）。1 は SKIP（起動していない）か FAIL（起動したが claude がすぐ終わった）。

import fs from 'node:fs';
import os from 'node:os';
import { basename } from 'node:path';

import { reporter } from './lib/cli.mjs';
import { liveClaudeTerminals, machineMap, selfWho, splitAddress } from './lib/fleet.mjs';
import { cwdForMachine, folderExists, hc, hcError, machineHome, NAME_PATTERN, sessionOf, sleep, slugName, terminalInfo, waitForStart } from './lib/hc.mjs';
import { callRegistry } from './lib/registry-client.mjs';
import { repoKey } from './lib/registry.mjs';

const { log, skip, fail } = reporter('launch');
const USAGE = 'usage: launch.mjs --title <作業の題> --cwd <作業フォルダー> [--on <マシン>] [--name <端末の名前>] [--alongside] [--parent-user] -- claude [引数] "<依頼>"';

const argv = process.argv.slice(2);
const dash = argv.indexOf('--');
if (dash < 0) skip(USAGE);
const program = argv.slice(dash + 1);
const opts = { alongside: false, parentUser: false };
for (let i = 0; i < dash; i += 1) {
  const arg = argv[i];
  if (arg === '--alongside') opts.alongside = true;
  else if (arg === '--parent-user') opts.parentUser = true;
  else if (['--title', '--cwd', '--on', '--name'].includes(arg) && i + 1 < dash) opts[arg.slice(2)] = argv[(i += 1)];
  else skip(`知らない引数 ${arg}。${USAGE}`);
}
if (!opts.title?.trim()) skip(`--title（作業の題）が要る。${USAGE}`);
if (!opts.cwd) skip(`--cwd が要る。${USAGE}`);
if (!/^(\/|[A-Za-z]:[\\/])/.test(opts.cwd)) skip(`--cwd は絶対パスにする: ${opts.cwd}`);
if (!/(^|[\\/])claude(\.exe)?$/i.test(program[0] ?? '')) skip(`-- の後は claude の起動にする（${program[0] ?? '空'}）`);

const map = machineMap();
if (!map) skip(`hc machine ls を読めない（${hcError()}）`);
const targetHost = opts.on ? map.byName.get(opts.on) : map.local;
if (!targetHost) skip(`hc のマシン ${opts.on} が無い（hc machine ls）`);
if (!map.connected.has(targetHost)) skip(`マシン ${opts.on} につながっていない`);

if (opts.on) {
  // ホームを引けなければ（時間切れなど）、読み替えも確かめもせずに起動する。前は引かずに起動していて、相手の形で渡されたパスなら通るため。
  const target = machineHome(opts.on);
  if (!target) log(`${opts.on} のホームを引けない（${hcError()}）。--cwd を読み替えずに起動する`);
  else {
    const cwd = cwdForMachine(opts.cwd, { localHome: os.homedir(), localWindows: process.platform === 'win32', targetHome: target.home, targetWindows: target.windows });
    if (cwd !== opts.cwd) log(`--cwd を ${opts.on} のホームに合わせた: ${cwd}`);
    opts.cwd = cwd;
    const exists = folderExists(opts.on, opts.cwd, target.windows);
    if (exists === false) skip(`${opts.on} に ${opts.cwd} が無い。そのマシンにある作業フォルダーを --cwd に渡す。何も変えていない`);
    if (exists === null) log(`${opts.on} に ${opts.cwd} があるかを確かめられない（${hcError()}）。そのまま起動する`);
  }
} else if (!fs.statSync(opts.cwd, { throwIfNoEntry: false })?.isDirectory()) {
  skip(`${opts.cwd} というフォルダーが無い。このマシンにある作業フォルダーを --cwd に渡す。何も変えていない`);
}

const fleet = liveClaudeTerminals(map);
if (!fleet) skip(`hc の端末の一覧を読めない（${hcError()}）`);

// 名前: 渡されなければ作業の題から、題が英字を含まなければフォルダーの名前から作る。生きた端末の名前と重ねない。
const name = opts.name ?? (slugName(opts.title) || slugName(basename(opts.cwd.replace(/[\\/]+$/, '').replace(/\\/g, '/'))));
if (name && !NAME_PATTERN.test(name)) skip(`端末の名前は英小文字・数字・_ - の32字以内にする: ${name}`);
const taken = (hc(['ls'])?.terminals ?? []).filter((t) => t?.state === 'live' && splitAddress(t.address, map)?.machine === targetHost).map((t) => t.name);
if (name && taken.includes(name)) skip(`端末の名前 ${name} はそのマシンで使われている。--name で別の名前を渡す`);

// 同じリポジトリで動いているセッション。一覧が読めなければ、題と親を添えずに並べる。
// 呼び出し元自身は並べない（自分の作業は自分が知っている）。
const me = selfWho(map);
const repo = repoKey(opts.cwd);
const live = fleet.terminals;
const running = live.filter((t) => repoKey(t.cwd) === repo && !(me && t.machine === me.machine && t.terminal === me.terminal));
if (running.length && !opts.alongside) {
  const listed = callRegistry('list', { open: true });
  const rows = listed.result?.rows ?? [];
  const rowOf = (t) => rows.find((row) => row.machine === t.machine && row.terminal === t.terminal);
  const parentName = (row) => (row?.parent == null ? 'ユーザー' : (rows.find((r) => r.id === row.parent)?.name ?? `行 ${row.parent}`));
  const items = running.map((t) => {
    const row = rowOf(t);
    return { address: t.address, session: t.title, status: t.status, cwd: t.cwd, title: row?.title || t.task, parent: row ? parentName(row) : '不明' };
  });
  process.stdout.write(`${JSON.stringify({ running: items })}\n`);
  for (const item of items) log(`- ${item.session || item.address}（${item.address}、${item.status || '状態不明'}）${item.title ? `「${item.title}」` : ''} 親 ${item.parent}: ${item.cwd}`);
  if (listed.error) log(`一覧を読めないので、題と親は分からない（${listed.error}）`);
  skip('同じリポジトリで動いているセッションがある。動いているセッションに渡す・todo にする・--alongside を付けて起動する、のどれかを決める');
}

const runArgs = ['--bg', '--no-parent', ...(opts.on ? ['--on', opts.on] : []), '--cwd', opts.cwd, ...(name ? ['--name', name] : []), '--label', `task=${opts.title}`, '--', ...program];
const created = hc(['run', ...runArgs])?.address;
if (!created) skip(`起動できなかった（${hcError()}）。何も変えていない`);
log(`起動した: ${created}${name ? `（${name}）` : ''}`);

const started = waitForStart(created);
if (started.result === 'exited') fail(`${created} の claude がすぐに終わった。'hc read ${created}' で理由を見て、'hc rm ${created}' で外してから流し直す`);
if (started.result === 'blocked') log(`${created} が起動の時のダイアログで止まっている。ユーザーにその端末で答えてもらう`);
if (started.result === 'unknown') log(`${created} が動き出したのを確かめられない。'hc read ${created}' で見る`);

// セッションIDは claude agents に載るまで少しかかることがある。
let info = started.info ?? terminalInfo(created);
let sid = info ? sessionOf(info) : '';
for (let i = 0; i < 10 && !sid; i += 1) {
  sleep(2);
  info = terminalInfo(created) ?? info;
  sid = info ? sessionOf(info) : '';
}
if (!sid) log(`${created} のセッションIDを引けない。後の突き合わせ（reconcile.mjs）で埋まる`);

const where = splitAddress(created, map);
const parent = me && !opts.parentUser ? { sid: me.sid, machine: me.machine, terminal: me.terminal, name: me.name, cwd: me.cwd } : null;
const recorded = callRegistry('register', { sid, ...where, name, cwd: opts.cwd, title: opts.title, parent });
for (const note of recorded.notes ?? []) log(note);
if (recorded.disabled) log('config.local.json に registry が無いので、一覧に記録していない');
else if (recorded.error) log(`一覧に記録できなかった（${recorded.error}）。起動はしている`);
else if (recorded.queued) log(`一覧のマシンに届かないので、記録を手元に溜めた（${recorded.reason}）`);

// セッションの名前（ListAgents に出る形）は、起動の直後は claude の既定の題のことがあるので、少し待って読み直す。
let title = info?.title ?? '';
for (let i = 0; i < 5 && !/^[^/\s]+-[0-9a-z]+\/[^/\s]+$/.test(title); i += 1) {
  sleep(2);
  title = terminalInfo(created)?.title ?? title;
}
process.stdout.write(`OK\t${created}\t${name}\t${title}\tsid:${sid}\tparent:${parent ? me.title || me.terminal : 'ユーザー'}\n`);
