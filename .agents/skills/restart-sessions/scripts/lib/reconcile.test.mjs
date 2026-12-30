// node --test lib/reconcile.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { judge, judgeChildren, noticeLine, rowState } from './reconcile.mjs';

const MAC = 'my-mac';
const LINUX = 'my-linux';
const connected = new Set([MAC, LINUX]);
let next = 1;
const row = (over = {}) => ({ id: next++, sid: `s${next}`, parent: null, title: '', machine: MAC, terminal: `t${next}`, name: '', cwd: '/w', seen_at: null, ended_at: null, vanished_at: null, stopped_at: null, close_failed_at: null, summary: null, ...over });
const term = (r, over = {}) => ({ address: r.terminal, machine: r.machine, terminal: r.terminal, sid: r.sid, title: 'x-1/mac', name: r.name, status: 'working', cwd: r.cwd, ...over });

test('行の状態: 生きている・終わった・消えた・分からない・止めた', () => {
  const live = new Map();
  const alive = row();
  live.set(`${alive.machine}\t${alive.terminal}`, term(alive));
  assert.equal(rowState(alive, live, connected).kind, 'live');
  assert.deepEqual(rowState(row(), live, connected), { kind: 'vanished', terminal: null, fresh: true });
  assert.equal(rowState(row({ machine: 'my-windows' }), live, connected).kind, 'unknown');
  assert.equal(rowState(row({ stopped_at: 'x' }), live, connected).kind, 'stopped');
  const ended = rowState(row({ ended_at: 'x', summary: 'PR #1。残り: 返信は未達' }), live, connected);
  assert.equal(ended.kind, 'ended');
  assert.equal(ended.undelivered, true);
  assert.equal(ended.closeFailed, false);
  const stuck = row({ ended_at: 'x', close_failed_at: 'y', summary: '済んだ' });
  live.set(`${stuck.machine}\t${stuck.terminal}`, term(stuck));
  assert.equal(rowState(stuck, live, connected).closeFailed, true);
  assert.equal(rowState(stuck, new Map(), connected).closeFailed, false);
  const undecided = new Set([`${stuck.machine}\t${stuck.terminal}`]);
  assert.equal(rowState(stuck, new Map(), connected, undecided).closeFailed, true);
  assert.equal(rowState({ ...stuck, machine: 'my-windows' }, new Map(), connected).closeFailed, true);
  assert.equal(rowState({ ...stuck, stopped_at: 'z' }, new Map(), connected, undecided).closeFailed, false);
});

