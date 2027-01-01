// node --test lib/registry.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { applyOp, canonicalHost, children, ensureRow, findRow, getRow, openRegistry, RefusedError, repoKey, repoRoot, sameRepo, snapshot, SPOOLABLE } from './registry.mjs';

test('sameRepo は、名前が同じで場所の違うフォルダーを、片方が git の中、もう片方が外と分かったときだけ別のものとする', () => {
  const never = () => assert.fail('git を確かめなくてよい');
  const skipCheck = { aInside: never, bInside: never };
  const clone = '/home/m/Projects/app';
  // 場所が同じなら（ホームの違いと worktree を除いて）、git を確かめずに同じとする
  assert.equal(sameRepo('/Users/m/Projects/app', clone, skipCheck), true);
  assert.equal(sameRepo('C:\\Users\\m\\Projects\\App\\', clone, skipCheck), true);
  assert.equal(sameRepo(`${clone}/.claude/worktrees/x/sub`, clone, skipCheck), true);
  // 名前が違えば、確かめるまでもなく別
  assert.equal(sameRepo('/home/m/Projects/other', clone, skipCheck), false);
  // 場所が違えば git を確かめる。片方でも分からなければ（null）同じとする
  const works = '/home/m/Documents/app';
  const check = (aInside, bInside) => sameRepo(works, clone, { aInside: () => aInside, bInside: () => bInside });
  assert.equal(check(true, false), false);
  assert.equal(check(false, true), false);
  assert.equal(check(true, true), true);
  for (const known of [true, false, null]) {
    assert.equal(check(known, null), true);
    assert.equal(check(null, known), true);
  }
  // どちらも外なら、シンボリックリンクで違う場所に見える同じフォルダーかもしれない
  assert.equal(check(false, false), true);
  assert.equal(sameRepo('D:\\Projects\\app', clone, { aInside: () => true, bInside: () => true }), true);
});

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

const mac = (terminal, sid = '') => ({ machine: 'my-mac', terminal, sid });

test('マシンの名前は小文字にして .local を外す', () => {
  assert.equal(canonicalHost('My-Mac.local'), 'my-mac');
  assert.equal(canonicalHost('my-win-11'), 'my-win-11');
});

