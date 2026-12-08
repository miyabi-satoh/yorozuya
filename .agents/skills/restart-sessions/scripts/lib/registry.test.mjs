// node --test lib/registry.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { applyOp, canonicalHost, children, ensureRow, findRow, getRow, openRegistry, RefusedError, repoKey, snapshot, SPOOLABLE } from './registry.mjs';

function withDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-test-'));
  const db = openRegistry(path.join(dir, 'sub', 'sessions.sqlite'));
  try {
    fn(db);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const mac = (terminal, sid = '') => ({ machine: 'mac-mini-2020', terminal, sid });

test('マシンの名前は小文字にして .local を外す', () => {
  assert.equal(canonicalHost('Mac-Mini-2020.local'), 'mac-mini-2020');
  assert.equal(canonicalHost('x1-nano-g1'), 'x1-nano-g1');
});

test('リポジトリは最後のフォルダーの名前で、worktree は元のリポジトリにまとめる', () => {
  assert.equal(repoKey('/Users/m/Projects/knowledge'), 'knowledge');
  assert.equal(repoKey('/home/m/Projects/knowledge/.claude/worktrees/foo'), 'knowledge');
  assert.equal(repoKey('/home/m/Projects/knowledge/.claude/worktrees/foo/sub'), 'knowledge');
  assert.equal(repoKey('C:\\Users\\m\\Projects\\Knowledge\\'), 'knowledge');
  assert.equal(repoKey('C:/Users/m/Projects/yorozuya/.claude/worktrees/x'), 'yorozuya');
});

test('起動した子は親の行を指す。親が一覧に無ければ、親をユーザーとして足す', () => {
  withDb((db) => {
    const { id, parent } = applyOp(db, 'register', { ...mac('t2', 'child-1'), title: '調べもの', name: 'probe', cwd: '/w', parent: { ...mac('t1', 'hub-1'), cwd: '/hub' } });
    const hub = getRow(db, parent);
    assert.equal(hub.parent, null);
    assert.equal(hub.terminal, 't1');
    const child = getRow(db, id);
    assert.equal(child.parent, hub.id);
    assert.equal(child.title, '調べもの');
    assert.deepEqual(children(db, hub.id).map((row) => row.id), [id]);
  });
});

test('親を渡さずに足した行の親はユーザー（NULL）', () => {
  withDb((db) => {
    const { id, parent } = applyOp(db, 'register', { ...mac('t3', 's3'), title: 'x' });
    assert.equal(parent, null);
    assert.equal(getRow(db, id).parent, null);
  });
});

test('行は終わっていない行の端末が先、次に今か前のセッションIDで引く', () => {
  withDb((db) => {
    const { id } = applyOp(db, 'register', { ...mac('t2', 'a'), title: 'x' });
    assert.equal(findRow(db, mac('t2')).id, id);
    // /clear で同じ端末のセッションIDが変わっても、端末で引ける。揃えると前のIDは past_sids に残る。
    applyOp(db, 'whoami', mac('t2', 'b'));
    const row = getRow(db, id);
    assert.equal(row.sid, 'b');
    assert.deepEqual(row.past_sids, ['a']);
    assert.equal(findRow(db, { sid: 'a' }).id, id);
  });
});

test('立て直しで行は新しい端末へ移り、新しいセッションIDは後から揃う', () => {
  withDb((db) => {
    const { id } = applyOp(db, 'register', { ...mac('t2', 'a'), title: 'x', parent: mac('t1', 'hub') });
    assert.equal(applyOp(db, 'move', { from: mac('t2', 'a'), to: { ...mac('t9'), name: 'x-2' } }).id, id);
    assert.equal(findRow(db, mac('t9')).id, id);
    assert.equal(findRow(db, mac('t2')), null);
    const { self, parent } = applyOp(db, 'whoami', mac('t9', 'c'));
    assert.equal(self.id, id);
    assert.equal(self.sid, 'c');
    assert.equal(parent.terminal, 't1');
  });
});

test('最終報告は行に残り、一覧に無いセッションの報告は親をユーザーとして足す', () => {
  withDb((db) => {
    const { id } = applyOp(db, 'register', { ...mac('t2', 'a'), title: 'x', parent: mac('t1', 'hub') });
    assert.equal(applyOp(db, 'exit', { ...mac('t2', 'a'), summary: '済んだ' }).id, id);
    assert.equal(getRow(db, id).summary, '済んだ');
    const lone = applyOp(db, 'exit', { ...mac('t5', 'z'), summary: 'ユーザーの依頼を済ませた' });
    assert.equal(lone.parent, null);
    assert.equal(getRow(db, lone.id).summary, 'ユーザーの依頼を済ませた');
  });
});

test('消えたと記録した行に後から報告が来たら、報告を残して伝え直せるようにする', () => {
  withDb((db) => {
    const { id } = applyOp(db, 'register', { ...mac('t2', 'a'), title: 'x' });
    applyOp(db, 'apply', { vanished: [id], seen: [id] });
    assert.ok(getRow(db, id).vanished_at);
    applyOp(db, 'exit', { ...mac('t2', 'a'), summary: '遅れて報告' });
    const row = getRow(db, id);
    assert.equal(row.summary, '遅れて報告');
    assert.equal(row.seen_at, null);
  });
});

test('消えた行のセッションが別の端末で生きていれば開き直し、終わった行のIDが別の端末に出たら新しい行にする', () => {
  withDb((db) => {
    const { id } = applyOp(db, 'register', { ...mac('t2', 'a'), title: 'x' });
    applyOp(db, 'apply', { vanished: [id] });
    assert.equal(ensureRow(db, mac('t7', 'a')).id, id);
    assert.equal(getRow(db, id).vanished_at, null);
    assert.equal(getRow(db, id).terminal, 't7');
    applyOp(db, 'exit', { ...mac('t7', 'a'), summary: '済んだ' });
    const again = ensureRow(db, mac('t8', 'a'));
    assert.notEqual(again.id, id);
    assert.equal(again.parent, null);
  });
});

test('止めた・閉じられなかったを記録し、止めた人を残す', () => {
  withDb((db) => {
    const { id, parent } = applyOp(db, 'register', { ...mac('t2', 'a'), title: 'x', parent: mac('t1', 'p') });
    applyOp(db, 'exit', { ...mac('t2', 'a'), summary: '済んだ' });
    applyOp(db, 'close-failed', mac('t2', 'a'));
    assert.ok(getRow(db, id).close_failed_at);
    assert.deepEqual(applyOp(db, 'stop', { target: mac('t2', 'a'), by: mac('t1') }), { id, by: parent });
    assert.equal(getRow(db, id).stopped_by, parent);
  });
});

test('突き合わせの材料は、終わっていない行・伝えていない行・それらの親', () => {
  withDb((db) => {
    const { id: a, parent: hub } = applyOp(db, 'register', { ...mac('t2', 'a'), title: 'x', parent: mac('t1', 'hub') });
    const { id: b } = applyOp(db, 'register', { ...mac('t3', 'b'), title: 'y', parent: mac('t1', 'hub') });
    applyOp(db, 'exit', { ...mac('t3', 'b'), summary: '済んだ' });
    applyOp(db, 'seen', { ids: [b] });
    applyOp(db, 'apply', { seen: [hub] });
    const ids = snapshot(db).map((row) => row.id).sort();
    assert.deepEqual(ids, [hub, a].sort());
  });
});

test('apply は一覧に無い生きた端末を親ユーザーで足し、セッションIDを揃える', () => {
  withDb((db) => {
    const { ensured } = applyOp(db, 'apply', { ensure: [{ ...mac('t4', 'u'), name: 'mine', cwd: '/w' }] });
    assert.equal(ensured.length, 1);
    assert.equal(getRow(db, ensured[0]).parent, null);
    applyOp(db, 'apply', { sids: [{ id: ensured[0], sid: 'u2' }] });
    assert.equal(getRow(db, ensured[0]).sid, 'u2');
  });
});

test('知らない操作は投げる', () => {
  withDb((db) => {
    assert.throws(() => applyOp(db, 'nope', {}), /知らない操作/);
  });
});

test('立て直しの間に消えたと記録された行も、move で新しい端末へ移り、消えた印と伝えた印が外れる', () => {
  withDb((db) => {
    const { id } = applyOp(db, 'register', { ...mac('t2', 'a'), title: 'x', parent: mac('t1', 'hub') });
    applyOp(db, 'apply', { vanished: [id], seen: [id] });
    assert.equal(applyOp(db, 'move', { from: mac('t2', 'a'), to: { ...mac('t9'), name: 'x-2' } }).id, id);
    const row = getRow(db, id);
    assert.equal(row.terminal, 't9');
    assert.equal(row.vanished_at, null);
    assert.equal(row.seen_at, null);
    assert.ok(applyOp(db, 'whoami', mac('t9', 'c')).parent);
  });
});

test('起動から記録までの間に足された行や先に届いた報告の行があれば、register はその行に親と題を入れる', () => {
  withDb((db) => {
    const { ensured } = applyOp(db, 'apply', { ensure: [mac('t2', 'a')] });
    const { id, parent } = applyOp(db, 'register', { ...mac('t2', 'a'), title: '題', parent: mac('t1', 'hub') });
    assert.equal(id, ensured[0]);
    assert.equal(getRow(db, id).parent, parent);
    assert.equal(getRow(db, id).title, '題');
    assert.equal(applyOp(db, 'list', {}).rows.filter((row) => row.terminal === 't2').length, 1);
  });
});

test('消えたと記録すると伝えた印が外れ、開き直しても外れる', () => {
  withDb((db) => {
    const { id } = applyOp(db, 'register', { ...mac('t2', 'a'), title: 'x' });
    applyOp(db, 'seen', { ids: [id] });
    applyOp(db, 'apply', { vanished: [id] });
    assert.equal(getRow(db, id).seen_at, null);
    applyOp(db, 'seen', { ids: [id] });
    applyOp(db, 'apply', { reopen: [{ id, ...mac('t2', 'a') }] });
    assert.equal(getRow(db, id).vanished_at, null);
    assert.equal(getRow(db, id).seen_at, null);
  });
});

test('開いた行が別の端末で見つかったときは、セッションIDを戻さない', () => {
  withDb((db) => {
    const { id } = applyOp(db, 'register', { ...mac('t2', 'old'), title: 'x' });
    applyOp(db, 'move', { from: mac('t2', 'old'), to: mac('t9', 'new') });
    assert.equal(ensureRow(db, mac('t2', 'old')).id, id);
    assert.equal(getRow(db, id).sid, 'new');
  });
});

test('知らせは伝えるまで snapshot に出て、apply の noticesSeen で消える', () => {
  withDb((db) => {
    const { id } = applyOp(db, 'notice', { machine: 'aero-13be', kind: 'disk-low', text: '空きが 18.0GB で、20GB を切った', at: '2026-12-08T01:00:00.000Z' });
    const first = applyOp(db, 'snapshot', {});
    assert.equal(first.notices.length, 1);
    assert.equal(first.notices[0].id, id);
    assert.equal(first.notices[0].at, '2026-12-08T01:00:00.000Z');
    applyOp(db, 'apply', { noticesSeen: [id] });
    assert.deepEqual(applyOp(db, 'snapshot', {}).notices, []);
  });
});

test('知らせは machine・kind・text が無ければ断り、届かないときは溜めてよい', () => {
  withDb((db) => {
    assert.throws(() => applyOp(db, 'notice', { machine: 'aero-13be', kind: 'disk-low' }), RefusedError);
    assert.throws(() => applyOp(db, 'notice', { kind: 'disk-low', text: 'x' }), RefusedError);
    assert.throws(() => applyOp(db, 'notice', { machine: 'aero-13be', text: 'x' }), RefusedError);
  });
  assert.ok(SPOOLABLE.has('notice'));
});