test('hub の見出し: 消えた・閉じられなかった・親がいない・ユーザーの子と届かなかった結果を出し、hub が受けた結果は出さずに伝えた印だけ付ける', () => {
  const hub = row({ cwd: '/hub' });
  const fromHub = row({ parent: hub.id, ended_at: 'x', summary: 'hub へ返した' });
  const undelivered = row({ parent: hub.id, ended_at: 'x', summary: '済んだ。残り: 返信は未達' });
  const byUser = row({ ended_at: 'x', summary: 'ユーザーの依頼を済ませた' });
  const crashed = row({ parent: hub.id });
  const deadParent = row({ ended_at: 'x', summary: '親の仕事' });
  const orphan = row({ parent: deadParent.id });
  const orphanDone = row({ parent: deadParent.id, ended_at: 'x', summary: '親が先に終わった' });
  const stuck = row({ parent: hub.id, ended_at: 'x', close_failed_at: 'y', summary: '閉じられない' });
  const childOfLive = row({ parent: orphan.id, ended_at: 'x', summary: '親へ返した' });
  const elsewhere = row({ machine: 'my-windows', parent: hub.id });
  const stopped = row({ parent: hub.id, stopped_at: 'x' });
  const seen = row({ parent: null, ended_at: 'x', summary: '伝え済み', seen_at: 'x' });
  const rows = [hub, fromHub, undelivered, byUser, crashed, deadParent, orphan, orphanDone, stuck, childOfLive, elsewhere, stopped, seen];
  const newcomer = { address: 'linux/t50', machine: LINUX, terminal: 't50', sid: 'n', title: 'app-c-1/linux', name: 'n', status: 'idle', cwd: '/home/m/Projects/app-c' };
  const liveTerminals = [term(hub, { sid: 'hub-new' }), term(orphan), term(stuck), newcomer];
  const { report, apply } = judge({ rows, liveTerminals, connected, hubId: hub.id });
  const ids = (list) => list.map((entry) => entry.row.id);
  assert.deepEqual(ids(report.vanished), [crashed.id]);
  assert.deepEqual(ids(report.closeFailed), [stuck.id]);
  assert.deepEqual(ids(report.orphans), [orphan.id]);
  // deadParent はユーザーの子（親が NULL）なので出す。childOfLive は親が生きているので出さない。
  assert.deepEqual(ids(report.finished).sort(), [undelivered.id, byUser.id, deadParent.id, orphanDone.id].sort());
  assert.deepEqual(apply.vanished, [crashed.id]);
  assert.deepEqual(apply.sids, [{ id: hub.id, sid: 'hub-new' }]);
  assert.deepEqual(apply.ensure, [{ sid: 'n', machine: LINUX, terminal: 't50', name: 'n', cwd: '/home/m/Projects/app-c' }]);
  const seenIds = new Set(apply.seen);
  for (const r of [fromHub, childOfLive, stopped, crashed, stuck, orphan, undelivered, byUser, deadParent, orphanDone]) assert.ok(seenIds.has(r.id), `seen ${r.id}`);
  for (const r of [hub, elsewhere, seen]) assert.ok(!seenIds.has(r.id), `not seen ${r.id}`);
});

test('親が生きていても、to_user の印のある最終報告はユーザーへ伝える', () => {
  const parent = row();
  const marked = row({ parent: parent.id, ended_at: 'x', summary: '親でない依頼の結果', to_user: 1 });
  const plain = row({ parent: parent.id, ended_at: 'x', summary: '親へ返した', to_user: 0 });
  const { report, apply } = judge({ rows: [parent, marked, plain], liveTerminals: [term(parent)], connected });
  assert.deepEqual(report.finished.map((entry) => entry.row.id), [marked.id]);
  assert.ok(apply.seen.includes(marked.id));
  assert.ok(apply.seen.includes(plain.id));
});

test('つながっていないマシンの親は生きているものとして扱い、子を「親がいない」にしない', () => {
  const parent = row({ machine: 'my-windows' });
  const child = row({ parent: parent.id });
  const { report } = judge({ rows: [parent, child], liveTerminals: [term(child)], connected, hubId: null });
  assert.deepEqual(report.orphans, []);
});

test('子の一覧は伝えた印に関わらず全部の子の状態を返す', () => {
  const a = row({ parent: 1, seen_at: 'x', ended_at: 'x', summary: '済んだ' });
  const b = row({ parent: 1 });
  const judged = judgeChildren({ children: [a, b], liveTerminals: [term(b)], connected });
  assert.deepEqual(judged.map(({ state }) => state.kind), ['ended', 'live']);
});

test('子が親より先に終わっていれば、後で親が終わっても、結果を伝え直さない', () => {
  const parent = row({ parent: 1, ended_at: '2026-01-01T02:00:00.000Z', summary: '親の仕事' });
  const before = row({ parent: parent.id, ended_at: '2026-01-01T01:00:00.000Z', summary: '親へ返した' });
  const after = row({ parent: parent.id, ended_at: '2026-01-01T03:00:00.000Z', summary: '親が先に終わった' });
  const undelivered = row({ parent: parent.id, ended_at: '2026-01-01T01:00:00.000Z', summary: '残り: 返信は未達' });
  const { report, apply } = judge({ rows: [parent, before, after, undelivered], liveTerminals: [], connected, hubId: null });
  assert.deepEqual(report.finished.map((e) => e.row.id), [parent.id, after.id, undelivered.id]);
  assert.ok(apply.seen.includes(before.id));
});

