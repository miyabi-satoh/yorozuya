// hc でつながる全マシンの claude の端末を、一覧（lib/registry.mjs）の形（マシン・端末）で引く。
// 一覧はマシンを canonicalHost の形で持ち、hc の address の前に付く名前（`aero/t5` の aero）は見るマシンごとに違うので、ここで行き来させる。

import os from 'node:os';

import { callRegistry } from './registry-client.mjs';
import { canonicalHost } from './registry.mjs';
import { claudeAgents, claudeBinOf, cwdOf, hc, hcError, isClaude, selfId, sessionIdOf, sessionOf, statusOf, terminalInfo } from './hc.mjs';

// hc の名前とマシン（canonicalHost）の対応と、つながっているマシン。取れなければ null。
export function machineMap() {
  const machines = hc(['machine', 'ls'])?.machines;
  if (!Array.isArray(machines)) return null;
  const local = canonicalHost(os.hostname());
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

// hc の address（`t5`・`aero/t5`）を一覧の形 { machine, terminal } にする。知らないマシンの名前なら null。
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

// 呼び出し元自身（HC_TERMINAL_ID の端末で claude が動いているとき）。claude の端末でなければ null。map は local だけを使う。
export function selfWho(map, { timeout } = {}) {
  const self = selfId();
  const info = self ? terminalInfo(self, { timeout }) : null;
  if (!info || !isClaude(info)) return null;
  return { sid: sessionOf(info), machine: map.local, terminal: self, name: info.name ?? '', cwd: cwdOf(info), title: info.title ?? '', info };
}

// 全マシンの、生きていて claude が前に出ている端末。hc ls はつながっているほかのマシンの端末も並べる（`aero/t5`）。
// セッションIDは、マシンごとに claude agents を1回だけ引いて当てる。
// 返すのは { terminals, unsure }。unsure は、hc ls に claude の端末として載っていたのに中身（hc get）を読めなかった端末で、
// 一時の失敗（ほかのマシンの時間切れなど）で、生きているセッションを「消えた」と読まないために分けて返す。hc ls を読めなければ null（理由は hcError()）。
export function liveClaudeTerminals(map) {
  const listed = hc(['ls'])?.terminals;
  if (!Array.isArray(listed)) return null;
  const unsure = [];
  const infos = [];
  for (const t of listed.filter((t) => t?.state === 'live' && t.agent === 'claude-code')) {
    const info = terminalInfo(t.address);
    if (info) {
      if (isClaude(info)) infos.push(info);
    } else {
      const where = splitAddress(t.address, map);
      if (where) unsure.push({ address: t.address, ...where });
    }
  }
  const agentsBy = new Map();
  const terminals = [];
  for (const info of infos) {
    const where = splitAddress(info.address, map);
    if (!where) continue;
    const machineName = info.address.includes('/') ? info.address.split('/')[0] : '';
    if (!agentsBy.has(machineName)) {
      const windows = machineName ? /^[A-Za-z]:/.test(cwdOf(info)) : undefined;
      agentsBy.set(machineName, claudeAgents(machineName, { windows, bin: claudeBinOf(info) }));
    }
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

// 立て直し（restart）で、一覧の行を旧の端末から新しい端末へ移す。from・to は hc の address。
// 返すのは、呼び出し元が log に出す一文（記録できたか、一覧を使わない環境なら ''）。立て直しの成否は変えない。
export function moveRow({ from, to, sid, name }) {
  const map = machineMap();
  const old = map && splitAddress(from, map);
  const now = map && splitAddress(to, map);
  if (!old || !now) return `一覧の行を新しい端末へ移せなかった（マシンを引けない: ${hcError()}）。後の突き合わせが旧の行を「報告なしで消えた」と出す`;
  const outcome = callRegistry('move', { from: { ...old, sid }, to: { ...now, name } });
  if (outcome.disabled) return '';
  if (outcome.error) return `一覧の行を新しい端末へ移せなかった（${outcome.error}）。後の突き合わせが旧の行を「報告なしで消えた」と出す`;
  if (outcome.queued) return `一覧のマシンに届かないので、行の付け替えを手元に溜めた（${outcome.reason}）`;
  return '';
}
