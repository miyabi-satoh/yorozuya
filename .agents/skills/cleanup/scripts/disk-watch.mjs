#!/usr/bin/env node
// ホームのあるボリュームの空きを1回測り、ラインを切った・戻ったら、セッションの一覧（restart-sessions skill）に知らせを残す。
// usage: disk-watch.mjs   （OS の定期の仕組み（launchd・systemd の timer・タスク スケジューラ）から10分ごとに流す）
//
// 知らせは相談役（hub）が突き合わせ（reconcile.mjs）で一度だけ伝え、片付けるかは hub が決める。このスクリプトは何も消さない。
// 前に知らせた状態は ~/.claude/disk-watch-state.json に持つ。知らせを残せた（一覧のマシンに届かず溜めたものを含む）ときだけ書き換え、
// 残せなければ次の回で知らせ直す。
// 終了コード: 0 は測り終えた。1 は測れない・知らせを残せない。

import { mkdirSync, readFileSync, renameSync, statfsSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { callRegistry, flushPending, localHost } from '../../restart-sessions/scripts/lib/registry-client.mjs';
import { configOf, decide, GB, stateOf } from './lib/disk-watch.mjs';

const say = (message) => process.stderr.write(`[disk-watch] ${message}\n`);
const die = (message) => {
  say(message);
  process.exit(1);
};

if (process.argv.length > 2) die('usage: disk-watch.mjs（引数は取らない）');

const configFile = fileURLToPath(new URL('../config.local.json', import.meta.url));
let configText;
try {
  configText = readFileSync(configFile, 'utf8');
} catch {
  configText = undefined;
}
const config = configOf(configText);

// 前の回までに溜めた知らせを先に送る（溜めたまま次の知らせを待つと、hub に届くのが遅れる）。失敗しても測るのは続ける。
const flushed = flushPending();
if (flushed.error) say(`溜めた書き込みを送れない（${flushed.error}）`);
for (const reason of flushed.dropped ?? []) say(`溜めていた操作を向こうが断ったので捨てた（${reason}）`);

const home = os.homedir();
let free;
try {
  const stats = statfsSync(home);
  free = Number(stats.bavail) * Number(stats.bsize);
} catch (error) {
  die(`${home} の空きを測れない: ${error.message}`);
}
if (!Number.isFinite(free)) die(`${home} の空きを測れない`);

const stateFile = path.join(home, '.claude', 'disk-watch-state.json');
let stateText;
try {
  stateText = readFileSync(stateFile, 'utf8');
} catch {
  stateText = '';
}
const state = stateOf(stateText);
const now = Date.now();
const { notice, next } = decide(state, free, now, config);

let line = `free ${(free / GB).toFixed(1)}GB（line ${config.minFreeGB}GB / recover ${config.recoverGB}GB）low=${next.low}`;
if (notice) {
  const outcome = callRegistry('notice', { machine: localHost(), kind: notice.kind, text: notice.text, at: new Date(now).toISOString() });
  for (const note of outcome.notes ?? []) say(note);
  if (outcome.disabled) die('config.local.json（restart-sessions）に registry が無いので、知らせを残せない');
  if (outcome.error) die(`${notice.kind} を残せない（${outcome.error}）。次の回で知らせ直す`);
  // 状態は、知らせを残せたときだけ書く。途中で落ちても半端なファイルが残らないよう、別のファイルに書いてから置き換える。
  mkdirSync(path.dirname(stateFile), { recursive: true });
  const tmp = `${stateFile}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(next)}\n`);
  renameSync(tmp, stateFile);
  line += outcome.queued ? ` → ${notice.kind} を溜めた（${outcome.reason}）` : ` → ${notice.kind} を記録した`;
}
process.stdout.write(`${line}\n`);
