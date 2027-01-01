#!/usr/bin/env node
// claude のセッションを起動し、起動したセッションを、呼び出し元の子として一覧に記録する。`hc run` を直に使わず、これを通す。
// usage: launch.mjs --title <作業の題> --cwd <作業フォルダー> [--on <hc のマシン名>|auto] [--name <端末の名前>] [--alongside] [--parent-user] [--dry-run] -- claude [--model M --effort E] "<依頼>"
//
// 0a. --on auto なら、リポジトリを置くマシン（config.local.json の placement が指す表）から、既定の順に、混んでいない最初のマシンを選ぶ。
//    つながっていない・応答がない・フォルダーが無い・clone が既定のブランチにいないかコミットしていない変更があるマシンは外す。
//    混み具合の線と選び方は lib/placement.mjs。選んだマシンと、各マシンの値・外した理由を stderr に出す。
// 0. --cwd を起動先のマシンの形にする。呼び出し元は自分のマシンの形で書く（シェルが ~ を自分のホームに展開する）が、ホームは OS ごとに違う
//    （/Users・/home・C:\Users）ので、呼び出し元のホームの下のパスは相手のホームの下に読み替える。起動先にフォルダーが無ければ SKIP する。
//    hc run は cwd が無いと「cannot start "claude"」と program が無いような文で落ち、読み違えるため（2026-12-09 に実際に起きた）。
// 1. 同じリポジトリ（worktree も含む）で動いている claude のセッションを、全マシン分並べる。あれば起動せずに SKIP する。
//    渡す・新しく起動する・todo にするは、呼び出し元のセッションが決める（判断はセッションが持つ）。起動すると決めたら --alongside で流し直す。
//    名前が同じだけで場所の違うフォルダーは、片方が git の中、もう片方が外と分かれば数えない（lib/registry.mjs の sameRepo）。
// 1a. 依頼（program の最後の引数）の末尾に、どの依頼にも共通の決まり（途中経過を送らない・問いを聞く場所・終わり方）を足す（lib/prompts.mjs の appendChildGuide）。
//    ページを見て答える問いと終わり方は、起動先のマシンの形で sessions.md・exit-self.md などの絶対パスを書く。起動先のホームを引けなければ、この2つだけを足さない。
// 1b. placement の表の「同じマシンに並べてよいリポジトリ」に無いリポジトリは、同じマシンに2つめを起動しない（--alongside でも SKIP。--on auto はそのマシンを外す）。
//    worktree ごとのビルドの成果物で、ディスクの空きがすぐ尽きるため。同じマシンにいるのが呼び出し元だけなら、--alongside で通す（--on auto では通さない）。
// 2. 起動は `hc run --bg --no-parent`。--no-parent は、呼び出し元の program が終わっても道連れにしないため（親が先に終わることもある）。
//    hc は core が起動し直しても program を流し直さないので、同じ会話の claude が2つ動くことは無い。
//    端末には作業の題を task のラベルで付ける（hc の画面で見分けるため。ラベルは hc rm で消えるので、記録には使わない）。
// 3. 一覧に、親（呼び出し元。claude の端末でなければユーザー）・作業の題・マシン・端末・セッションIDを記録する。
//    --parent-user なら、呼び出し元が claude の端末でも親をユーザーにする。結果を呼び出し元が使わない依頼のため。
//    子は親に返さずに終わり、結果は相談役（hub）が突き合わせ（reconcile.mjs）で拾う。
//    セッションIDを引けないまま（起動の時のダイアログで止まっているなど）でも記録し、後の突き合わせが埋める。
// --dry-run は、起動の前の確認（--on auto の選び方も）までを通し、起動せずに起動先を出して終わる。
// 終了コード: 0 は起動した（--dry-run では、起動できる所まで確かめた）（一覧に記録できなかったときは stderr に書く）。1 は SKIP（起動していない）か FAIL（起動したが claude がすぐ終わった）。

import fs from 'node:fs';
import os from 'node:os';
import { basename } from 'node:path';

