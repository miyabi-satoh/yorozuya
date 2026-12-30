// 一覧の行と、生きている端末と、最終報告を突き合わせて、行ごとの状態と、hub が伝えることを決める（reconcile.mjs が使う）。
// hc も DB も叩かない。材料は呼び出し側が集めて渡す。

import { isOpenRow as isOpen } from './registry.mjs';

const key = (machine, terminal) => `${machine}\t${terminal}`;
// 端末（{ machine, terminal }）の並びを、key で引ける集まりにする。
export const terminalKeys = (terminals) => new Set(terminals.map((t) => key(t.machine, t.terminal)));
export const hasTerminal = (keys, { machine, terminal }) => keys.has(key(machine, terminal));

// セッションの名前に、作業の題を添える。
export const withTitle = (name, row) => `${name}${row.title ? `「${row.title}」` : ''}`;

// 行の状態。live は liveClaudeTerminals の要素（マシン・端末で引く）、connected はつながっているマシン（canonicalHost）。
// - live: 端末が生きていて claude が動いている（terminal に hc の様子）。別の端末で見つけた行は moved も付く（stateReader）。
// - ended: 最終報告がある。undelivered は要約に「返信は未達」、closeFailed は閉じられなかった記録があって、端末がまだ生きているか、（止めた記録が無く）生きているかを決められない。
// - stopped: 親か hub が止めた。
// - vanished: 報告の無いまま端末が消えた（fresh は今回見つけたもの。記録する）。
// - unknown: 端末のマシンにつながっていない・答えない・claude が動いているかを決められない。
// unsure は、claude が動いているかを決められなかった端末（マシン・端末の key。fleet.mjs の claudeVerdict）。消えたとは言わない。
// 消えたと決めるのは、呼び出し側が一覧の行の端末を引き直して（fleet.mjs の addUnlisted）、無いか終わっていると分かったものだけ。
export function rowState(row, live, connected, unsure = new Set()) {
  const terminal = live.get(key(row.machine, row.terminal)) ?? null;
  const undecided = !connected.has(row.machine) || hasTerminal(unsure, row);
  if (row.ended_at) {
    return { kind: 'ended', terminal, undelivered: /返信は未達/.test(row.summary ?? ''), closeFailed: Boolean(row.close_failed_at) && (terminal !== null || (undecided && !row.stopped_at)) };
  }
  if (row.stopped_at) return { kind: 'stopped', terminal };
  if (row.vanished_at) return { kind: 'vanished', terminal, fresh: false };
  if (undecided) return { kind: 'unknown', terminal: null };
  if (terminal) return { kind: 'live', terminal };
  return { kind: 'vanished', terminal: null, fresh: true };
}

// 行から rowState を引く関数を作る。
// 端末が消えた行（前に消えたと記録した行も）のセッションが、どの行のものでもない端末で動いていれば（別の端末で `claude --resume` した）、そちらへ移ったものとして live にし、moved を付ける。
function stateReader({ rows, liveTerminals, connected, unsure }) {
  const unsureKeys = terminalKeys(unsure);
  const live = new Map(liveTerminals.map((t) => [key(t.machine, t.terminal), t]));
  const owned = terminalKeys(rows);
  const strays = liveTerminals.filter((t) => t.sid && !hasTerminal(owned, t));
  return (row) => {
    const state = rowState(row, live, connected, unsureKeys);
    if (state.kind !== 'vanished' || state.terminal) return state;
    const terminal = strays.find((t) => t.sid === row.sid) ?? strays.find((t) => row.past_sids?.includes(t.sid));
    return terminal ? { kind: 'live', terminal, moved: true } : state;
  };
}

// 親が生きているか（結果を受け取れるか）。つながっていないマシンの親は、生きているものとして扱う（分からないものを「いない」と言わない）。
function parentAlive(parent, states) {
  if (!parent) return false;
  const state = states.get(parent.id);
  return state ? state.kind === 'live' || state.kind === 'unknown' : isOpen(parent);
}

// 親が最終報告を残す前に子が終わったか。親は子の結果を受けてから終わっている。
const endedBefore = (row, parent) => Boolean(parent?.ended_at) && row.ended_at < parent.ended_at;

