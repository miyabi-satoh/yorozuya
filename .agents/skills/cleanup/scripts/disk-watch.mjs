#!/usr/bin/env node
// ホームのあるボリュームと、config.local.json の diskWatch.paths に書いた場所の空きを1回ずつ測り、ラインを切った・戻ったら、
// セッションの一覧（restart-sessions skill）に知らせを残す。知らせの文は場所の名前（ホームは ~）で始まる。
// usage: disk-watch.mjs   （OS の定期の仕組み（launchd・systemd の timer・タスク スケジューラ）から10分ごとに流す）
//
// 知らせは相談役（hub）が突き合わせ（reconcile.mjs）で一度だけ伝え、片付けるかは hub が決める。このスクリプトは何も消さない。
// 前に知らせた状態は、場所ごとに ~/.claude/disk-watch-state.json に持つ。知らせを残せた（一覧のマシンに届かず溜めたものを含む）場所だけ書き換え、
// 残せなければ次の回で知らせ直す。
// 終了コード: 0 は全部の場所を測り終えた。1 は測れない場所がある・知らせを残せない。

import { mkdirSync, readFileSync, renameSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { callRegistry, flushPending, localHost } from '../../restart-sessions/scripts/lib/registry-client.mjs';
import { configOf, decide, GB, HOME_LABEL, locationState, stateOf } from './lib/disk-watch.mjs';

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
} catch (error) {
  configText = undefined;
  if (error.code !== 'ENOENT') say(`config.local.json を読めないので、既定値で測る（${error.message}）`);
}
const config = configOf(configText);
if (config.unreadable) say(`config.local.json の diskWatch の設定を使えないので、既定値で測る（${config.unreadable}）`);
for (const p of config.ignored) say(`diskWatch.paths の ${p} は絶対パスでないので測らない`);

// 前の回までに溜めた知らせを先に送る（溜めたまま次の知らせを待つと、hub に届くのが遅れる）。失敗しても測るのは続ける。
const flushed = flushPending();
if (flushed.error) say(`溜めた書き込みを送れない（${flushed.error}）`);
for (const reason of flushed.dropped ?? []) say(`溜めていた操作を向こうが断ったので捨てた（${reason}）`);

const home = os.homedir();
const stateFile = path.join(home, '.claude', 'disk-watch-state.json');
let stateText;
try {
  stateText = readFileSync(stateFile, 'utf8');
} catch {
  stateText = '';
}
const states = stateOf(stateText);
const now = Date.now();
const locations = [{ label: HOME_LABEL, path: home }, ...config.paths.map((p) => ({ label: p, path: p }))];

let failed = false;
let changed = false;
const nextStates = {};
const seenDevices = new Map();
for (const { label, path: where } of locations) {
  const previous = locationState(states, label);
  // 測れなかった・知らせを残せなかった場所は、前の状態のまま残す（次の回で知らせ直すため）。
  if (Object.hasOwn(states, label)) nextStates[label] = states[label];
  let free;
  try {
    // 同じボリュームの場所を2回測ると、同じ空きで知らせが2つ出る。前の場所と同じボリュームなら測らない。
    const device = statSync(where).dev;
    if (seenDevices.has(device)) {
      say(`${label} は ${seenDevices.get(device)} と同じボリュームなので測らない`);
      delete nextStates[label];
      continue;
    }
    const stats = statfsSync(where);
    free = Number(stats.bavail) * Number(stats.bsize);
    if (!Number.isFinite(free)) throw new Error('空きが数でない');
    // 測れた場所だけをそのボリュームの代表にする。測れなかった場所で塞ぐと、同じボリュームの後の場所も測られないため。
    seenDevices.set(device, label);
  } catch (error) {
    say(`${label} の空きを測れない: ${error.message}`);
    failed = true;
    continue;
  }

  const { notice, next } = decide(previous, free, now, config, label);
  let line = `${label}: free ${(free / GB).toFixed(1)}GB（line ${config.minFreeGB}GB / recover ${config.recoverGB}GB）low=${next.low}`;
  if (notice) {
    const outcome = callRegistry('notice', { machine: localHost(), kind: notice.kind, text: notice.text, at: new Date(now).toISOString() });
    for (const note of outcome.notes ?? []) say(note);
    if (outcome.disabled) die('config.local.json（restart-sessions）に registry が無いので、知らせを残せない');
    if (outcome.error) {
      say(`${label} の ${notice.kind} を残せない（${outcome.error}）。次の回で知らせ直す`);
      failed = true;
      line += ` → ${notice.kind} を残せない`;
    } else {
      nextStates[label] = next;
      changed = true;
      line += outcome.queued ? ` → ${notice.kind} を溜めた（${outcome.reason}）` : ` → ${notice.kind} を記録した`;
    }
  }
  process.stdout.write(`${line}\n`);
}

// 設定から外した場所の状態は捨てる。前の版の形（ホームだけ）から読んだときも、今の形で書き直す。
const dropped = Object.keys(states).some((label) => !(label in nextStates));
if (changed || dropped || (stateText && !stateText.includes('"volumes"'))) {
  // 途中で落ちても半端なファイルが残らないよう、別のファイルに書いてから置き換える。
  mkdirSync(path.dirname(stateFile), { recursive: true });
  const tmp = `${stateFile}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ volumes: nextStates })}\n`);
  renameSync(tmp, stateFile);
}
if (failed) process.exit(1);