import { reporter } from './lib/cli.mjs';
import { appendChildGuide } from './lib/prompts.mjs';
import { addUnlisted, listedAsClaude, refOf, requireFleet, rowAt, sameTerminal, selfWho, splitAddress } from './lib/fleet.mjs';
import { expandHome, loadConfig } from './lib/config.mjs';
import { CLAUDE_NAME, cwdForMachine, execStdout, folderExists, hc, hcError, hcErrorKind, insideGit, logSilent, machineHome, NAME_PATTERN, noTerminalsMessage, sessionOf, shellArgv, sleep, slugName, terminalInfo, waitForStart } from './lib/hc.mjs';
import { badMemoryMinReason, candidatesFor, choose, gitBlocker, loadPlacement, oneSessionPerMachine, parseProbe, PROBE_SCRIPT, sameMachineBlocker } from './lib/placement.mjs';
import { callRegistryLogged } from './lib/registry-client.mjs';
import { repoKey, repoRoot, sameRepo } from './lib/registry.mjs';

const { log, skip, fail } = reporter('launch');
const USAGE = 'usage: launch.mjs --title <作業の題> --cwd <作業フォルダー> [--on <マシン>|auto] [--name <端末の名前>] [--alongside] [--parent-user] [--dry-run] -- claude [引数] "<依頼>"';

const argv = process.argv.slice(2);
const dash = argv.indexOf('--');
if (dash < 0) skip(USAGE);
let program = argv.slice(dash + 1);
const opts = { alongside: false, parentUser: false, dryRun: false };
for (let i = 0; i < dash; i += 1) {
  const arg = argv[i];
  if (arg === '--alongside') opts.alongside = true;
  else if (arg === '--parent-user') opts.parentUser = true;
  else if (arg === '--dry-run') opts.dryRun = true;
  else if (['--title', '--cwd', '--on', '--name'].includes(arg) && i + 1 < dash) opts[arg.slice(2)] = argv[(i += 1)];
  else skip(`知らない引数 ${arg}。${USAGE}`);
}
if (!opts.title?.trim()) skip(`--title（作業の題）が要る。${USAGE}`);
if (!opts.cwd) skip(`--cwd が要る。${USAGE}`);
// 引用符で囲んだ ~ は、シェルが展開せずに渡ってくる。
opts.cwd = expandHome(opts.cwd, os.homedir());
if (!/^(\/|[A-Za-z]:[\\/])/.test(opts.cwd)) skip(`--cwd は絶対パスにする: ${opts.cwd}`);
if (!CLAUDE_NAME.test(program[0] ?? '')) skip(`-- の後は claude の起動にする（${program[0] ?? '空'}）`);

const auto = opts.on === 'auto';
const { map, fleet: seen } = requireFleet(skip);
// 同じリポジトリで動いているセッション。一覧が読めなければ、題と親を添えずに並べる。
// 呼び出し元自身は並べない（自分の作業は自分が知っている）。
const me = selfWho(map);
const repo = repoKey(opts.cwd);
// --cwd のフォルダーが git の中にあるか（insideGit の値）。--on auto は置き場所の表にあるリポジトリだけを起動するので、確かめずに clone とみなす。
let targetInside;
const isTargetInside = () => {
  if (targetInside === undefined) {
    const target = opts.on && !auto ? machineHome(opts.on) : null;
    if (auto) targetInside = true;
    else if (opts.on) targetInside = target ? insideGit(opts.on, repoRoot(cwdOn(target))) : null;
    else targetInside = insideGit('', repoRoot(opts.cwd));
  }
  return targetInside;
};
const inRepo = (t) => {
  const same = sameRepo(t.cwd, opts.cwd, { aInside: () => insideGit(t.machine === map.local ? '' : map.byHost.get(t.machine), repoRoot(t.cwd)), bInside: isTargetInside });
  if (!same && repoKey(t.cwd) === repo) log(`${t.title || t.address || 'このセッション'} の ${t.cwd} は、名前が同じだけの別のフォルダーなので数えない`);
  return same;
};
const others = (terminals) => terminals.filter((t) => !(me && sameTerminal(t, me)) && inRepo(t));
// 答えの遅いマシンの端末は hc ls から落ちるので、一覧にあるこのリポジトリのセッションを引き直して足す。一覧を読めなければ hc ls だけで進める。
const registered = callRegistryLogged(log, 'list', { running: true });
if (registered.error) log(`一覧を読めない（${registered.error}）。題と親は分からず、答えの遅いマシンのセッションは見落としうる`);
const rows = registered.result?.rows ?? [];
const fleet = addUnlisted(seen, rows.filter((row) => repoKey(row.cwd) === repo), map);
// 動いているかを決められなかった端末（unsure）も、動いているものとして並べる。二重に起動するより、呼び出し元に決めてもらうほうが害が小さい。
const running = [...others(fleet.terminals), ...others(fleet.unsure).map((t) => ({ title: '', status: '', task: '', ...t }))];
const exclusive = exclusiveRepo(repo);
const selfInRepo = me && inRepo(me) ? me : null;
// --on auto では、呼び出し元のマシンも --alongside によらず外す。--alongside は、ほかのマシンのセッションと並べるつもりでも付けるため。
const blockerOn = (host) =>
  exclusive
    ? sameMachineBlocker({ host, others: running, self: selfInRepo, alongside: opts.alongside && !auto })
    : '';
