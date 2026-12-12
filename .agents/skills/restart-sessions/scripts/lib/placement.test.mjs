// node --test lib/placement.test.mjs
// --on auto の、表の読み方・測った値の読み方・混み具合の判定・選び方を、実測した出力の形（2026-12-12 の Aero・Nano・mac）で確かめる。
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { candidatesFor, choose, CPU_BUSY, gitBlocker, judge, loadOf, MEMORY_MIN, parsePlacement, parseProbe } from './placement.mjs';

const GIB = 1024 ** 3;

const MARKDOWN = `# マシン

- リポジトリを置くマシン。

| リポジトリ | 置くマシン | そのマシンで作る成果物 |
|---|---|---|
| \`bp-carnet\` | mac | iPhone アプリ |
| \`weblav\` | mac・Aero・Nano | それぞれの OS で配る版 |
| \`mugenp\` | Aero | Web なので、どこで作ってもよい |
| \`haruka\`（旧名 nomaeni・clipkeep。04-resources の記録は旧名のまま） | mac・Aero・Nano | それぞれの OS で配る版 |

- 既定の順。

| マシン | hostname | この順の理由 |
|---|---|---|
| Aero | \`aero-13be\` | 論理 CPU が最も多い |
| Nano | \`x1-nano-g1\` | 論理 CPU が 8 |
| mac | \`mac-mini-2020.local\` | メモリが 8GB |

| データ | 置き場 |
|---|---|
| 一覧 | \`~/.claude/x.sqlite\` |
`;

test('parsePlacement は2つの表を読み、ほかの表と段落は読まない', () => {
  const placement = parsePlacement(MARKDOWN);
  assert.deepEqual([...placement.repos.keys()], ['bp-carnet', 'weblav', 'mugenp', 'haruka']);
  assert.deepEqual(placement.repos.get('haruka'), ['mac', 'Aero', 'Nano']);
  assert.deepEqual(placement.machines, [
    { label: 'Aero', host: 'aero-13be' },
    { label: 'Nano', host: 'x1-nano-g1' },
    { label: 'mac', host: 'mac-mini-2020' },
  ]);
});

test('candidatesFor はマシンの表の順で返し、無いものは理由を返す', () => {
  const placement = parsePlacement(MARKDOWN);
  assert.deepEqual(candidatesFor(placement, 'Weblav').hosts, ['aero-13be', 'x1-nano-g1', 'mac-mini-2020']);
  assert.deepEqual(candidatesFor(placement, 'bp-carnet').hosts, ['mac-mini-2020']);
  assert.match(candidatesFor(placement, 'unknown').error, /unknown が無い/);
  placement.repos.set('odd', ['Aero', 'Pi']);
  assert.match(candidatesFor(placement, 'odd').error, /Pi が無い/);
});

test('loadOf は 5分の平均を読む', () => {
  assert.equal(loadOf('3.65 2.19 1.13 3/1542 45540'), 2.19);
  assert.equal(loadOf('13:42  up 5 days, 21:52, 1 user, load averages: 3.33 6.88 8.15'), 6.88);
  assert.equal(loadOf(' 13:42:01 up 2:01,  1 user,  load average: 0.70, 0.50, 0.40'), 0.5);
  assert.equal(loadOf(''), null);
});

test('parseProbe: Linux', () => {
  const m = parseProbe(
    'load 3.65 2.19 1.13 3/1542 45540\ncpus 16\nmemtotalkb 15539848\nmemavailkb 6332000\nbranch main\ndefault origin/main\ndirty 0\n',
  );
  assert.equal(m.cpuRatio, 2.19 / 16);
  assert.equal(m.cpus, 16);
  assert.equal(m.memTotal, 15539848 * 1024);
  assert.equal(m.memAvailable, 6332000 * 1024);
  assert.equal(m.branch, 'main');
  assert.equal(m.defaultBranch, 'main');
  assert.equal(m.dirty, 0);
});

test('parseProbe: macOS（memory_pressure の空きの割合）', () => {
  const m = parseProbe(
    'load 13:42  up 5 days, 21:52, 1 user, load averages: 3.33 6.88 8.15\ncpus 8\nmemtotal 8589934592\nmempct 49\nbranch wording\ndefault \ndirty        2\n',
  );
  assert.equal(m.cpuRatio, 6.88 / 8);
  assert.equal(m.memAvailable, 8589934592 * 0.49);
  assert.equal(m.branch, 'wording');
  assert.equal(m.defaultBranch, 'main');
  assert.equal(m.dirty, 2);
});

