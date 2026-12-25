// pace.mjs・codex-pace.mjs が共有する、使用量のスクリプトの呼び方と、判定の出し方。

import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { activeHoursFrom, describe, HOUR_MS, project } from './projection.mjs';

export function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

// 同じ場所の使用量のスクリプト（claude-usage.mjs・codex-usage.mjs）を流し、JSON を読む。失敗は投げる。
// 失敗の理由（トークン切れ・429 など）はスクリプトが stderr に出すので、そのまま流す。
export function runUsage(script, timeout) {
  const raw = execFileSync('node', [fileURLToPath(new URL(script, import.meta.url))], {
    encoding: 'utf8',
    timeout,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  return JSON.parse(raw);
}

// 引数から稼働の時間帯を読む。形が違えば止まる。
export function activeHoursOrFail(args) {
  try {
    return activeHoursFrom(args);
  } catch (error) {
    return fail(error.message);
  }
}

// 使用量の JSON から、週次枠（secondary）と5時間枠（primary）の値を取る。週次枠の使用率・リセットの時刻と、required の項目が無ければ止まる。
export function weeklyOf({ primary, secondary }, required = []) {
  if (!secondary || typeof secondary.usedPercent !== 'number' || !secondary.resetsAt || required.some((key) => !secondary[key])) {
    fail('secondary(週次枠)の情報が取れなかった。');
  }
  const resetsAtMs = secondary.resetsAt * 1000;
  return {
    pct: secondary.usedPercent,
    resetsAtMs,
    remainingHours: (resetsAtMs - Date.now()) / HOUR_MS,
    windowDurationMins: secondary.windowDurationMins,
    primaryPct: primary?.usedPercent ?? null,
  };
}

// 着地見込みを出す。args に --json があれば JSON、無ければ人が読む一行。
export function report({ label, args, pct, remainingHours, resetsAtMs, windowHours, activeHours, primaryPct }) {
  const result = project({ pct, resetsAtMs, windowHours, activeHours });
  if (args.includes('--json')) {
    console.log(JSON.stringify({ pct, elapsedHours: windowHours - remainingHours, remainingHours, ...result, primaryPct }));
  } else {
    console.log(describe(label, pct, remainingHours, activeHours, result));
  }
}
