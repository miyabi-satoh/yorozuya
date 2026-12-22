// pace.mjs・codex-pace.mjs が共有する、使用量のスクリプトの呼び方と、判定の出し方。

import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, project } from './projection.mjs';

export const HOUR_MS = 3_600_000;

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

// 着地見込みを出す。args に --json があれば JSON、無ければ人が読む一行。
export function report({ label, args, pct, remainingHours, resetsAtMs, windowHours, activeHours, primaryPct }) {
  const result = project({ pct, resetsAtMs, windowHours, activeHours });
  if (args.includes('--json')) {
    console.log(JSON.stringify({ pct, elapsedHours: windowHours - remainingHours, remainingHours, ...result, primaryPct }));
  } else {
    console.log(describe(label, pct, remainingHours, activeHours, result));
  }
}
