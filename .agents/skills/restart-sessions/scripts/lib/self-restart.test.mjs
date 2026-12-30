// node --test lib/self-restart.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { aloneAfterWork, hasUntold, readTranscript, shouldWatch, trackQuiet, workedSince } from './self-restart.mjs';

const lines = (...records) => records.map((record) => (typeof record === 'string' ? record : JSON.stringify(record))).join('\n');
const boundary = (trigger, extra = {}) => ({ type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger }, timestamp: '2026-01-02T00:00:00.000Z', ...extra });

test('自動の圧縮だけを数え、手での圧縮・サブエージェント・本文に出た語・壊れた行は数えない', () => {
  const text = lines(
    { type: 'mode', mode: 'normal' },
    { type: 'user', timestamp: '2026-01-01T00:00:00.000Z', message: { content: '"subtype":"compact_boundary" "trigger":"auto"' } },
    boundary('auto'),
    boundary('manual'),
    boundary('auto', { isSidechain: true }),
    '{"type":"system","subtype":"compact_boundary","compactMeta',
    boundary('auto'),
  );
  assert.deepEqual(readTranscript(text), { compacts: 2, startedAt: '2026-01-01T00:00:00.000Z' });
  assert.deepEqual(readTranscript(''), { compacts: 0, startedAt: '' });
});

test('会話の始まりの後に、ほかのセッションが起動したか終わったときだけ、作業があったとみなす', () => {
  const start = '2026-01-02T00:00:00.000Z';
  const before = '2026-01-01T00:00:00.000Z';
  const after = '2026-01-03T00:00:00.000Z';
  assert.equal(workedSince([], 1, start), false);
  assert.equal(workedSince([{ id: 1, started_at: after }], 1, start), false);
  assert.equal(workedSince([{ id: 2, started_at: before, ended_at: before }], 1, start), false);
  assert.equal(workedSince([{ id: 2, started_at: after }], 1, start), true);
  for (const column of ['ended_at', 'stopped_at']) assert.equal(workedSince([{ id: 2, started_at: before, [column]: after }], 1, start), true, column);
  assert.equal(workedSince([{ id: 2, started_at: before, vanished_at: after }], 1, start), false);
  assert.equal(workedSince([{ id: 2, started_at: after }], 1, ''), false);
});

test('伝えていない行があるか', () => {
  assert.equal(hasUntold({ vanished: [], closeFailed: [], orphans: [], finished: [] }), false);
  assert.equal(hasUntold({ vanished: [], closeFailed: [], orphans: [], finished: [{}] }), true);
});

test('静かな時間は、作業中・問いの待ち・手番が進んだときに数え直す', () => {
  const idle = (turn) => ({ status: { state: 'done' }, turn });
  let quiet = trackQuiet(null, { status: { state: 'working' }, turn: 3 }, 0);
  assert.equal(quiet.since, null);
  quiet = trackQuiet(quiet, idle(4), 10);
  assert.equal(quiet.since, 10);
  quiet = trackQuiet(quiet, idle(4), 20);
  assert.equal(quiet.since, 10);
  quiet = trackQuiet(quiet, idle(5), 30);
  assert.equal(quiet.since, 30);
  const waiting = trackQuiet(quiet, { status: { state: 'blocked' }, turn: 5 }, 40);
  assert.equal(waiting.since, null);
  assert.equal(trackQuiet(waiting, idle(5), 45).since, 45);
  assert.equal(trackQuiet(quiet, null, 40).since, null);
  // 状態を通知しない claude は、題の印で作業中かを見る。
  assert.equal(trackQuiet(null, { status: null, reported: false, titleMark: '◐', turn: 0 }, 50).since, null);
  assert.equal(trackQuiet(null, { status: null, reported: false, titleMark: '✳', turn: 0 }, 50).since, 50);
});

test('見張りが起こした手番の終わりでだけ、見張りを始めない', () => {
  const sessionId = 'a';
  assert.equal(shouldWatch(null, { sessionId, stopHookActive: false }), true);
  assert.equal(shouldWatch({ token: 't' }, { sessionId, stopHookActive: true }), true);
  assert.equal(shouldWatch({ token: 't', firedFor: 'a' }, { sessionId, stopHookActive: true }), false);
  assert.equal(shouldWatch({ token: 't', firedFor: 'a' }, { sessionId, stopHookActive: false }), true);
  assert.equal(shouldWatch({ token: 't', firedFor: 'b' }, { sessionId, stopHookActive: true }), true);
});

