// hc でつながる全マシンの claude の端末を、一覧（lib/registry.mjs）の形（マシン・端末）で引く。
// 一覧はマシンを canonicalHost の形で持ち、hc の address の前に付く名前（`linux/t5` の linux）は見るマシンごとに違うので、ここで行き来させる。

import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { callRegistry, localHost } from './registry-client.mjs';
import { canonicalHost } from './registry.mjs';
import { agentsFor, claudePids, cwdOf, hc, hcError, isClaude, machineOf, noMachinesMessage, noTerminalsMessage, selfId, sessionIdOf, sessionOf, statusOf, terminalInfo } from './hc.mjs';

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

// hc ls の項目が、生きた claude の端末として載っているか。
export const listedAsClaude = (t) => t?.state === 'live' && t.agent === 'claude-code';

// 全マシンの、生きていて claude が前に出ている端末。hc ls はつながっているほかのマシンの端末も並べる（`linux/t5`）。
// セッションIDは、マシンごとに claude agents を1回だけ引いて当てる。
// 返すのは { terminals, unsure }。unsure は、hc ls に claude の端末として載っていたのに中身（hc get）を読めなかった端末で、
// 一時の失敗（ほかのマシンの時間切れなど）で、生きているセッションを「消えた」と読まないために分けて返す。hc ls を読めなければ null（理由は hcError()）。
export function liveClaudeTerminals(map) {
  const listed = hc(['ls'])?.terminals;
  if (!Array.isArray(listed)) return null;
  const unsure = [];
  const infos = [];
  for (const t of listed.filter(listedAsClaude)) {
    const info = terminalInfo(t.address);
    if (info) {
      if (isClaude(info)) infos.push(info);
    } else {
      const where = splitAddress(t.address, map);
      if (where) unsure.push({ address: t.address, ...where, cwd: t.cwd ?? '' });
    }
  }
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
  return { terminals, unsure };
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