test('リポジトリは最後のフォルダーの名前で、worktree は元のリポジトリにまとめる', () => {
  assert.equal(repoKey('/Users/m/Projects/knowledge'), 'knowledge');
  assert.equal(repoKey('/home/m/Projects/knowledge/.claude/worktrees/foo'), 'knowledge');
  assert.equal(repoKey('/home/m/Projects/knowledge/.claude/worktrees/foo/sub'), 'knowledge');
  assert.equal(repoKey('C:\\Users\\m\\Projects\\Knowledge\\'), 'knowledge');
  assert.equal(repoKey('C:/Users/m/Projects/yorozuya/.claude/worktrees/x'), 'yorozuya');
  assert.equal(repoRoot('C:\\Users\\m\\app\\.claude\\worktrees\\x\\sub'), 'C:\\Users\\m\\app');
  assert.equal(repoRoot('/home/m/app/.claude/worktrees-old'), '/home/m/app/.claude/worktrees-old');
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

test('whoami は親をたどった先頭の行も返す', () => {
  withDb((db) => {
    applyOp(db, 'register', { ...mac('t2', 'a'), title: 'x', parent: mac('t1', 'hub') });
    applyOp(db, 'register', { ...mac('t3', 'b'), title: 'y', parent: mac('t2', 'a') });
    const child = applyOp(db, 'whoami', mac('t3', 'b'));
    assert.equal(child.parent.terminal, 't2');
    assert.equal(child.root.terminal, 't1');
    const top = applyOp(db, 'whoami', mac('t1', 'hub'));
    assert.equal(top.root.id, top.self.id);
    assert.deepEqual(applyOp(db, 'whoami', mac('t8', 'z')), { self: null, parent: null, root: null });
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
    const running = () => applyOp(db, 'list', { running: true }).rows.map((row) => row.id);
    applyOp(db, 'exit', { ...mac('t2', 'a'), summary: '済んだ' });
    assert.deepEqual(running(), [parent]);
    applyOp(db, 'close-failed', mac('t2', 'a'));
    assert.ok(getRow(db, id).close_failed_at);
    assert.deepEqual(running(), [id, parent].sort((x, y) => x - y), '閉じられなかった端末は、まだ動いていうる');
    assert.deepEqual(applyOp(db, 'list', { open: true }).rows.map((row) => row.id), [parent]);
    assert.deepEqual(applyOp(db, 'stop', { target: mac('t2', 'a'), by: mac('t1') }), { id, by: parent });
    assert.equal(getRow(db, id).stopped_by, parent);
    assert.deepEqual(running(), [parent]);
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
    // 消えたと記録する前に別の端末へ移った行は、名前と作業フォルダーも移り、伝えた印は残る。
    applyOp(db, 'seen', { ids: [id] });
    applyOp(db, 'apply', { reopen: [{ id, ...mac('t9', 'a'), name: 'again', cwd: '/other' }] });
    const { terminal, name, cwd, seen_at } = getRow(db, id);
    assert.deepEqual([terminal, name, cwd, Boolean(seen_at)], ['t9', 'again', '/other', true]);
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
    const { id } = applyOp(db, 'notice', { machine: 'my-linux', kind: 'disk-low', text: '空きが 18.0GB で、20GB を切った', at: '2026-12-08T01:00:00.000Z' });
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
    assert.throws(() => applyOp(db, 'notice', { machine: 'my-linux', kind: 'disk-low' }), RefusedError);
    assert.throws(() => applyOp(db, 'notice', { kind: 'disk-low', text: 'x' }), RefusedError);
    assert.throws(() => applyOp(db, 'notice', { machine: 'my-linux', text: 'x' }), RefusedError);
  });
  assert.ok(SPOOLABLE.has('notice'));
});

const T = '202612031551';

test('着手の印: 付ける・ほかの行には付けない・同じ行は付け直せる・外す', () => {
  withDb((db) => {
    const a = applyOp(db, 'claim', { todo: T, ...mac('t1', 'sa'), name: 'a-mac' });
    assert.equal(a.ok, true);
    const [listed] = applyOp(db, 'claims').claims;
    assert.equal(listed.todo, T);
    assert.equal(typeof listed.todo, 'string');
    assert.equal(listed.id, a.id);
    assert.equal(listed.name, 'a-mac');
    assert.equal(listed.terminal, 't1');

    const b = applyOp(db, 'claim', { todo: T, ...mac('t2', 'sb') });
    assert.equal(b.ok, false);
    assert.equal(b.holder.id, a.id);
    assert.equal(b.holder.sid, 'sa');
    assert.equal(b.holder.claimed_at, listed.claimed_at);

    const again = applyOp(db, 'claim', { todo: T, ...mac('t1', 'sa') });
    assert.deepEqual([again.ok, again.id], [true, a.id]);
    assert.equal(applyOp(db, 'claims').claims[0].claimed_at, listed.claimed_at);

    const refused = applyOp(db, 'release', { todo: T, ...mac('t2', 'sb') });
    assert.equal(refused.released, false);
    assert.equal(refused.holder.id, a.id);
    assert.deepEqual(applyOp(db, 'release', { todo: T, ...mac('t1', 'sa') }), { released: true, todo: T });
    assert.deepEqual(applyOp(db, 'release', { todo: T, ...mac('t1', 'sa') }), { released: false, todo: T });
    assert.equal(applyOp(db, 'claim', { todo: T, ...mac('t2', 'sb') }).ok, true);
  });
});

test('着手の印は、持ち主の行が終われば数えず、ほかの行が付けられる', () => {
  withDb((db) => {
    applyOp(db, 'claim', { todo: T, ...mac('t1', 'sa') });
    applyOp(db, 'exit', { ...mac('t1', 'sa'), summary: '済んだ' });
    assert.deepEqual(applyOp(db, 'claims').claims, []);
    assert.equal(applyOp(db, 'claim', { todo: T, ...mac('t2', 'sb') }).ok, true);
  });
});

test('消えた行の印は数えず、開き直せば戻る。その間にほかの行が付けていれば、そちらのまま', () => {
  withDb((db) => {
    const a = applyOp(db, 'claim', { todo: T, ...mac('t1', 'sa') });
    const other = '202612031552';
    applyOp(db, 'claim', { todo: other, ...mac('t1', 'sa') });
    applyOp(db, 'apply', { vanished: [a.id] });
    assert.deepEqual(applyOp(db, 'claims').claims, []);
    const b = applyOp(db, 'claim', { todo: other, ...mac('t2', 'sb') });
    assert.equal(b.ok, true);
    applyOp(db, 'apply', { reopen: [{ id: a.id, ...mac('t1', 'sa') }] });
    const held = Object.fromEntries(applyOp(db, 'claims').claims.map((claim) => [claim.todo, claim.id]));
    assert.deepEqual(held, { [T]: a.id, [other]: b.id });
  });
});

test('立て直し（move）と /clear の後も、同じ行が印を持つ', () => {
  withDb((db) => {
    const a = applyOp(db, 'claim', { todo: T, ...mac('t1', 'sa') });
    assert.equal(applyOp(db, 'move', { from: mac('t1', 'sa'), to: mac('t9', 'sa2') }).id, a.id);
    const [moved] = applyOp(db, 'claims').claims;
    assert.deepEqual([moved.id, moved.terminal, moved.sid], [a.id, 't9', 'sa2']);
    // /clear: 同じ端末で新しいセッションID。
    const again = applyOp(db, 'claim', { todo: T, ...mac('t9', 'sa3') });
    assert.deepEqual([again.ok, again.id], [true, a.id]);
    assert.equal(applyOp(db, 'claim', { todo: T, ...mac('t1', 'sx') }).ok, false);
  });
});

test('claims は呼び出し元が引ければ mine と self を付け、引けなければ付けない', () => {
  withDb((db) => {
    const a = applyOp(db, 'claim', { todo: T, ...mac('t1', 'sa') });
    applyOp(db, 'claim', { todo: '202612031552', ...mac('t2', 'sb') });
    const mine = applyOp(db, 'claims', mac('t1', 'sa'));
    assert.equal(mine.self, a.id);
    assert.deepEqual(mine.claims.map((claim) => claim.mine), [true, false]);
    const anon = applyOp(db, 'claims', {});
    assert.equal(anon.self, null);
    assert.equal(anon.claims.some((claim) => 'mine' in claim), false);
    assert.equal(applyOp(db, 'claims', mac('t7', 'nobody')).self, null);
  });
});

test('todo は12桁の数字だけ受け、着手の印の操作は溜めない', () => {
  withDb((db) => {
    for (const todo of ['2026', 'abc', 'abcdefghijkl', 202612031551, '2026120315511']) {
      assert.throws(() => applyOp(db, 'claim', { todo, ...mac('t1') }), RefusedError);
      assert.throws(() => applyOp(db, 'release', { todo, ...mac('t1') }), RefusedError);
    }
    assert.throws(() => applyOp(db, 'claim', { todo: T, sid: 'x' }), RefusedError);
    for (const op of ['claim', 'release', 'claims']) assert.equal(SPOOLABLE.has(op), false);
  });
});

test('最終報告・停止の後の行では、印を付けずに断る', () => {
  withDb((db) => {
    applyOp(db, 'register', { ...mac('t1', 'sa'), title: 'x' });
    applyOp(db, 'exit', { ...mac('t1', 'sa'), summary: '済んだ' });
    assert.throws(() => applyOp(db, 'claim', { todo: T, ...mac('t1', 'sa') }), RefusedError);
    assert.deepEqual(applyOp(db, 'claims').claims, []);
    assert.equal(applyOp(db, 'list').rows.length, 1);
  });
});

test('最終報告の --to-user は行に印を付け、印なしの報告は印を外す', () => {
  withDb((db) => {
    const { id, toUser } = applyOp(db, 'exit', { ...mac('t5', 's5'), summary: '親でない依頼の結果', toUser: true });
    assert.equal(toUser, true);
    assert.equal(getRow(db, id).to_user, 1);
    assert.equal(applyOp(db, 'exit', { ...mac('t5', 's5'), summary: '印なし' }).toUser, false);
    assert.equal(getRow(db, id).to_user, 0);
  });
});

test('前の形の一覧のファイルを開くと、to_user の列を足し、行はそのまま残る', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-test-'));
  const file = path.join(dir, 'old.sqlite');
  try {
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE sessions (id INTEGER PRIMARY KEY, sid TEXT NOT NULL DEFAULT '', past_sids TEXT NOT NULL DEFAULT '[]', parent INTEGER, title TEXT NOT NULL DEFAULT '', machine TEXT NOT NULL, terminal TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', cwd TEXT NOT NULL DEFAULT '', started_at TEXT NOT NULL, ended_at TEXT, summary TEXT, close_failed_at TEXT, vanished_at TEXT, stopped_at TEXT, stopped_by INTEGER, seen_at TEXT)`);
    old.prepare("INSERT INTO sessions (sid, machine, terminal, started_at) VALUES ('s1', 'my-mac', 't1', 'x')").run();
    old.close();
    const db = openRegistry(file);
    try {
      const row = getRow(db, 1);
      assert.equal(row.sid, 's1');
      assert.equal(row.to_user, 0);
      db.close();
    } catch (error) {
      db.close();
      throw error;
    }
    // 2度目に開いても（列が既にあっても）通る。
    openRegistry(file).close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