if (running.length && !opts.alongside) {
  const parentName = (row) => (row?.parent == null ? 'ユーザー' : (rows.find((r) => r.id === row.parent)?.name ?? `行 ${row.parent}`));
  const items = running.map((t) => {
    const row = rowAt(rows, t);
    return { address: t.address, session: t.title, status: t.status, cwd: t.cwd, title: row?.title || t.task, parent: row ? parentName(row) : '不明' };
  });
  process.stdout.write(`${JSON.stringify({ running: items })}\n`);
  for (const item of items) log(`- ${item.session || item.address}（${item.address}、${item.status || '状態不明'}）${item.title ? `「${item.title}」` : ''} 親 ${item.parent}: ${item.cwd}`);
  skip(`同じリポジトリで動いているセッションがある。動いているセッションに渡す・todo にする・${exclusive ? '動いていないマシンに --on <マシン>|auto と --alongside を付けて起動する（同じマシンには並べられない）' : '--alongside を付けて起動する'}、のどれかを決める`);
}

// --on auto で選んだときは、ホームの読み替えとフォルダーの確かめが済んでいる。
let picked = null;
// 起動先のホーム。引けなければ null のままにし、依頼にページを見て答える問いと終わり方の決まりを足さない（上の 1a）。
let targetHomeDir = null;
if (auto) {
  picked = pickMachine(map);
  opts.on = picked.name;
  opts.cwd = picked.cwd;
  targetHomeDir = picked.home;
}
const targetHost = opts.on ? map.byName.get(opts.on) : map.local;
if (!targetHost) skip(`hc のマシン ${opts.on} が無い。渡せるのは ${[...map.byName.keys()].join('・') || '（つないだマシンが無い）'}。このマシン（${map.local}）で起動するなら --on を付けない`);
if (!map.connected.has(targetHost)) skip(`マシン ${opts.on} につながっていない`);
const blocker = blockerOn(targetHost);
if (blocker) skip(`${opts.on ?? 'このマシン'} では起動しない: ${blocker}。${sameMachineAdvice()}`);

if (picked) {
  // 上で済んでいる。
} else if (opts.on) {
  // ホームを引けなければ（時間切れなど）、読み替えも確かめもせずに起動する。前は引かずに起動していて、相手の形で渡されたパスなら通るため。
  const target = machineHome(opts.on);
  if (!target) log(`${opts.on} のホームを引けない（${hcError()}）。--cwd を読み替えず、依頼にページを見て答える問いと終わり方の決まりを足さずに起動する`);
  else {
    targetHomeDir = target.home;
    const cwd = cwdOn(target);
    if (cwd !== opts.cwd) log(`--cwd を ${opts.on} のホームに合わせた: ${cwd}`);
    opts.cwd = cwd;
    const exists = folderExists(opts.on, opts.cwd, target.windows);
    if (exists === false) skip(`${opts.on} に ${opts.cwd} が無い。そのマシンにある作業フォルダーを --cwd に渡す。何も変えていない`);
    if (exists === null) log(`${opts.on} に ${opts.cwd} があるかを確かめられない（${hcError()}）。そのまま起動する`);
  }
} else {
  if (!isFolder(opts.cwd)) skip(`${opts.cwd} というフォルダーが無い。このマシンにある作業フォルダーを --cwd に渡す。何も変えていない`);
  targetHomeDir = os.homedir();
}
program = appendChildGuide(program, targetHomeDir);