// rows は一覧の行（snapshot）、liveTerminals は liveClaudeTerminals の結果、hubId は hub の行の id。
// 返すのは、行ごとの状態と、hub の見出しごとの行と、一覧へ書くこと（apply の引数）。
export function judge({ rows, liveTerminals, connected, hubId = null, unsure = [] }) {
  const stateOf = stateReader({ rows, liveTerminals, connected, unsure });
  const byId = new Map(rows.map((row) => [row.id, row]));
  const states = new Map(rows.map((row) => [row.id, stateOf(row)]));
  // 行のある端末は足さない（閉じられずに残った、終わった行の端末も含む）。伝え済みで材料に無い行の端末は、一覧の側（ensureRow）がセッションIDで見つけて足さない。
  const known = new Set(rows.map((row) => key(row.machine, row.terminal)));
  const movedTo = terminalKeys([...states.values()].filter((state) => state.moved).map((state) => state.terminal));
  const apply = { ensure: [], reopen: [], sids: [], vanished: [], seen: [] };
  const report = { vanished: [], closeFailed: [], orphans: [], finished: [] };

  for (const t of liveTerminals) {
    if (!known.has(key(t.machine, t.terminal)) && !movedTo.has(key(t.machine, t.terminal))) apply.ensure.push({ sid: t.sid, machine: t.machine, terminal: t.terminal, name: t.name, cwd: t.cwd });
  }
  for (const row of rows) {
    const state = states.get(row.id);
    if (state.moved) {
      const { sid, machine, terminal, name, cwd } = state.terminal;
      apply.reopen.push({ id: row.id, sid, machine, terminal, name, cwd });
    }
    if (state.kind === 'live' && state.terminal.sid && state.terminal.sid !== row.sid) apply.sids.push({ id: row.id, sid: state.terminal.sid });
    if (state.kind === 'vanished' && state.fresh) apply.vanished.push(row.id);
    // 消えたと記録した後に端末が見えた（マシンとのつながりが一時切れていた）なら、一覧の側で開き直す。
    // 同じ端末で別のセッション（違うセッションID）が起動したなら、開き直さずに新しい行にする（無関係のセッションを親として生き返らせないため）。
    if (state.kind === 'vanished' && !state.fresh && state.terminal) {
      const sid = state.terminal.sid;
      const same = !sid || sid === row.sid || row.past_sids?.includes(sid);
      if (same) apply.reopen.push({ id: row.id, sid, machine: row.machine, terminal: row.terminal });
      else apply.ensure.push({ sid, machine: row.machine, terminal: row.terminal, name: state.terminal.name, cwd: state.terminal.cwd });
      continue;
    }
    if (row.seen_at) continue;
    const parent = row.parent != null ? byId.get(row.parent) : null;
    const entry = { row, state, parent };
    if (state.kind === 'vanished') {
      report.vanished.push(entry);
    } else if (state.kind === 'ended' && state.closeFailed) {
      report.closeFailed.push(entry);
    } else if (state.kind === 'live' && row.parent != null && !parentAlive(parent, states)) {
      report.orphans.push(entry);
    } else if (state.kind === 'ended') {
      // 親がセッションで生きていれば、結果は親へ返っている（hub 自身が親なら SendMessage で受けている）。親が後から終わったときも同じ。伝えずに伝えたことにする。
      // ただし to_user の印（親でないセッションから受けた依頼の結果）があれば、親は結果を使わないので、ユーザーへ伝える。
      const toUser = row.parent == null || state.undelivered || Boolean(row.to_user) || (row.parent !== hubId && !parentAlive(parent, states) && !endedBefore(row, parent));
      if (toUser) report.finished.push(entry);
      else apply.seen.push(row.id);
    } else if (state.kind === 'stopped') {
      apply.seen.push(row.id);
    }
  }
  for (const list of Object.values(report)) for (const { row } of list) apply.seen.push(row.id);
  return { states, report, apply };
}

// 子の一覧（--children）。親が自分の子の様子を見るためのもので、伝えたかどうかは見ない。
export function judgeChildren({ children, liveTerminals, connected, unsure = [] }) {
  const stateOf = stateReader({ rows: children, liveTerminals, connected, unsure });
  return children.map((row) => ({ row, state: stateOf(row) }));
}

// 知らせを出したマシンを、hub が片付けのセッションを起こすときに使う形で書く。ほかのマシンは launch.mjs の --on に渡す hc の名前を添える。
// map は fleet.mjs の machineMap()。名前を引けないマシンは、マシンの名前だけにする。
export function noticeOn(notice, map) {
  if (notice.machine === map.local) return null;
  return map.byHost.get(notice.machine) ?? null;
}

export function noticeLine(notice, map, when) {
  const on = noticeOn(notice, map);
  const label = notice.machine === map.local ? `${notice.machine}（このマシン）` : on ? `${notice.machine}（--on ${on}）` : notice.machine;
  return `- ${label}: [${notice.kind}] ${notice.text}（${when(notice.at)}）`;
}
