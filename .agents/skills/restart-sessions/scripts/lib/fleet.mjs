// hc でつながる全マシンの claude の端末を、一覧（lib/registry.mjs）の形（マシン・端末）で引く。
// 一覧はマシンを canonicalHost の形で持ち、hc の address の前に付く名前（`linux/t5` の linux）は見るマシンごとに違うので、ここで行き来させる。

import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { callRegistry, localHost } from './registry-client.mjs';
import { canonicalHost, isOpenRow, mayHaveTerminal } from './registry.mjs';
import { agentsFor, CLAUDE_NAME, claudePids, cwdOf, hc, hcError, hcErrorKind, isClaude, machineOf, noMachinesMessage, noTerminalsMessage, selfId, sessionIdOf, sessionOf, statusOf, terminalInfo } from './hc.mjs';

// hc の名前とマシン（canonicalHost）の対応と、つながっているマシン。取れなければ null。
export function machineMap() {
  const machines = hc(['machine', 'ls'])?.machines;
  if (!Array.isArray(machines)) return null;
  const local = localHost();
  const byName = new Map();
  const byHost = new Map();
  const connected = new Set([local]);
  for (const m of machines) {
    if (typeof m?.name !== 'string' || typeof m?.host !== 'string') continue;
    const host = canonicalHost(m.host);
    byName.set(m.name, host);
    byHost.set(host, m.name);
    if (m.state === 'connected') connected.add(host);
  }
  return { local, byName, byHost, connected };
}

// hc の address（`t5`・`linux/t5`）を一覧の形 { machine, terminal } にする。知らないマシンの名前なら null。
export function splitAddress(address, map) {
  if (typeof address !== 'string' || !address) return null;
  const at = address.indexOf('/');
  if (at < 0) return { machine: map.local, terminal: address };
  const host = map.byName.get(address.slice(0, at));
  return host ? { machine: host, terminal: address.slice(at + 1) } : null;
}

// 一覧の行の端末を、このマシンから指す hc の address にする。知らないマシンなら null。
export function addressOf(row, map) {
  if (!row?.machine || !row?.terminal) return null;
  if (row.machine === map.local) return row.terminal;
  const name = map.byHost.get(row.machine);
  return name ? `${name}/${row.terminal}` : null;
}

// claude の端末（hc get の結果）の、SendMessage の宛名（ListAgents に出る形）。
// ほかのマシンのセッションは hc の title（`<名前>/<マシン>`）。同じマシンのセッションは title と別の名前で出るので、Claude Code が
// セッションごとに置く ~/.claude/sessions/<pid>.json の name を読む。セッションIDでなく端末の pid で引くので、/clear の直後で一覧の行が前のIDのままでも当たる。
// FIX: 公開された API ではないので、版によって読めなくなりうる。読めなければ title から `/<マシン>` を外したものにする（2.1.348 までの形）。
export function peerName(info, { local, home = os.homedir() }) {
  const title = info?.title ?? '';
  if (!local) return title;
  for (const pid of claudePids(info)) {
    try {
      const record = JSON.parse(readFileSync(path.join(home, '.claude', 'sessions', `${pid}.json`), 'utf8'));
      if (record?.pid === pid && typeof record.name === 'string' && record.name) return record.name;
    } catch {
      // 無い・書きかけ。次の pid を見る。
    }
  }
  return title.replace(/\/[^/]+$/, '');
}

// 呼び出し元自身（HC_TERMINAL_ID の端末で claude が動いているとき）。claude の端末でなければ null。
export function selfWho(map) {
  const self = selfId();
  const info = self ? terminalInfo(self) : null;
  if (!info || !isClaude(info)) return null;
  return { sid: sessionOf(info), machine: map.local, terminal: self, name: info.name ?? '', cwd: cwdOf(info), title: info.title ?? '', info };
}

// 一覧の操作に渡す、セッションの指し方（selfWho の結果から）。
export const refOf = (who) => ({ sid: who.sid, machine: who.machine, terminal: who.terminal });

// 同じ端末か（どちらも一覧の形 { machine, terminal }）。
export const sameTerminal = (a, b) => a.machine === b.machine && a.terminal === b.terminal;

