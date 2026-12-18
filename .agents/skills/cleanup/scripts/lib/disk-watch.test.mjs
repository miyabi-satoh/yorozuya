// node --test lib/disk-watch.test.mjs
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';

import { configOf, decide, GB, locationState, RENOTIFY_AFTER_MS, stateOf } from './disk-watch.mjs';

const config = { minFreeGB: 20, recoverGB: 30, paths: [], ignored: [] };
const T = 1_000_000_000;

test('設定: 無い・読めない値は既定、戻りのラインは切るラインより下げない', () => {
  assert.deepEqual(configOf(undefined), { minFreeGB: 20, recoverGB: 30, paths: [], ignored: [], unreadable: '' });
  const broken = configOf('not json');
  assert.deepEqual({ ...broken, unreadable: '' }, { minFreeGB: 20, recoverGB: 30, paths: [], ignored: [], unreadable: '' });
  assert.notEqual(broken.unreadable, '');
  assert.equal(configOf('{"diskWatch":[1]}').unreadable, 'diskWatch がオブジェクトでない');
  assert.equal(configOf('{"diskWatch":"x"}').minFreeGB, 20);
  assert.equal(configOf('[]').unreadable, '中身がオブジェクトでない');
  assert.equal(configOf('{"diskWatch":null}').unreadable, '');
  assert.deepEqual(configOf('{"diskWatch":{"minFreeGB":-1,"recoverGB":"x","sharedCachesRepo":"knowledge"}}'), { minFreeGB: 20, recoverGB: 30, paths: [], ignored: [], unreadable: '' });
  assert.deepEqual(configOf('{"diskWatch":{"minFreeGB":50,"recoverGB":40}}'), { minFreeGB: 50, recoverGB: 50, paths: [], ignored: [], unreadable: '' });
  assert.deepEqual(configOf('{"diskWatch":{"minFreeGB":10,"recoverGB":15}}'), { minFreeGB: 10, recoverGB: 15, paths: [], ignored: [], unreadable: '' });
});

test('設定: paths は文字列の配列だけを読み、空と重なりを落とす', () => {
  assert.deepEqual(configOf('{"diskWatch":{"paths":"D:\\\\"}}').paths, []);
  const win = configOf('{"diskWatch":{"paths":["D:\\\\", "", "  ", 3, null, "D:\\\\", "E:\\\\"]}}', path.win32.isAbsolute);
  assert.deepEqual(win.paths, ['D:\\', 'E:\\']);
});

test('設定: 絶対パスでないもの（~ を含む）は測らずに ignored に回す', () => {
  const posix = configOf('{"diskWatch":{"paths":["~", "~/repos", "repos", "/mnt/data", "D:\\\\"]}}', path.posix.isAbsolute);
  assert.deepEqual(posix.paths, ['/mnt/data']);
  assert.deepEqual(posix.ignored, ['~', '~/repos', 'repos', 'D:\\']);
});

test('状態: 場所ごとに読み、読めない場所は、ラインを切っていないもの', () => {
  assert.deepEqual(stateOf(''), {});
  assert.deepEqual(stateOf('{"low":"yes"}'), {});
  assert.deepEqual(stateOf('{"volumes":{"~":{"low":true,"at":5,"free":7},"D:\\\\":{"low":"x"}}}'), { '~': { low: true, at: 5, free: 7 } });
  assert.deepEqual(locationState({}, 'D:\\'), { low: false, at: 0, free: null });
  assert.deepEqual(locationState({}, 'constructor'), { low: false, at: 0, free: null });
  assert.deepEqual(stateOf('{"volumes":{"__proto__":{"low":true,"at":5,"free":7}}}'), {});
  assert.deepEqual(locationState({ '~': { low: true, at: 5, free: 7 } }, '~'), { low: true, at: 5, free: 7 });
});

test('状態: 前の版の形（ホームだけ）は、ホームの状態として読む', () => {
  assert.deepEqual(stateOf('{"low":true,"at":5,"free":7}'), { '~': { low: true, at: 5, free: 7 } });
});

test('初めてラインを切ったら知らせる', () => {
  const { notice, next } = decide({ low: false, at: 0 }, 18 * GB, T, config, '~');
  assert.deepEqual(notice, { kind: 'disk-low', text: '~ の空きが 18.0GB で、20GB を切った' });
  assert.deepEqual(next, { low: true, at: T, free: 18 * GB });
});

test('切ったままなら1日は黙り、1日たったら知らせ直す', () => {
  const state = { low: true, at: T, free: 18 * GB };
  assert.deepEqual(decide(state, 15 * GB, T + RENOTIFY_AFTER_MS - 1, config, '~'), { notice: null, next: state });
  const again = decide(state, 15 * GB, T + RENOTIFY_AFTER_MS, config, '~');
  assert.equal(again.notice.kind, 'disk-low');
  assert.equal(again.next.at, T + RENOTIFY_AFTER_MS);
});

test('切った後、戻ったとみるラインに届いたら知らせる。間の値では何もしない', () => {
  const state = { low: true, at: T, free: 18 * GB };
  assert.deepEqual(decide(state, 25 * GB, T + 1, config, '~'), { notice: null, next: state });
  const { notice, next } = decide(state, 30 * GB, T + 2, config, '~');
  assert.deepEqual(notice, { kind: 'disk-recovered', text: '~ の空きが 30.0GB に戻った（30GB 以上）' });
  assert.deepEqual(next, { low: false, at: T + 2, free: 30 * GB });
});

test('切っていないなら、空きがどれだけでも知らせない', () => {
  const state = { low: false, at: 0, free: null };
  assert.deepEqual(decide(state, 25 * GB, T, config, '~'), { notice: null, next: state });
  assert.deepEqual(decide(state, 100 * GB, T, config, '~'), { notice: null, next: state });
});

test('知らせの文は、場所の名前で始まる', () => {
  const low = decide({ low: false, at: 0, free: null }, 1.8 * GB, T, config, 'D:\\');
  assert.equal(low.notice.text, 'D:\\ の空きが 1.8GB で、20GB を切った');
  const back = decide(low.next, 40 * GB, T + 1, config, 'D:\\');
  assert.equal(back.notice.text, 'D:\\ の空きが 40.0GB に戻った（30GB 以上）');
});