test('parseProbe: Windows（\\r\\n と LoadPercentage）', () => {
  const m = parseProbe('cpupct 16\r\ncpus 8\r\nmemtotalkb 16493624\r\nmemavailkb 9989388\r\nbranch main\r\ndefault origin/main\r\ndirty 0\r\n');
  assert.equal(m.cpuRatio, 0.16);
  assert.equal(m.cpus, 8);
  assert.equal(m.memAvailable, 9989388 * 1024);
  assert.equal(m.branch, 'main');
});

test('parseProbe: 読めない値は null', () => {
  const m = parseProbe('load \ncpus \nmempct \nbranch \ndirty \n');
  assert.equal(m.cpuRatio, null);
  assert.equal(m.cpus, null);
  assert.equal(m.memAvailable, null);
  assert.equal(m.branch, null);
  assert.equal(m.dirty, null);
});

const measure = (over = {}) => ({ cpuRatio: 0.1, cpus: 16, memAvailable: 8 * GIB, memTotal: 16 * GIB, branch: 'main', defaultBranch: 'main', dirty: 0, ...over });
const kinds = (busy) => busy.map((b) => b.kind);

test('judge の線', () => {
  assert.deepEqual(judge(measure(), 0), []);
  assert.deepEqual(kinds(judge(measure({ cpuRatio: CPU_BUSY }), 0)), ['cpu']);
  assert.deepEqual(kinds(judge(measure({ cpuRatio: CPU_BUSY - 0.01 }), 0)), []);
  assert.deepEqual(kinds(judge(measure({ memAvailable: MEMORY_MIN - 1 }), 0)), ['memory']);
  assert.deepEqual(kinds(judge(measure({ memAvailable: MEMORY_MIN }), 0)), []);
  assert.deepEqual(kinds(judge(measure({ cpus: 8 }), 4)), ['sessions']);
  assert.deepEqual(kinds(judge(measure({ cpus: 8 }), 3)), []);
  assert.deepEqual(judge(measure({ cpuRatio: null, memAvailable: null, cpus: null }), 9), []);
});

test('gitBlocker は既定のブランチ以外とコミットしていない変更を外し、worktree は見ない', () => {
  assert.equal(gitBlocker(measure(), '/home/u/Projects/a'), '');
  assert.match(gitBlocker(measure({ branch: 'wording-familiar-ja' }), '/home/u/Projects/a'), /wording-familiar-ja にいる/);
  assert.match(gitBlocker(measure({ dirty: 3 }), 'C:\\Users\\u\\Projects\\a'), /3 件/);
  assert.equal(gitBlocker(measure({ branch: 'feat', dirty: 1 }), '/home/u/Projects/a/.claude/worktrees/feat'), '');
  assert.equal(gitBlocker(measure({ branch: null, dirty: null }), '/home/u/Projects/a'), '');
});

test('choose: 混んでいない最初のもの。とばしたものも行に残す', () => {
  const { chosen, lines } = choose([
    { host: 'aero-13be', skip: 'つながっていない' },
    { host: 'x1-nano-g1', measure: measure({ cpuRatio: 0.9, cpus: 8 }), sessions: 0 },
    { host: 'mac-mini-2020', measure: measure({ cpus: 8 }), sessions: 1 },
  ]);
  assert.equal(chosen, 'mac-mini-2020');
  assert.match(lines[0], /^aero-13be: とばした（つながっていない）$/);
  assert.match(lines[1], /^x1-nano-g1: CPU 90%（8 論理 CPU）・空きメモリ 8\.0 GiB・セッション 0 → 混んでいる（CPU 90%）$/);
  assert.match(lines[2], /→ 選んだ$/);
});

test('choose: どれも混んでいれば、メモリが足りている最初のもの', () => {
  const { chosen, lines } = choose([
    { host: 'a', measure: measure({ memAvailable: 2 * GIB }), sessions: 0 },
    { host: 'b', measure: measure({ cpuRatio: 0.95 }), sessions: 0 },
    { host: 'c', measure: measure({ cpus: 4 }), sessions: 2 },
  ]);
  assert.equal(chosen, 'b');
  assert.match(lines[1], /メモリが足りているので選んだ/);
  assert.match(lines.at(-1), /どのマシンも混んでいる/);
});

test('choose: どれもメモリが足りないか使えなければ選ばない', () => {
  const { chosen } = choose([
    { host: 'a', measure: measure({ memAvailable: 1 * GIB }), sessions: 0 },
    { host: 'b', skip: '応答がない' },
  ]);
  assert.equal(chosen, null);
  assert.equal(choose([]).chosen, null);
});