// 名前: 渡されなければ作業の題から、題が英字を含まなければフォルダーの名前から作る。生きた端末の名前と重ねない。
// 作った名前が重なれば、末尾に -2・-3… を付けて空いたものにする（日本語の題ではフォルダーの名前になり、
// 同じリポジトリのセッションが同じ名前を持っていることが多いため）。--name で渡した名前は付け替えない。
const baseName = opts.name ?? (slugName(opts.title) || slugName(basename(opts.cwd.replace(/[\\/]+$/, '').replace(/\\/g, '/'))));
if (baseName && !NAME_PATTERN.test(baseName)) skip(`端末の名前は英小文字・数字・_ - の32字以内にする: ${baseName}`);
const taken = (hc(['ls'])?.terminals ?? []).filter((t) => t?.state === 'live' && splitAddress(t.address, map)?.machine === targetHost).map((t) => t.name);
let name = baseName;
if (name && taken.includes(name) && opts.name === undefined) {
  for (let n = 2; taken.includes(name); n += 1) name = `${baseName.slice(0, 31 - String(n).length)}-${n}`;
}
if (name && taken.includes(name)) skip(`端末の名前 ${name} はそのマシンで使われている。--name で別の名前を渡す`);

const runArgs = ['--bg', '--no-parent', ...(opts.on ? ['--on', opts.on] : []), '--cwd', opts.cwd, ...(name ? ['--name', name] : []), '--label', `task=${opts.title}`, '--', ...program];
if (opts.dryRun) {
  log(`--dry-run: 起動しない。起動先は ${opts.on ?? 'このマシン'} の ${opts.cwd}`);
  process.stdout.write(`DRY\t${opts.on ?? ''}\t${opts.cwd}\n`);
  process.exit(0);
}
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
const parent = me && !opts.parentUser ? { ...refOf(me), name: me.name, cwd: me.cwd } : null;
const recorded = callRegistryLogged(log, 'register', { sid, ...where, name, cwd: opts.cwd, title: opts.title, parent });
if (recorded.disabled) log('config.local.json に registry が無いので、一覧に記録していない');
else if (recorded.error) log(`一覧に記録できなかった（${recorded.error}）。起動はしている`);
else if (recorded.queued) log(`一覧のマシンに届かないので、記録を手元に溜めた（${recorded.reason}）`);

// セッションの名前（ListAgents に出る形）は、起動の直後は claude の既定の題のことがあるので、少し待って読み直す。
let title = info?.title ?? '';
for (let i = 0; i < 5 && !/^[^/\s]+-[0-9a-z]+\/[^/\s]+$/.test(title); i += 1) {
  sleep(2);
  title = terminalInfo(created)?.title ?? title;
}
logSilent(log, created, sid);
process.stdout.write(`OK\t${created}\t${name}\t${title}\tsid:${sid}\tparent:${parent ? me.title || me.terminal : 'ユーザー'}\n`);

// 同じマシンに並べられないリポジトリか。設定か表を読めなければ、並べてよいとみなして進める（ディスクのクリーンアップの起動まで止めないため）。
function exclusiveRepo(repo) {
  const { config, error } = loadConfig();
  if (!error && config.placement === undefined) return false;
  const loaded = error ? { error } : loadPlacement(config.placement);
  if (loaded.error) log(`同じマシンに並べてよいリポジトリかを確かめられない（${loaded.error}）`);
  return !loaded.error && oneSessionPerMachine(loaded.placement, repo);
}

// 同じマシンに起動できないときの、ほかの進め方。
function sameMachineAdvice() {
  const only = '表の「同じマシンに並べてよいリポジトリ」に無いリポジトリは、1つのマシンに1つのセッションにする';
  return running.length
    ? `${only}。動いているセッションに渡す・動いていないマシンに --on <マシン> で起動する・todo にする、のどれかを決める`
    : `${only}。自分で進める・サブエージェントに任せる・--on <マシン> で別のマシンに起動する、のどれかを決める。自分はこの後、結果を待つか終わるだけなら、--on を付けずに --alongside を付けて流し直す`;
}