test('別の端末で開き直したセッションは、消えたとせず、行をその端末へ移す', () => {
  const moved = row({ parent: 1, past_sids: ['before-clear'] });
  const stray = (sid) => term(moved, { terminal: 't99', sid, name: 'again', cwd: '/other' });
  for (const sid of [moved.sid, 'before-clear']) {
    const { report, apply } = judge({ rows: [moved], liveTerminals: [stray(sid)], connected, hubId: null });
    assert.deepEqual([report.vanished, apply.vanished, apply.ensure], [[], [], []], sid);
    assert.deepEqual(apply.reopen, [{ id: moved.id, sid, machine: moved.machine, terminal: 't99', name: 'again', cwd: '/other' }]);
    assert.equal(judgeChildren({ children: [moved], liveTerminals: [stray(sid)], connected })[0].state.kind, 'live');
  }
  // 消えたと記録した後に開き直したときも同じ
  const gone = { ...moved, vanished_at: 'x' };
  const later = judge({ rows: [gone], liveTerminals: [stray(gone.sid)], connected, hubId: null });
  assert.deepEqual([later.report.vanished, later.apply.ensure, later.apply.reopen.map((e) => e.terminal)], [[], [], ['t99']]);
  assert.equal(judgeChildren({ children: [gone], liveTerminals: [stray(gone.sid)], connected })[0].state.kind, 'live');
  // 元の端末がまだ生きていれば、行はそのまま（再起動の間は、新旧の端末が並ぶ）。別のセッションの端末へは移さない。
  assert.deepEqual(judge({ rows: [moved], liveTerminals: [term(moved), stray(moved.sid)], connected, hubId: null }).apply.reopen, []);
  assert.deepEqual(judge({ rows: [moved], liveTerminals: [stray('other')], connected, hubId: null }).apply.vanished, [moved.id]);
});

test('消えたと記録した行の端末が見えたら、報告せずに開き直す', () => {
  const back = row({ vanished_at: 'x' });
  const { report, apply } = judge({ rows: [back], liveTerminals: [term(back)], connected, hubId: null });
  assert.deepEqual(report.vanished, []);
  assert.deepEqual(apply.reopen.map((e) => e.id), [back.id]);
});

test('hc get で読めなかった端末の行は、消えたとせず分からないにする', () => {
  const r = row();
  const { report, apply } = judge({ rows: [r], liveTerminals: [], unsure: [{ machine: r.machine, terminal: r.terminal }], connected, hubId: null });
  assert.deepEqual(report.vanished, []);
  assert.deepEqual(apply.vanished, []);
});

test('消えた行の端末で別のセッションIDが動いていれば、開き直さずに新しい行にする', () => {
  const back = row({ vanished_at: 'x', past_sids: [] });
  const { apply } = judge({ rows: [back], liveTerminals: [term(back, { sid: 'other' })], connected, hubId: null });
  assert.deepEqual(apply.reopen, []);
  assert.deepEqual(apply.ensure.map((e) => e.sid), ['other']);
});

test('知らせの行: このマシン・--on の名前・名前を引けないマシン', () => {
  const map = { local: MAC, byHost: new Map([[LINUX, 'linux']]) };
  const when = (iso) => `@${iso}`;
  const notice = (machine) => ({ id: 1, machine, kind: 'disk-low', text: '空きが 18.0GB で、20GB を切った', at: 'T' });
  assert.equal(noticeLine(notice(MAC), map, when), `- ${MAC}（このマシン）: [disk-low] 空きが 18.0GB で、20GB を切った（@T）`);
  assert.equal(noticeLine(notice(LINUX), map, when), `- ${LINUX}（--on linux）: [disk-low] 空きが 18.0GB で、20GB を切った（@T）`);
  assert.equal(noticeLine(notice('my-windows'), map, when), '- my-windows: [disk-low] 空きが 18.0GB で、20GB を切った（@T）');
});
