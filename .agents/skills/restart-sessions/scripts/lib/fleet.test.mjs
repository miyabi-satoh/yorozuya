// node --test lib/fleet.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { addUnlisted, claudeVerdict, listedAsClaude, lookUpTerminal, peerName } from './fleet.mjs';

function homeWith(t, files) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, '.claude', 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  for (const [pid, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, `${pid}.json`), typeof body === 'string' ? body : JSON.stringify(body));
  return home;
}

const info = { title: 'repo-08/mac', pid: 10, foreground: { pid: 20 } };

test('同じマシンの宛名は、端末の claude の pid のファイルの name', (t) => {
  const home = homeWith(t, { 20: { pid: 20, name: 'my-mac-local-quiet-comet' }, 30: { pid: 30, name: 'other' } });
  assert.equal(peerName(info, { local: true, home }), 'my-mac-local-quiet-comet');
});

test('前景の pid で引けなければ、端末のプログラムの pid で引く', (t) => {
  const home = homeWith(t, { 10: { pid: 10, name: 'my-mac-local-calm-fern' } });
  assert.equal(peerName(info, { local: true, home }), 'my-mac-local-calm-fern');
});

test('ファイルが無い・壊れている・name が無い・pid が違うときは、title から /<マシン> を外す', (t) => {
  for (const files of [{}, { 20: '{"pid":20,' }, { 20: { pid: 20 } }, { 20: { pid: 99, name: 'stale' } }]) {
    assert.equal(peerName(info, { local: true, home: homeWith(t, files) }), 'repo-08');
  }
  assert.equal(peerName({}, { local: true, home: homeWith(t, {}) }), '');
});

test('ほかのマシンは title のまま。このマシンに同じ pid のファイルがあっても読まない', (t) => {
  const home = homeWith(t, { 20: { pid: 20, name: 'my-mac-local-quiet-comet' } });
  assert.equal(peerName({ ...info, title: 'repo-35/x1' }, { local: false, home }), 'repo-35/x1');
});

const claude = { state: 'live', pid: 5, argv: ['claude', '依頼'], foreground: { pid: 5, name: 'claude' } };
const shell = { state: 'live', pid: 6, argv: ['/bin/zsh'], foreground: { pid: 6, name: 'zsh' } };

test('hc ls の項目: 状態の知らせが届く前の claude（agent が前景の名前）も claude の端末と数える', () => {
  for (const agent of ['claude-code', 'claude', 'claude.exe']) assert.equal(listedAsClaude({ state: 'live', agent }), true, agent);
  for (const agent of ['node', 'codex', null, undefined]) assert.equal(listedAsClaude({ state: 'live', agent }), false, String(agent));
  assert.equal(listedAsClaude({ state: 'finished', agent: 'claude-code' }), false);
});

test('端末の claude の生死: 無い・終わった・シェルに戻ったときだけ gone で、読めないだけなら unsure', () => {
  assert.equal(claudeVerdict(claude), 'live');
  assert.equal(claudeVerdict({ ...claude, foreground: { pid: 9, name: 'vim' } }), 'live');
  assert.equal(claudeVerdict(null, 'not_found'), 'gone');
  assert.equal(claudeVerdict({ ...claude, state: 'finished' }), 'gone');
  assert.equal(claudeVerdict(shell), 'gone');
  assert.equal(claudeVerdict({ ...shell, foreground: { pid: 7, name: 'claude' } }), 'live');
  assert.equal(claudeVerdict({ ...shell, foreground: { pid: 9, name: 'vim' } }), 'unsure');
  assert.equal(claudeVerdict(null, 'unavailable'), 'unsure');
  assert.equal(claudeVerdict(null, ''), 'unsure');
});

test('hc ls に載らない行の端末は1つずつ引き直し、答えないマシンは1回で諦めて unsure にする', () => {
  const map = { local: 'my-mac', byHost: new Map([['my-linux', 'linux']]), connected: new Set(['my-mac', 'my-linux']) };
  const row = (machine, terminal, over = {}) => ({ machine, terminal, cwd: '/w', ended_at: null, vanished_at: null, stopped_at: null, ...over });
  const answers = { t2: { ...claude, address: 't2' }, t3: shell };
  const asked = [];
  let kind = '';
  const get = (address) => {
    asked.push(address);
    kind = address in answers ? '' : address.startsWith('linux/') ? 'unavailable' : 'not_found';
    return answers[address] ?? null;
  };
  const fleet = { terminals: [{ machine: 'my-mac', terminal: 't1' }], unsure: [] };
  const rows = [
    row('my-mac', 't1'),
    row('my-mac', 't2'),
    row('my-mac', 't3'),
    row('my-mac', 't4'),
    row('my-mac', 't5', { ended_at: 'x' }),
    row('my-mac', 't9', { ended_at: 'x', close_failed_at: 'y' }),
    row('my-mac', 't10', { ended_at: 'x', close_failed_at: 'y', stopped_at: 'z' }),
    row('my-linux', 't6'),
    row('my-linux', 't7'),
    row('my-windows', 't8'),
  ];
  const describe = (infos) => infos.map((info) => ({ machine: 'my-mac', terminal: info.address }));
  const found = addUnlisted(fleet, rows, map, { get, errorKind: () => kind, describe });
  assert.deepEqual(asked, ['t2', 't3', 't4', 't9', 'linux/t6']);
  assert.deepEqual(found.terminals.map((t) => t.terminal), ['t1', 't2']);
  assert.deepEqual(found.unsure.map((t) => t.terminal), ['t6', 't7']);
  assert.deepEqual(fleet, { terminals: [{ machine: 'my-mac', terminal: 't1' }], unsure: [] });
});

test('hc ls に載らない端末を1つ引き直す: 前面が別のものなら端末は返すが unsure、答えなければ端末も無し', () => {
  const describe = (infos) => infos.map((info) => ({ address: info.address }));
  const look = (info, kind = '') => lookUpTerminal('t1', {}, { get: () => info, errorKind: () => kind, describe });
  assert.deepEqual(look({ ...claude, address: 't1' }), { verdict: 'live', terminal: { address: 't1' }, program: 'claude' });
  assert.deepEqual(look({ ...shell, address: 't1', foreground: { pid: 9, name: 'vim' } }), { verdict: 'unsure', terminal: { address: 't1' }, program: 'vim' });
  assert.deepEqual(look({ ...shell, address: 't1' }), { verdict: 'gone', terminal: null, program: 'zsh' });
  assert.deepEqual(look(null, 'unavailable'), { verdict: 'unsure', terminal: null, program: '' });
  assert.deepEqual(look(null, 'not_found'), { verdict: 'gone', terminal: null, program: '' });
});