// hc ls の項目が、生きた claude の端末として載っているか。agent は、claude が状態を知らせていれば claude-code、
// 知らせがまだ届いていない間は前景のプログラムの名前（claude）になる（herdr-core 0.1.23 で、起動の直後から知らせが届かないままの端末があった）。
export const listedAsClaude = (t) => t?.state === 'live' && (t.agent === 'claude-code' || CLAUDE_NAME.test(t.agent ?? ''));

// hc get の結果（読めなければ null と、その失敗の種類 kind）から、端末の claude の生死を決める。
// - live: claude が動いている。端末のプログラムが claude なら、前景がエディターなどでも動いている。
// - gone: 端末が無い・終わっている・claude が終わってシェルに戻った。
// - unsure: どちらとも言えない（マシンの応答が遅いなどの一時の失敗・シェルから起動した claude の前に別のものが出ている）。
export function claudeVerdict(info, kind = '') {
  if (!info) return kind === 'not_found' ? 'gone' : 'unsure';
  if (info.state !== 'live') return 'gone';
  if (isClaude(info) || CLAUDE_NAME.test(info.argv?.[0] ?? '')) return 'live';
  return Number.isInteger(info.pid) && info.foreground?.pid === info.pid ? 'gone' : 'unsure';
}

// 端末の前面のプログラムの名前。端末を読めなければ空。
const frontOf = (info) => (info ? info.foreground?.name || '名前の分からないプログラム' : '');

// 全マシンの、生きていて claude が動いている端末。hc ls はつながっているほかのマシンの端末も並べる（`linux/t5`）。
// セッションIDは、マシンごとに claude agents を1回だけ引いて当てる。
// 返すのは { terminals, unsure }。unsure は、hc ls に claude の端末として載っていたのに、動いているかを決められなかった（claudeVerdict）端末で、
// 一時の失敗（ほかのマシンの時間切れなど）で、生きているセッションを「消えた」と読まないために分けて返す。program は前面のプログラムの名前で、端末を読めなければ空。hc ls を読めなければ null（理由は hcError()）。
// hc ls に載らない端末は「無い」とは限らない（addUnlisted）。
export function liveClaudeTerminals(map) {
  const listed = hc(['ls'])?.terminals;
  if (!Array.isArray(listed)) return null;
  const unsure = [];
  const infos = [];
  for (const t of listed.filter(listedAsClaude)) {
    const info = terminalInfo(t.address);
    const verdict = claudeVerdict(info, hcErrorKind());
    if (verdict === 'live') infos.push(info);
    else if (verdict === 'unsure') {
      const where = splitAddress(t.address, map);
      if (where) unsure.push({ address: t.address, ...where, cwd: t.cwd ?? '', program: frontOf(info) });
    }
  }
  return { terminals: describeTerminals(infos, map), unsure };
}

// 一覧（registry）の、端末がまだ動いていうる行（mayHaveTerminal）のうち、fleet に載っていない端末を1つずつ引き直し、動いているものを terminals に、決められないものを unsure に足して返す。
// 足されなかった行の端末は、無いか終わっている。hc ls は、3秒で答えないマシンの端末を、エラーを出さずに落とす（herdr-core 0.1.23 の terminal_list。
// マシンは connected のまま）ので、載っていないだけで「消えた」と読むと、作業中のセッションを二重に起動する（2026-12-27 に実際に起きた）。
// 答えないマシンは、残りの端末を引かずに unsure にする（1つごとに時間切れまで待たないため）。つながっていないマシンの行は、呼び出し側が分ける。
export function addUnlisted(fleet, rows, map, { get = terminalInfo, errorKind = hcErrorKind, describe = describeTerminals } = {}) {
  const infos = [];
  const unsure = [...fleet.unsure];
  const silent = new Set();
  // 閉じられなかった行と、その端末で後から始まった会話の行は、同じ端末を指す。
  const asked = [];
  for (const row of rows) {
    if (!mayHaveTerminal(row) || !map.connected.has(row.machine)) continue;
    if ([...fleet.terminals, ...unsure, ...asked].some((t) => sameTerminal(t, row))) continue;
    asked.push(row);
    const address = addressOf(row, map);
    const skipped = !address || silent.has(row.machine);
    const info = skipped ? null : get(address);
    const verdict = skipped ? 'unsure' : claudeVerdict(info, errorKind());
    if (verdict === 'live') infos.push(info);
    else if (verdict === 'unsure') {
      unsure.push({ address: address ?? '', machine: row.machine, terminal: row.terminal, cwd: row.cwd ?? '', program: frontOf(info) });
      if (!info) silent.add(row.machine);
    }
  }
  return { terminals: [...fleet.terminals, ...describe(infos, map)], unsure };
}

