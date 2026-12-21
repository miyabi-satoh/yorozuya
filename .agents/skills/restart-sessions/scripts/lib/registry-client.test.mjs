// node --test lib/registry-client.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { callRegistry, flushPending, registryConfig, withLock } from './registry-client.mjs';
import { openRegistry } from './registry.mjs';

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'registry-client-test-'));
}

test('config に registry が無ければ使わない。host が空なら設定の誤り', () => {
  assert.equal(registryConfig({ config: { config: {}, error: '' } }), null);
  assert.match(registryConfig({ config: { config: { registry: { host: '' } }, error: '' } }).error, /registry.host/);
  assert.deepEqual(registryConfig({ config: { config: { registry: { host: 'My-Mac.local' } }, error: '' }, home: '/h' }), {
    host: 'my-mac',
    db: path.join('/h', '.claude', 'session-registry.sqlite'),
    cli: '.claude/skills/restart-sessions/scripts/sessions.mjs',
  });
  assert.deepEqual(callRegistry('list', {}, { config: null }), { disabled: true });
});

test('一覧のマシンでは、その場で DB を開いて操作する', () => {
  const dir = tmp();
  try {
    const config = { host: 'my-mac', db: path.join(dir, 'r.sqlite') };
    const deps = { config, localHost: 'my-mac', transport: () => assert.fail('ほかのマシンを呼ばない') };
    const { result } = callRegistry('register', { machine: 'my-mac', terminal: 't1', sid: 'a', title: 'x' }, deps);
    assert.equal(typeof result.id, 'number');
    assert.equal(callRegistry('list', {}, deps).result.rows.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('届かないとき、書く操作は溜め、読む操作は失敗にする。次に呼んだときに溜めた順に送る', () => {
  const dir = tmp();
  try {
    const spool = path.join(dir, 'spool.jsonl');
    const config = { host: 'my-mac', db: path.join(dir, 'unused.sqlite') };
    let up = false;
    const sent = [];
    const transport = (op, args) => {
      if (!up) return { unreachable: 'mac は止まっている' };
      sent.push([op, args.terminal ?? null]);
      return { result: { ok: op } };
    };
    const deps = { config, localHost: 'my-linux', transport, spool };
    assert.equal(callRegistry('exit', { terminal: 't1', summary: 'a' }, deps).queued, true);
    assert.equal(callRegistry('close-failed', { terminal: 't1' }, deps).queued, true);
    assert.match(callRegistry('children', { terminal: 't1' }, deps).error, /届かない/);
    assert.equal(fs.readFileSync(spool, 'utf8').trim().split('\n').length, 2);
    up = true;
    const outcome = callRegistry('whoami', { terminal: 't2' }, deps);
    assert.deepEqual(outcome.result, { ok: 'whoami' });
    assert.deepEqual(sent, [
      ['exit', 't1'],
      ['close-failed', 't1'],
      ['whoami', 't2'],
    ]);
    assert.equal(fs.readFileSync(spool, 'utf8'), '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('溜めたものが途中で届かなくなったら、残りを残し、新しい書き込みもその後ろに積む', () => {
  const dir = tmp();
  try {
    const spool = path.join(dir, 'spool.jsonl');
    fs.writeFileSync(spool, `${JSON.stringify({ op: 'exit', args: { n: 1 } })}\n${JSON.stringify({ op: 'exit', args: { n: 2 } })}\n`);
    let calls = 0;
    const transport = () => (++calls === 1 ? { result: {} } : { unreachable: '切れた' });
    const deps = { config: { host: 'my-mac', db: '' }, localHost: 'my-linux', transport, spool };
    assert.equal(callRegistry('stop', { n: 3 }, deps).queued, true);
    const left = fs.readFileSync(spool, 'utf8').trim().split('\n').map((line) => JSON.parse(line).args.n);
    assert.deepEqual(left, [2, 3]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('向こうが断った溜めた操作は捨てて先へ進み、捨てたことを知らせる', () => {
  const dir = tmp();
  try {
    const spool = path.join(dir, 'spool.jsonl');
    fs.writeFileSync(spool, `${JSON.stringify({ op: 'exit', args: {} })}\n`);
    const deps = { config: { host: 'my-mac', db: '' }, localHost: 'my-linux', transport: (op) => (op === 'exit' ? { error: 'だめ' } : { result: {} }), spool };
    const outcome = callRegistry('list', {}, deps);
    assert.deepEqual(outcome.result, {});
    assert.match(outcome.notes[0], /捨てた/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('一覧のマシンで DB を開けなければ失敗を返す', () => {
  const deps = {
    config: { host: 'my-mac', db: '/x' },
    localHost: 'my-mac',
    openDb: () => {
      throw new Error('開けない');
    },
  };
  assert.match(callRegistry('list', {}, deps).error, /開けない/);
});

test('openRegistry はフォルダーを作る', () => {
  const dir = tmp();
  try {
    const db = openRegistry(path.join(dir, 'a', 'b', 'r.sqlite'));
    db.close();
    assert.ok(fs.existsSync(path.join(dir, 'a', 'b', 'r.sqlite')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('鍵は1つだけ取れ、外せば次が取れる。古い鍵は外して取る', () => {
  const dir = tmp();
  try {
    const file = path.join(dir, 'spool.jsonl');
    withLock(file, (held) => {
      assert.equal(held, true);
      assert.equal(withLock(file, (inner) => inner, { waitMs: 300 }), false);
    });
    assert.equal(withLock(file, (held) => held), true);
    fs.writeFileSync(`${file}.lock`, '');
    const old = new Date(Date.now() - 10 * 60_000);
    fs.utimesSync(`${file}.lock`, old, old);
    assert.equal(withLock(file, (held) => held, { waitMs: 1000 }), true);
    // 持ち主の pid が生きていても、長く新しくならない鍵は外す（pid の使い回し）。
    fs.writeFileSync(`${file}.lock`, String(process.pid));
    fs.utimesSync(`${file}.lock`, old, old);
    assert.equal(withLock(file, (held) => held, { waitMs: 1000 }), true);
    // 持ち主が送るごとに新しくしていれば、古くはならない。
    withLock(file, (held, touch) => {
      fs.utimesSync(`${file}.lock`, old, old);
      touch();
      assert.ok(Date.now() - fs.statSync(`${file}.lock`).mtimeMs < 60_000);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('送っている間に足された行は、書き直しで落とさない', () => {
  const dir = tmp();
  try {
    const spool = path.join(dir, 'spool.jsonl');
    fs.writeFileSync(spool, `${JSON.stringify({ op: 'exit', args: { n: 1 } })}\n`);
    const transport = (op, args) => {
      if (args.n === 1) fs.appendFileSync(spool, `${JSON.stringify({ op: 'exit', args: { n: 2 } })}\n`);
      return args.n === 1 ? { result: {} } : { unreachable: '切れた' };
    };
    const deps = { config: { host: 'my-mac', db: '' }, localHost: 'my-linux', transport, spool };
    assert.equal(callRegistry('stop', { n: 3 }, deps).queued, true);
    const left = fs.readFileSync(spool, 'utf8').trim().split('\n').map((line) => JSON.parse(line).args.n);
    assert.deepEqual(left, [2, 3]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('持ち主の pid が生きていない鍵は、すぐ外して取る', () => {
  const dir = tmp();
  try {
    const file = path.join(dir, 'spool.jsonl');
    fs.writeFileSync(`${file}.lock`, '999999999');
    assert.equal(withLock(file, (held) => held, { waitMs: 500 }), true);
    fs.writeFileSync(`${file}.lock`, String(process.pid));
    assert.equal(withLock(file, (held) => held, { waitMs: 300 }), false);
    fs.rmSync(`${file}.lock`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('flushPending: 一覧のマシンと溜めたものが無いときは何もせず、溜めたものは送って空にする', () => {
  const dir = tmp();
  try {
    const spool = path.join(dir, 'spool.jsonl');
    const config = { host: 'my-mac', db: path.join(dir, 'r.sqlite') };
    const never = () => assert.fail('送らない');
    assert.deepEqual(flushPending({ config: null }), { disabled: true });
    assert.deepEqual(flushPending({ config, localHost: 'my-mac', spool, transport: never }), { sent: 0, dropped: [], left: 0 });
    assert.deepEqual(flushPending({ config, localHost: 'my-linux', spool, transport: never }), { sent: 0, dropped: [], left: 0 });
    fs.writeFileSync(spool, '');
    assert.deepEqual(flushPending({ config, localHost: 'my-linux', spool, transport: never }), { sent: 0, dropped: [], left: 0 });

    fs.writeFileSync(spool, `${JSON.stringify({ op: 'notice', args: { machine: 'my-linux', kind: 'disk-low', text: 'x' } })}\n`);
    const sent = [];
    const outcome = flushPending({ config, localHost: 'my-linux', spool, transport: (op, args) => (sent.push([op, args.kind]), { result: { id: 1 } }) });
    assert.deepEqual(outcome, { sent: 1, dropped: [], left: 0 });
    assert.deepEqual(sent, [['notice', 'disk-low']]);
    assert.equal(fs.readFileSync(spool, 'utf8'), '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('着手の印は溜めない。届かなければ失敗にし、claims は溜めたものを送らずに呼ぶ', () => {
  const dir = tmp();
  try {
    const spool = path.join(dir, 'spool.jsonl');
    const config = { host: 'my-mac', db: path.join(dir, 'unused.sqlite') };
    const down = () => ({ unreachable: 'mac は止まっている' });
    const deps = { config, localHost: 'my-linux', transport: down, spool };
    assert.match(callRegistry('claim', { todo: '202612031551', terminal: 't1', machine: 'my-linux' }, deps).error, /届かない/);
    assert.match(callRegistry('release', { todo: '202612031551', terminal: 't1', machine: 'my-linux' }, deps).error, /届かない/);
    assert.match(callRegistry('claims', {}, deps).error, /届かない/);
    assert.equal(fs.existsSync(spool), false);

    // 溜めたものが残っていても、claims は先に送らずにすぐ呼ぶ。
    assert.equal(callRegistry('exit', { terminal: 't1', summary: 'a' }, deps).queued, true);
    const sent = [];
    const up = (op) => (sent.push(op), { result: { claims: [], self: null } });
    assert.deepEqual(callRegistry('claims', {}, { ...deps, transport: up }).result, { claims: [], self: null });
    assert.deepEqual(sent, ['claims']);
    assert.equal(fs.readFileSync(spool, 'utf8').trim().split('\n').length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Windows で鍵を作るときに EPERM が返っても、鍵なしで進まずに待ち直す', (t) => {
  const dir = tmp();
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  const real = fs.openSync;
  let failed = 0;
  const mocked = t.mock.method(fs, 'openSync', function (file, flags, ...rest) {
    if (flags === 'wx' && failed < 2) {
      failed++;
      throw Object.assign(new Error('EPERM: operation not permitted, open'), { code: 'EPERM' });
    }
    return real.call(this, file, flags, ...rest);
  });
  // registry-client.mjs は node:fs から名前で import しているので、差し替えを ESM の側にも写す。
  syncBuiltinESMExports();
  try {
    assert.equal(withLock(path.join(dir, 'spool.jsonl'), (held) => held, { waitMs: 2000 }), true);
    assert.equal(failed, 2);
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
    Object.defineProperty(process, 'platform', platform);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
