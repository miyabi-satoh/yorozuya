#!/usr/bin/env node
// codex-usage.mjs の出力(secondary=週次枠)を、pace.mjs と同じ考え方（projection.mjs）で判定する。
//
// usage: node codex-pace.mjs [--json] [--active-hours 12-20]
//   codex-usage.mjs を自分で叩く。出力を渡すときは --stdin を付ける（node codex-usage.mjs | node codex-pace.mjs --stdin）。
//   --json なら {pct, elapsedHours, remainingHours, activeElapsedHours, activeTotalHours, projected, verdict, primaryPct} を出す
//   （判定不可のとき projected と verdict は null。primaryPct は5時間枠の使用率）。

import { readStdinIfAsked } from './stdin.mjs';
import { activeHoursOrFail, fail, report, runUsage, weeklyOf } from './usage.mjs';

const args = process.argv.slice(2);

async function loadUsage() {
  const input = await readStdinIfAsked(args);
  if (input?.trim()) return JSON.parse(input);
  // codex-usage.mjs は自分の8秒で打ち切るが、子が残っても待ち続けないよう、こちらでも上限を付ける。
  // restart-sessions の lib/pace.mjs が外から付ける12秒より短くし、こちらが先に打ち切る。
  return runUsage('codex-usage.mjs', 10000);
}

const activeHours = activeHoursOrFail(args);

let usage;
try {
  usage = await loadUsage();
} catch (err) {
  fail(`Codexの使用量を取得できなかった: ${err.message}`);
}

const { pct, resetsAtMs, remainingHours, windowDurationMins, primaryPct } = weeklyOf(usage, ['windowDurationMins']);
report({
  label: 'Codex Weekly',
  args,
  pct,
  remainingHours,
  resetsAtMs,
  windowHours: windowDurationMins / 60,
  activeHours,
  primaryPct,
});