// 相談役（t1）だけが動いていて、起動した子（t2）が終わっている、ふつうの形。over で一部を差し替える。
const START = '2026-01-02T00:00:00.000Z';
const row = (extra) => ({ sid: '', past_sids: [], parent: null, title: '', name: '', cwd: '', machine: 'mac', ended_at: null, vanished_at: null, stopped_at: null, close_failed_at: null, seen_at: null, summary: null, to_user: 0, started_at: '2026-01-01T00:00:00.000Z', ...extra });
const hubRow = row({ id: 1, sid: 's1', terminal: 't1' });
const childRow = row({ id: 2, sid: 's2', terminal: 't2', parent: 1, started_at: '2026-01-02T01:00:00.000Z', ended_at: '2026-01-02T02:00:00.000Z', summary: '完了' });
const hubTerminal = { address: 't1', machine: 'mac', terminal: 't1', sid: 's1', title: 'hub', name: 'hub', status: 'done', cwd: '/hub', task: '' };
function alone({ connected = ['mac', 'linux-box'], ls = [], rows = [hubRow, childRow], snapshot = rows, kinds = {}, infos = {}, unsure = [] } = {}) {
  let kind = '';
  const deps = {
    machineMap: () => ({ local: 'mac', byName: new Map([['linux', 'linux-box']]), byHost: new Map([['linux-box', 'linux']]), connected: new Set(connected) }),
    terminalInfo: (t) => {
      kind = infos[t] ? '' : (kinds[t] ?? 'not_found');
      return infos[t] ?? null;
    },
    hcErrorKind: () => kind,
    hc: () => (ls === null ? null : { terminals: [{ address: 't1', state: 'live', agent: 'claude-code' }, ...ls] }),
    callRegistry: (op) => (op === 'list' ? { result: { rows } } : snapshot ? { result: { rows: snapshot, notices: [] } } : { error: '開けない' }),
    liveClaudeTerminals: () => ({ terminals: [hubTerminal], unsure }),
    describe: (found) => found.map((info) => ({ ...hubTerminal, address: info.address, machine: 'linux-box', terminal: info.address.split('/')[1], sid: '' })),
  };
  return aloneAfterWork({ self: 't1', sessionId: 's1', startedAt: START }, deps);
}

test('ほかのセッションがなくなり、結果も伝えてあれば、相談役だけとみなす', () => {
  assert.equal(alone(), true);
});

test('数えきれないときは、相談役だけとみなさない', () => {
  assert.equal(alone({ connected: ['mac'] }), false, 'つながらないマシンがある');
  assert.equal(alone({ kinds: { 'linux/t0': 'unavailable' } }), false, '答えないマシンがある');
  assert.equal(alone({ ls: null }), false, '端末の一覧を読めない');
  assert.equal(alone({ unsure: [{ address: 't9', machine: 'mac', terminal: 't9', cwd: '', program: '' }] }), false, '動いているか決められない端末がある');
  assert.equal(alone({ snapshot: null }), false, '一覧を読めない');
});

test('ほかのマシンのセッションも、端末の一覧に載らないセッションも数える', () => {
  assert.equal(alone({ ls: [{ address: 'linux/t5', state: 'live', agent: 'claude-code' }] }), false);
  assert.equal(alone({ ls: [{ address: 'linux/t5', state: 'live', agent: 'codex' }] }), true);
  const other = row({ id: 3, sid: 's3', machine: 'linux-box', terminal: 't7' });
  const info = { address: 'linux/t7', state: 'live', cwd: '/repo', argv: ['claude'], pid: 5, foreground: { pid: 5, name: 'claude', cwd: '/repo' } };
  assert.equal(alone({ rows: [hubRow, childRow, other], infos: { 'linux/t7': info } }), false);
});

test('まだ伝えていない結果があるときと、この会話の間に作業がなかったときは、相談役だけとみなさない', () => {
  const direct = row({ ...childRow, id: 3, terminal: 't3', sid: 's3', parent: null });
  assert.equal(alone({ rows: [hubRow, direct] }), false);
  assert.equal(alone({ rows: [hubRow, { ...direct, seen_at: '2026-01-02T03:00:00.000Z' }], snapshot: [hubRow] }), true);
  assert.equal(alone({ rows: [hubRow] }), false);
});
