// node --test lib/disk-watch.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { configOf, decide, GB, RENOTIFY_AFTER_MS, stateOf } from './disk-watch.mjs';

const config = { minFreeGB: 20, recoverGB: 30 };
const T = 1_000_000_000;

test('設定: 無い・読めない値は既定、戻りのラインは切るラインより下げない', () => {
  assert.deepEqual(configOf(undefined), { minFreeGB: 20, recoverGB: 30 });
  assert.deepEqual(configOf('not json'), { minFreeGB: 20, recoverGB: 30 });
  assert.deepEqual(configOf('{"diskWatch":{"minFreeGB":-1,"recoverGB":"x","sharedCachesRepo":"knowledge"}}'), { minFreeGB: 20, recoverGB: 30 });
  assert.deepEqual(configOf('{"diskWatch":{"minFreeGB":50,"recoverGB":40}}'), { minFreeGB: 50, recoverGB: 50 });
  assert.deepEqual(configOf('{"diskWatch":{"minFreeGB":10,"recoverGB":15}}'), { minFreeGB: 10, recoverGB: 15 });
});

test('状態: 読めない形は、ラインを切っていないもの', () => {
  assert.deepEqual(stateOf(''), { low: false, at: 0, free: null });
  assert.deepEqual(stateOf('{"low":"yes"}'), { low: false, at: 0, free: null });
  assert.deepEqual(stateOf('{"low":true,"at":5,"free":7}'), { low: true, at: 5, free: 7 });
});

test('初めてラインを切ったら知らせる', () => {
  const { notice, next } = decide({ low: false, at: 0 }, 18 * GB, T, config);
  assert.deepEqual(notice, { kind: 'disk-low', text: '空きが 18.0GB で、20GB を切った' });
  assert.deepEqual(next, { low: true, at: T, free: 18 * GB });
});

test('切ったままなら1日は黙り、1日たったら知らせ直す', () => {
  const state = { low: true, at: T, free: 18 * GB };
  assert.deepEqual(decide(state, 15 * GB, T + RENOTIFY_AFTER_MS - 1, config), { notice: null, next: state });
  const again = decide(state, 15 * GB, T + RENOTIFY_AFTER_MS, config);
  assert.equal(again.notice.kind, 'disk-low');
  assert.equal(again.next.at, T + RENOTIFY_AFTER_MS);
});

test('切った後、戻ったとみるラインに届いたら知らせる。間の値では何もしない', () => {
  const state = { low: true, at: T, free: 18 * GB };
  assert.deepEqual(decide(state, 25 * GB, T + 1, config), { notice: null, next: state });
  const { notice, next } = decide(state, 30 * GB, T + 2, config);
  assert.deepEqual(notice, { kind: 'disk-recovered', text: '空きが 30.0GB に戻った（30GB 以上）' });
  assert.deepEqual(next, { low: false, at: T + 2, free: 30 * GB });
});

test('切っていないなら、空きがどれだけでも知らせない', () => {
  const state = { low: false, at: 0, free: null };
  assert.deepEqual(decide(state, 25 * GB, T, config), { notice: null, next: state });
  assert.deepEqual(decide(state, 100 * GB, T, config), { notice: null, next: state });
});
