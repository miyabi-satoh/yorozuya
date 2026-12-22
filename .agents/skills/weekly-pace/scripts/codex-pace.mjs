#!/usr/bin/env node
// codex-usage.mjs の出力(secondary=週次枠)を、pace.mjs と同じ考え方（projection.mjs）で判定する。
//
// usage: node codex-pace.mjs [--json] [--active-hours 12-20]
//   codex-usage.mjs を自分で叩く。出力を渡すときは --stdin を付ける（node codex-usage.mjs | node codex-pace.mjs --stdin）。
//   --json なら {pct, elapsedHours, remainingHours, activeElapsedHours, activeTotalHours, projected, verdict, primaryPct} を出す
//   （判定不可のとき projected と verdict は null。primaryPct は5時間枠の使用率）。

import { activeHoursFrom } from './projection.mjs';
import { readStdinIfAsked } from './stdin.mjs';
import { fail, HOUR_MS, report, runUsage } from './usage.mjs';

const args = process.argv.slice(2);

async function loadUsage() {
  const input = await readStdinIfAsked(args);
  if (input?.trim()) return JSON.parse(input);
  // codex-usage.mjs は自分の8秒で打ち切るが、子が残っても待ち続けないよう、こちらでも上限を付ける。
  // restart-sessions の lib/pace.mjs が外から付ける12秒より短くし、こちらが先に打ち切る。
  return runUsage('codex-usage.mjs', 10000);
}

let activeHours;
try {
  activeHours = activeHoursFrom(args);
} catch (err) {
  fail(err.message);
}

let usage;
try {
  usage = await loadUsage();
} catch (err) {
  fail(`Codexの使用量を取得できなかった: ${err.message}`);
}

const secondary = usage.secondary;
if (!secondary || typeof secondary.usedPercent !== 'number' || !secondary.resetsAt || !secondary.windowDurationMins) {
  fail('secondary(週次枠)の情報が取れなかった。');
}

const resetsAtMs = secondary.resetsAt * 1000;
report({
  label: 'Codex Weekly',
  args,
  pct: secondary.usedPercent,
  remainingHours: (resetsAtMs - Date.now()) / HOUR_MS,
  resetsAtMs,
  windowHours: secondary.windowDurationMins / 60,
  activeHours,
  primaryPct: usage.primary?.usedPercent ?? null,
});
