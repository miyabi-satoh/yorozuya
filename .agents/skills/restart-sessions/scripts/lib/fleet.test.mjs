// node --test lib/fleet.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { peerName } from './fleet.mjs';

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