// このマシンにそのフォルダーがあるか。
function isFolder(dir) {
  return Boolean(fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory());
}

// --cwd を、ホームを引いたマシン（machineHome の結果）の形に読み替える。
function cwdOn(target) {
  return cwdForMachine(opts.cwd, { localHome: os.homedir(), localWindows: process.platform === 'win32', targetHome: target.home, targetWindows: target.windows });
}

// --on auto の選び方（上の 0a）。返すのは { name: 選んだマシンの hc の名前（手元なら undefined）, cwd: そのマシンの形の作業フォルダー, home: そのマシンのホーム }。選べなければ SKIP する。
function pickMachine(map) {
  const { config, error } = loadConfig();
  if (error) skip(`--on auto: ${error}。--on <マシン> なら使える`);
  const loaded = loadPlacement(config.placement);
  if (loaded.error) skip(`--on auto: ${loaded.error}。--on <マシン> なら使える`);
  const found = candidatesFor(loaded.placement, repoKey(opts.cwd));
  if (found.error) skip(`--on auto: ${found.error}。--on <マシン> で渡す`);
  const listed = hc(['ls'])?.terminals;
  if (!Array.isArray(listed)) skip(noTerminalsMessage());
  // 呼び出し元自身は数えない。子を起動した後は、ふつう結果を待つだけになるため。
  const sessionsOn = (host) =>
    listed.filter((t) => {
      const where = listedAsClaude(t) ? splitAddress(t.address, map) : null;
      return where?.machine === host && !(me && sameTerminal(where, me));
    }).length;
  const candidates = found.hosts.map((host) => {
    const bad = found.badMemoryMin.get(host);
    if (bad) return { host, skip: badMemoryMinReason(bad) };
    const local = host === map.local;
    const name = local ? '' : map.byHost.get(host);
    if (!local && !name) return { host, skip: 'hc machine ls に無い' };
    if (!map.connected.has(host)) return { host, skip: 'つながっていない' };
    const blocked = blockerOn(host);
    if (blocked) return { host, skip: blocked };
    let windows = process.platform === 'win32';
    let cwd = opts.cwd;
    let home = os.homedir();
    if (local) {
      if (!isFolder(cwd)) return { host, skip: `${cwd} が無い` };
    } else {
      const target = machineHome(name);
      if (!target) return { host, skip: `応答がない（スリープか電源が切れているかもしれない。${hcError()}）` };
      windows = target.windows;
      home = target.home;
      cwd = cwdOn(target);
    }
    const probe = ['exec', ...(local ? [] : ['--on', name]), '--timeout', '20', '--cwd', cwd, ...shellArgv(windows, PROBE_SCRIPT)];
    const out = execStdout(hc(probe, { timeout: 30_000 }));
    if (out == null) return { host, skip: hcErrorKind() === 'spawn_failed' && hcError().includes(cwd) ? `${cwd} が無い` : `測れない（${hcError()}）` };
    const measure = parseProbe(out);
    const blocker = gitBlocker(measure, cwd);
    if (blocker) return { host, skip: blocker };
    return { host, measure, sessions: sessionsOn(host), memoryMin: found.memoryMin.get(host), name: local ? undefined : name, cwd, home };
  });
  const { chosen, lines } = choose(candidates);
  for (const line of lines) log(`--on auto: ${line}`);
  if (!chosen) skip(`--on auto: どのマシンも混んでいるか使えない。待つか、--on <マシン> で渡す。何も変えていない${found.hosts.some((host) => blockerOn(host)) ? `。${sameMachineAdvice()}` : ''}`);
  log(`--on auto: ${chosen} を選んだ`);
  const { name, cwd, home } = candidates.find((c) => c.host === chosen);
  if (cwd !== opts.cwd) log(`--cwd を ${name ?? 'このマシン'} のホームに合わせた: ${cwd}`);
  return { name, cwd, home };
}
