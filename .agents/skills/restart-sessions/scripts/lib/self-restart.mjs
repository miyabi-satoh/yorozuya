// 自分で再起動する条件の判定（watch-self-restart.mjs が使う）。

import { addUnlisted, listedAsClaude, liveClaudeTerminals, machineMap, sameTerminal } from './fleet.mjs';
import { hc, hcErrorKind, isWorking, statusOf, terminalInfo } from './hc.mjs';
import { judge } from './reconcile.mjs';
import { callRegistry } from './registry-client.mjs';
import { isOpenRow } from './registry.mjs';

const parse = (line) => {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
};

// 会話の記録（JSONL の全文）から、自動の圧縮（auto-compact）の回数と、会話の始まりの時刻を読む。
// 手で行った圧縮（/compact。trigger が manual）と、サブエージェントの中の圧縮は数えない。
// 会話の本文に同じ語が出ても数えないよう、語で絞った行を JSON として読んで見分ける。
export function readTranscript(text) {
  let compacts = 0;
  let startedAt = '';
  for (const line of text.split('\n')) {
    if (!startedAt && line.includes('"timestamp"')) {
      const at = parse(line)?.timestamp;
      if (typeof at === 'string' && Number.isFinite(Date.parse(at))) startedAt = at;
    }
    if (!line.includes('compact_boundary')) continue;
    const record = parse(line);
    if (record?.type === 'system' && record.subtype === 'compact_boundary' && !record.isSidechain && record.compactMetadata?.trigger === 'auto') compacts += 1;
  }
  return { compacts, startedAt };
}

// 会話の始まり（ISO の時刻）の後に、ほかのセッションが起動したか終わったか。selfId は自分の行の id。
// 再起動した先で何も始めていないのに、「ほかのセッションがいない」だけで再起動を繰り返さないために見る。
// 始まりの前から動いていて後で終わったものも数える（ほかのセッションを残したまま再起動した後、それが終わったとき）。
// 消えた時刻（vanished_at）は、消えたのでなく突き合わせが気づいた時刻なので、始まりの前に消えたものを取り違えないよう数えない。
export function workedSince(rows, selfId, startedAt) {
  const from = Date.parse(startedAt);
  if (!Number.isFinite(from)) return false;
  return rows.some((row) => row.id !== selfId && [row.started_at, row.ended_at, row.stopped_at].some((at) => at && Date.parse(at) > from));
}

// 突き合わせ（reconcile.mjs の judge）の report に、まだユーザーに伝えていない行が残っているか。
export const hasUntold = (report) => Object.values(report).some((list) => list.length > 0);

// ほかの claude のセッションがどのマシンにもなく、その結果をすべてユーザーに伝えてあり、この会話の間に作業があったか。
// つながらない・答えないマシンや、動いているかを決められない端末があって数えきれないときは false。一覧は読むだけにする（ほかのマシンの一覧に溜めた書き込みが残っていれば、読む前に送られる）。
// deps はテストで差し替える（describe は addUnlisted の既定を使うので、ここには無い）。
const DEPS = { hc, hcErrorKind, terminalInfo, machineMap, liveClaudeTerminals, callRegistry };
export function aloneAfterWork({ self, sessionId, startedAt }, deps = DEPS) {
  const map = deps.machineMap();
  if (!map) return false;
  for (const [host, name] of map.byHost) {
    if (!map.connected.has(host)) return false;
    // hc ls は、答えの遅いマシンの端末をエラーを出さずに落とす（fleet.mjs の addUnlisted）。無い端末を引き、not_found と返るかで、マシンが答えることを確かめる。
    if (deps.terminalInfo(`${name}/t0`) === null && deps.hcErrorKind() !== 'not_found') return false;
  }
  // 端末ごとに引く前に、並びだけで分かるものを外す。
  const listed = deps.hc(['ls'])?.terminals;
  if (!Array.isArray(listed) || listed.some((t) => listedAsClaude(t) && t.address !== self)) return false;
  const rows = deps.callRegistry('list', {}).result?.rows;
  const unseen = deps.callRegistry('snapshot', {}).result?.rows;
  const fleet = deps.liveClaudeTerminals(map);
  if (!rows || !unseen || !fleet) return false;
  const me = { machine: map.local, terminal: self };
  const { terminals, unsure } = addUnlisted(fleet, rows, map, { get: deps.terminalInfo, errorKind: deps.hcErrorKind, describe: deps.describe });
  if (unsure.length || terminals.some((t) => !sameTerminal(t, me))) return false;
  const mine = rows.find((row) => sameTerminal(row, me) && isOpenRow(row)) ?? rows.find((row) => row.sid === sessionId);
  const { report } = judge({ rows: unseen, liveTerminals: terminals, unsure, connected: map.connected, hubId: mine?.id ?? null });
  return !hasUntold(report) && workedSince(rows, mine?.id ?? null, startedAt);
}

// 手番が終わったまま続いている間の始まりを、見るたびに更新する。prev は前回の戻り値（初回は null）。
// 作業中・問いの待ち（blocked）なら since を null にする。turn が進んでいれば、見ていない間に手番があったので数え直す。
// 短い手番は見る前に終わることがあり、Stop の hook は中断した手番では動かないので、turn も見る。
export function trackQuiet(prev, info, now) {
  const turn = info?.turn ?? null;
  if (!info || isWorking(info) || statusOf(info) === 'blocked') return { turn, since: null };
  if (prev?.since != null && prev.turn === turn) return prev;
  return { turn, since: now };
}

// この Stop で見張りを始めるか。mark は同じ端末の前の見張りが残したもの（無ければ null）。
// 見張りが起こした手番の終わりでは始めない。再起動を見送った後に、誰も話していないのに起こし続けないため。次に誰かが話した手番の終わりで、また始まる。
// 起こした手番かは、Stop の hook が続けさせた手番（stop_hook_active）で、直前の見張りが起こした記録があるかで見る。
// ほかの Stop の hook が返答を差し戻した手番も stop_hook_active になるが、そのときは起こした記録が無い。
export function shouldWatch(mark, { sessionId, stopHookActive }) {
  return !(stopHookActive && mark?.firedFor === sessionId);
}
