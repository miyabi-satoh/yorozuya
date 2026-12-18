import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { readStdinIfAsked } from './stdin.mjs';

const PACE = fileURLToPath(new URL('./pace.mjs', import.meta.url));
const CODEX_PACE = fileURLToPath(new URL('./codex-pace.mjs', import.meta.url));
const SCREEN = 'Weekly: 20% | Weekly Reset: 3d 4hr 5m';

test('--stdin が無ければ、閉じない stdin を読まずに null を返す', async () => {
  const stdin = new PassThrough();
  assert.equal(await readStdinIfAsked(['--json'], stdin), null);
  assert.equal(stdin.listenerCount('data') + stdin.listenerCount('readable'), 0);
});

test('--stdin があれば、終わりまで読んで返す', async () => {
  const stdin = new PassThrough();
  const reading = readStdinIfAsked(['--stdin'], stdin);
  stdin.end('abc');
  assert.equal(await reading, 'abc');
});

// input が undefined なら stdin を閉じずに置く（Claude Code の Bash ツールがヒアドキュメントのあるコマンドに渡す stdin と同じ）。
function run(script, args, { input, env } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [script, ...args], { stdio: ['pipe', 'pipe', 'pipe'], env: env ?? process.env });
    let stdout = '';
    proc.stdout.on('data', (d) => { stdout += d; });
    const timer = setTimeout(() => {
      proc.kill();
      reject(new Error('5秒で終わらなかった'));
    }, 5000);
    proc.on('exit', (code) => {
      clearTimeout(timer);
      proc.stdin.destroy();
      resolve({ code, stdout });
    });
    if (input !== undefined) proc.stdin.end(input);
  });
}

test('pace.mjs --stdin は、パイプで渡した画面のテキストを読む', async () => {
  const { code, stdout } = await run(PACE, ['--stdin', '--json', '--active-hours', '0-24'], { input: SCREEN });
  assert.equal(code, 0);
  assert.equal(JSON.parse(stdout).pct, 20);
});

// 偽の codex を PATH に置く。Windows はシェル経由で codex.cmd を探すので、この偽物では当たらない。
test('codex-pace.mjs は、閉じない stdin があっても --stdin が無ければ待たずに codex から取る', { skip: process.platform === 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'weekly-pace-test-'));
  try {
    const resetsAt = Math.floor(Date.now() / 1000) + 3 * 86400;
    const result = { rateLimits: { primary: { usedPercent: 5 }, secondary: { usedPercent: 30, resetsAt, windowDurationMins: 10080 } } };
    writeFileSync(join(dir, 'fake-codex.cjs'), `require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
  if (JSON.parse(line).id === 2) console.log(JSON.stringify({ id: 2, result: ${JSON.stringify(result)} }));
});
`);
    writeFileSync(join(dir, 'codex'), `#!/bin/sh\nexec "${process.execPath}" "${join(dir, 'fake-codex.cjs')}"\n`);
    chmodSync(join(dir, 'codex'), 0o755);
    const env = { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}` };
    const { code, stdout } = await run(CODEX_PACE, ['--json', '--active-hours', '0-24'], { env });
    assert.equal(code, 0);
    assert.equal(JSON.parse(stdout).pct, 30);
    assert.equal(JSON.parse(stdout).primaryPct, 5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