// 端末の今のセッションの行。閉じられなかった端末で次のセッションが始まると、同じ端末の行が2つになるので、終わっていない行を先に見る。
export function rowAt(rows, where) {
  const here = rows.filter((row) => sameTerminal(row, where));
  return here.findLast(isOpenRow) ?? here.at(-1) ?? null;
}

// セッションを止めるときの指し方（端末の address・端末の名前・宛名・セッションID）に当たる端末を、{ terminals, unsure, rows } で返す。rows は当たった一覧の行。
// 一覧の行でも当てるので、/clear・再起動の前のセッションIDや、hc ls に載らない端末の名前でも引ける。引き直すのは当たった行の端末だけ（addUnlisted）。
export function findTarget(target, fleet, rows, map, deps) {
  const at = splitAddress(target, map);
  const matched = rows.filter((row) => mayHaveTerminal(row) && ([row.sid, row.name, ...(row.past_sids ?? [])].includes(target) || (at && sameTerminal(at, row))));
  const { terminals, unsure } = addUnlisted(fleet, matched, map, deps);
  const hit = (t) => [t.address, t.name, t.title, t.sid].includes(target) || matched.some((row) => sameTerminal(t, row));
  return { terminals: terminals.filter(hit), unsure: unsure.filter(hit), rows: matched };
}

// claude の端末（hc get の結果）の並びを、liveClaudeTerminals の terminals の形にする。
function describeTerminals(infos, map) {
  const agentsBy = new Map();
  const terminals = [];
  for (const info of infos) {
    const where = splitAddress(info.address, map);
    if (!where) continue;
    const machineName = machineOf(info.address);
    if (!agentsBy.has(machineName)) agentsBy.set(machineName, agentsFor(info));
    terminals.push({
      address: info.address,
      ...where,
      sid: sessionIdOf(info, agentsBy.get(machineName)),
      title: info.title ?? '',
      name: info.name ?? '',
      status: statusOf(info),
      cwd: cwdOf(info),
      task: info.labels?.task ?? '',
    });
  }
  return terminals;
}

// マシンの対応（machineMap）と、全マシンの claude の端末（liveClaudeTerminals）。どちらかを引けなければ skip で止まる。
export function requireFleet(skip) {
  const map = machineMap();
  if (!map) skip(noMachinesMessage());
  const fleet = liveClaudeTerminals(map);
  if (!fleet) skip(noTerminalsMessage());
  return { map, fleet };
}

// 立て直し（restart）で、一覧の行を旧の端末から新しい端末へ移す。from・to は hc の address。
// 記録できなければ log に出すだけで、立て直しの成否は変えない（一覧を使わない環境では何も出さない）。
export function moveRow({ from, to, sid, name }, log) {
  const map = machineMap();
  const old = map && splitAddress(from, map);
  const now = map && splitAddress(to, map);
  const failed = (why) => log(`一覧の行を新しい端末へ移せなかった（${why}）。後の突き合わせが旧の行を「報告なしで消えた」と出す`);
  if (!old || !now) {
    failed(`マシンを引けない: ${hcError()}`);
    return;
  }
  const outcome = callRegistry('move', { from: { ...old, sid }, to: { ...now, name } });
  if (outcome.error) failed(outcome.error);
  else if (outcome.queued) log(`一覧のマシンに届かないので、行の付け替えを手元に溜めた（${outcome.reason}）`);
}
