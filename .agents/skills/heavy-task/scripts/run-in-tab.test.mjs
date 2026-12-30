// node --test scripts/run-in-tab.test.mjs
// hc・herdr は、タブの動きだけを真似た偽物を PATH の先頭に置いて試す。
// どの偽物でも HC_TERMINAL_ID を外す（hc の端末の中で試しても、hc を一番先に見る判定に入らないため）。
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { shellFor } from './shell-choice.mjs';

// 資源は測らずに固定し、並んだ処理の中で試しても、外の枠を引き継がない。
process.env.HEAVY_QUEUE_DISK_GB = '100';
delete process.env.HEAVY_QUEUE_ID;
// 見に行く間隔と打ち切りまでの長さを縮める（読み込む前に決める。子にも渡る）。
process.env.HEAVY_QUEUE_POLL_MS = '20';
process.env.HEAVY_QUEUE_GRACE_MS = '500';
process.env.RUN_IN_TAB_POLL_MS = '50';
process.env.RUN_IN_TAB_CLOSED_GRACE_MS = '300';
const queue = createRequire(import.meta.url)('./heavy-queue.cjs');

const script = fileURLToPath(new URL('./run-in-tab.mjs', import.meta.url));
const fakeTools = fileURLToPath(new URL('./run-in-tab.fake-tools.cjs', import.meta.url));
// 偽物の bin には node を写すこともあり（hard link を張れないとき）、残すと /tmp が埋まるので、終わりに消す。
const tmpDirs = [];
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-in-tab-test-'));
  tmpDirs.push(dir);
  return dir;
};
after(() => {
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows で、まだ動いている偽物の exe は消せない。テストの結果は変えない。
    }
  }
});
const windows = process.platform === 'win32';
// POSIX のシグナルを送る・受けるテスト。Windows の Node は SIGHUP などを送ると相手をすぐ終わらせ、受けた側のハンドラーは動かない
// （Windows でタブが閉じたときの扱いは heavy-queue.cjs の STATUS_CONTROL_C_EXIT で、ここでは試せない）。
const posixSignals = { skip: windows && 'Windows には POSIX のシグナルが無い' };
// Windows でも Git Bash があれば Bash の構文で試す。
const usesPowerShell = windows && shellFor('', process.platform, process.env, fs.existsSync)[0] === 'pwsh';
const shellCommand = (posix, pwsh) => (usesPowerShell ? pwsh : posix);
// 「started」を出し、cwd に go が置かれるまで続くコマンド。待つのをやめる動きが壊れたときに止まり続けず失敗するよう、20秒ほどで終わる。
const untilGo = shellCommand(
  'echo started; i=0; while [ ! -e go ] && [ $i -lt 400 ]; do sleep 0.05; i=$((i+1)); done',
  'echo started; for ($i = 0; $i -lt 400 -and -not (Test-Path go); $i++) { Start-Sleep -Milliseconds 50 }',
);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(what, done) {
  const end = Date.now() + 30_000;
  while (!done()) {
    assert.ok(Date.now() < end, `30秒待っても、${what}`);
    await sleep(50);
  }
}
const textOf = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
const writeJob = (dir, job) => fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify(job));
const readJson = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
// 大きい処理を1つずつにする設定を、列のホームに置く。
function oneBigAtATime(home) {
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'heavy-queue.json'), JSON.stringify({ big: 1 }));
}
// 名前 name のセッション（pid 999）の記録を置いたホームと、そのセッションから呼ぶ環境。
function homeWithSession(name) {
  const home = tmp();
  fs.mkdirSync(path.join(home, '.claude', 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'sessions', '999.json'), JSON.stringify({ name }));
  return home;
}
const asSession = (env, home) => ({ ...env, HOME: home, USERPROFILE: home, CLAUDE_PID: '999' });

// 偽物の hc・herdr を置いた bin と、偽物が書き残す state。中身は run-in-tab.fake-tools.cjs。
// bin は道具ごとに1つを使い回す（node を写すと1つ 100MB を超え、テストごとに作ると /tmp の割り当てを使い切る）。
const bins = new Map();
function binOf(tool) {
  if (bins.has(tool)) return bins.get(tool);
  const bin = tmp();
  const link = path.join(bin, windows ? `${tool}.exe` : tool);
  try {
    fs.linkSync(process.execPath, link);
  } catch {
    // 別のドライブなどで張れなければ写す。
    fs.copyFileSync(process.execPath, link);
    fs.chmodSync(link, 0o755);
  }
  bins.set(tool, bin);
  return bin;
}

function fakeBin(tool) {
  const bin = binOf(tool);
  const state = tmp();
  const preload = `--require ${JSON.stringify(fakeTools)}`;
  const env = {
    ...process.env,
    FAKE_TOOLS_STATE: state,
    FAKE_TOOLS_NODE: process.execPath,
    NODE_OPTIONS: [process.env.NODE_OPTIONS, preload].filter(Boolean).join(' '),
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    SHELL: '/bin/sh',
    // 重い処理の列（heavy-queue.cjs）は、試しのホームに置き、ほんとうの列に触れない。
    HOME: state,
    USERPROFILE: state,
    CLAUDE_CODE_SESSION_ID: '',
    CLAUDE_PID: '',
  };
  return { env, state };
}

function fakeHerdr() {
  const { env, state } = fakeBin('herdr');
  return { env: { ...env, HC_TERMINAL_ID: '', HERDR_ENV: '1' }, state };
}

// 名前の taken-<名前> を state に置くと、その名前を name_taken で断る。
function fakeHc() {
  const { env, state } = fakeBin('hc');
  // HERDR_ENV=1 も入れておく。hc の端末は core を起動した環境の HERDR_ENV を引き継ぐことがあり、それでも hc を先にする。
  const calls = () => fs.readFileSync(path.join(state, 'calls'), 'utf8').trim().split('\n');
  return { env: { ...env, HC_TERMINAL_ID: 't3', HERDR_ENV: '1' }, state, calls };
}

function run(env, ...args) {
  return spawnSync('node', [script, ...args], { encoding: 'utf8', env });
}

test('出力と終了コードを残し、終わったらタブを閉じる', () => {
  const { env, state } = fakeHerdr();
  const dir = tmp();
  const result = run(env, '--dir', dir, '--', shellCommand('echo out; echo err >&2; exit 3', "echo out; [Console]::Error.WriteLine('err'); exit 3"));
  assert.equal(result.status, 3);
  assert.match(result.stdout, /exit=3/);
  const log = fs.readFileSync(path.join(dir, 'output.log'), 'utf8');
  assert.match(log, /\$ echo out/);
  assert.match(log, /^out$/m);
  assert.match(log, /^err$/m);
  assert.equal(readJson(dir, 'exit.json').code, 3);
  assert.equal(fs.existsSync(path.join(state, 'closed')), true);
});

test('シグナルで落ちた処理は、シグナルの名前を残す', posixSignals, () => {
  const { env } = fakeHerdr();
  const dir = tmp();
  const result = run(env, '--dir', dir, '--', 'kill -KILL $$');
  assert.equal(result.status, 137);
  assert.match(result.stdout, /signal=SIGKILL/);
});

test('タブの側が止められたら、受けたシグナルを残す', posixSignals, async () => {
  const dir = tmp();
  writeJob(dir, { command: 'sleep 30', cwd: dir });
  const child = spawn('node', [script, '--runner', dir], { stdio: 'ignore', env: { ...process.env, SHELL: '/bin/sh' } });
  // runner は、コマンドをログに書いてすぐ起動する。
  await until('コマンドが始まらない', () => textOf(path.join(dir, 'output.log')).includes('$ sleep 30'));
  child.kill('SIGHUP');
  await new Promise((resolve) => child.on('exit', resolve));
  const result = readJson(dir, 'exit.json');
  assert.equal(result.interruptedBy, 'SIGHUP');
  assert.equal(result.signal, 'SIGHUP');
});

test('止める知らせを無視する処理でも、理由を残して終わる', posixSignals, async () => {
  const dir = tmp();
  writeJob(dir, { command: "trap '' HUP; sleep 30 & echo $! > pid; wait", cwd: dir });
  const child = spawn('node', [script, '--runner', dir], { stdio: 'ignore', env: { ...process.env, SHELL: '/bin/sh' } });
  await until('コマンドが始まらない', () => textOf(path.join(dir, 'pid')).trim());
  child.kill('SIGHUP');
  await new Promise((resolve) => child.on('exit', resolve));
  const result = readJson(dir, 'exit.json');
  assert.equal(result.interruptedBy, 'SIGHUP');
  assert.equal(result.signal, 'SIGKILL');
  const grandchild = Number(fs.readFileSync(path.join(dir, 'pid'), 'utf8'));
  // 親を失った孫は、OS が引き取って片付けるまでの間、pid が残る。
  const gone = () => {
    try {
      process.kill(grandchild, 0);
      return false;
    } catch (error) {
      return error.code === 'ESRCH';
    }
  };
  for (let i = 0; i < 100 && !gone(); i += 1) await sleep(50);
  assert.ok(gone());
});

test('後片付けの前に受けた側が強制終了されても、理由が残り、処理の子孫は止まる', posixSignals, async () => {
  const { env, state } = fakeHerdr();
  const dir = tmp();
  writeJob(dir, { command: "trap '' HUP; sleep 120 & echo $! > pid; wait", cwd: dir, pane: 'w1:p1', tab: 'w1:t1' });
  // 受けた側が自分で後片付けを終える前に、強制終了を届かせる。
  const child = spawn('node', [script, '--runner', dir], { stdio: 'ignore', env: { ...process.env, SHELL: '/bin/sh', HEAVY_QUEUE_GRACE_MS: '3000' } });
  await until('コマンドが始まらない', () => textOf(path.join(dir, 'pid')).trim());
  child.kill('SIGHUP');
  await until('理由が残らない', () => fs.existsSync(path.join(dir, 'interrupted.json')));
  child.kill('SIGKILL');
  await new Promise((resolve) => child.on('exit', resolve));
  assert.equal(fs.existsSync(path.join(dir, 'exit.json')), false);
  const grandchild = Number(textOf(path.join(dir, 'pid')));
  try {
    await until('処理の子孫が残っている', () => {
      try {
        process.kill(grandchild, 0);
        return false;
      } catch (error) {
        return error.code === 'ESRCH';
      }
    });
  } finally {
    try {
      process.kill(grandchild, 'SIGKILL');
    } catch {
      // もういない。
    }
  }
  fs.writeFileSync(path.join(state, 'gone'), '');
  const result = run(env, '--attach', dir);
  assert.equal(result.status, 129);
  assert.match(result.stdout, /強制終了/);
});

test('待ち直すと、終わった処理の結果を読める', () => {
  const { env } = fakeHerdr();
  const dir = tmp();
  writeJob(dir, { pane: 'w1:p1', tab: 'w1:t1' });
  fs.writeFileSync(path.join(dir, 'output.log'), 'done\n');
  fs.writeFileSync(path.join(dir, 'exit.json'), JSON.stringify({ code: 0, signal: null, seconds: 1 }));
  const result = run(env, '--attach', dir);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /done/);
});

test('見込みを過ぎたら、タブを閉じずに待つのをやめる', () => {
  const { env, state } = fakeHerdr();
  const dir = tmp();
  const result = run(env, '--dir', dir, '--cwd', dir, '--expect', '0.03', '--', untilGo);
  assert.equal(result.status, 124);
  assert.match(result.stdout, /見込みの 0.03 分を過ぎても終わっていません/);
  assert.match(result.stdout, /started/);
  assert.match(result.stdout, /ログが最後に増えたのは \d+ 秒前/);
  assert.equal(fs.existsSync(path.join(state, 'closed')), false);
  assert.equal(fs.existsSync(path.join(dir, 'exit.json')), false);
  // 待ち直すと、終わった処理の結果を読める。
  fs.writeFileSync(path.join(dir, 'go'), '');
  const again = run(env, '--attach', dir, '--expect', '1');
  assert.equal(again.status, 0);
  assert.equal(fs.existsSync(path.join(state, 'closed')), true);
});

test('見込みの分は0より大きい数で書く', () => {
  const { env } = fakeHerdr();
  const result = run(env, '--expect', '0', '--', 'true');
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--expect/);
});

test('終わりを記録しないままタブが閉じられたら、そう報告する', () => {
  const { env, state } = fakeHerdr();
  fs.writeFileSync(path.join(state, 'gone'), '');
  const dir = tmp();
  writeJob(dir, { pane: 'w1:p1', tab: 'w1:t1' });
  const result = run(env, '--attach', dir);
  assert.equal(result.status, 125);
  assert.match(result.stdout, /タブが閉じられました/);
});

test('タブ名の頭に、作ったセッションの名前を付ける', () => {
  const { env, state } = fakeHerdr();
  const home = homeWithSession('repo-ab');
  assert.equal(run(asSession(env, home), '--label', '検査', '--', 'exit 0').status, 0);
  assert.match(fs.readFileSync(path.join(state, 'create-args'), 'utf8'), /^repo-ab: 検査$/m);
});

test('セッションの名前が無ければ、リポジトリの名前を付ける', () => {
  const { env, state } = fakeHerdr();
  const repo = path.join(tmp(), 'my-repo');
  fs.mkdirSync(repo);
  spawnSync('git', ['init', '-q'], { cwd: repo });
  assert.equal(run({ ...env, CLAUDE_PID: '' }, '--cwd', repo, '--label', '検査', '--', 'exit 0').status, 0);
  assert.match(fs.readFileSync(path.join(state, 'create-args'), 'utf8'), /^my-repo: 検査$/m);
});

// self は呼び出し元の端末（hc get の結果）、name は ~/.claude/sessions/<pid>.json の名前。
function hcTabLabel({ self, name }) {
  const { env, state, calls } = fakeHc();
  const home = homeWithSession(name);
  const repo = path.join(tmp(), 'my-repo');
  fs.mkdirSync(repo);
  spawnSync('git', ['init', '-q'], { cwd: repo });
  if (self) fs.writeFileSync(path.join(state, 'self'), JSON.stringify(self));
  const result = run(asSession(env, home), '--cwd', repo, '--label', 'build', '--', 'exit 0');
  assert.equal(result.status, 0, result.stderr);
  return / --label run_in_tab=(.*?) -- /.exec(calls().find((line) => line.startsWith('run ')))[1];
}

test('hc では、呼び出し元の端末の title の名前をタブ名の頭に付ける', () => {
  const claude = { state: 'live', status: { app: 'claude-code', state: 'working' }, title: 'repo-ab/mac' };
  assert.equal(hcTabLabel({ self: claude, name: 'my-mac-local-quiet-comet' }), 'repo-ab: build');
  const silent = { state: 'live', status: null, reported: false, title: '✳ repo-ab/mac' };
  assert.equal(hcTabLabel({ self: silent, name: 'my-mac-local-quiet-comet' }), 'repo-ab: build');
});

test('title を読めなければ、`<リポジトリ>-XX` の形の名前か、リポジトリの名前を付ける', () => {
  assert.equal(hcTabLabel({ name: 'repo-ab' }), 'repo-ab: build');
  assert.equal(hcTabLabel({ name: 'my-mac-local-quiet-comet' }), 'my-repo: build');
  const shell = { state: 'live', status: null, title: 'user@host: ~/work' };
  assert.equal(hcTabLabel({ self: shell, name: 'my-mac-local-quiet-comet' }), 'my-repo: build');
});

test('前の回の結果がある置き場には流さない', () => {
  const { env } = fakeHerdr();
  const dir = tmp();
  assert.equal(run(env, '--dir', dir, '--', 'exit 0').status, 0);
  const again = run(env, '--dir', dir, '--', 'exit 5');
  assert.equal(again.status, 1);
  assert.match(again.stderr, /前の回の結果/);
});

test('引用でまとめないコマンドは断る', () => {
  const { env } = fakeHerdr();
  const result = run(env, '--', 'npm', 'test');
  assert.equal(result.status, 2);
  assert.match(result.stderr, /引用で1つ/);
});

test('hc の端末でも Herdr の中でもなければ流さない', () => {
  const { env } = fakeHerdr();
  const result = run({ ...env, HC_TERMINAL_ID: '', HERDR_ENV: '' }, '--', 'echo x');
  assert.equal(result.status, 2);
  assert.match(result.stderr, /hc の端末でも Herdr の中でもない/);
});

test('Herdr のタブでは、置き場にログがあっても続けて流す', () => {
  const dir = tmp();
  writeJob(dir, { command: 'echo again', cwd: dir, pane: 'w1:p1', tab: 'w1:t1' });
  fs.writeFileSync(path.join(dir, 'output.log'), 'first\n');
  const result = spawnSync('node', [script, '--runner', dir], { encoding: 'utf8', env: { ...process.env, SHELL: '/bin/sh' } });
  assert.equal(result.status, 0);
  assert.match(fs.readFileSync(path.join(dir, 'output.log'), 'utf8'), /^again$/m);
});

test('hc の端末では、HERDR_ENV=1 があっても hc の新しい端末で runner を流し、出力と終了コードを残して閉じる', () => {
  const { env, state, calls } = fakeHc();
  const dir = tmp();
  const result = run({ ...env, CLAUDE_PID: '' }, '--dir', dir, '--label', 'dev-server', '--cwd', dir, '--', 'echo out; exit 4');
  assert.equal(result.status, 4);
  assert.match(fs.readFileSync(path.join(dir, 'output.log'), 'utf8'), /^out$/m);
  const job = readJson(dir, 'job.json');
  assert.equal(job.hc, 't9');
  const started = calls().find((line) => line.startsWith('run '));
  // runner はシェルを挟まず端末のプログラムにする。呼び出し元が終わっても止めず、終わりの知らせは打ち込ませない。
  assert.match(started, /^run --json --bg --outlive-parent --no-notify --cwd \S+ --name [a-z0-9_-]{1,32} --label run_in_tab=.*: dev-server -- \S+node\S* \S+run-in-tab\.mjs --runner /);
  assert.equal(fs.existsSync(path.join(state, 'closed')), true);
});

test('Windows では、呼び出し元の環境で見つけた Git Bash を job.json に残す（タブの runner は呼び出し元の環境を継がない）', () => {
  const { env } = fakeHc();
  const dir = tmp();
  const [found] = shellFor('', process.platform, process.env, fs.existsSync);
  const result = run({ ...env, CLAUDE_PID: '' }, '--dir', dir, '--cwd', dir, '--', 'exit 0');
  assert.equal(result.status, 0);
  assert.equal(readJson(dir, 'job.json').bash, windows && found !== 'pwsh' ? found : undefined);
});

test('hc の端末を作れなければ、job.json を残さない（同じ置き場で流し直せる）', () => {
  const { env, state } = fakeHc();
  const dir = tmp();
  const home = homeWithSession('repo-ab');
  // 試す名前（repo-ab, repo-ab-2 … repo-ab-20）を全部使用中にする。
  for (let n = 1; n <= 20; n += 1) fs.writeFileSync(path.join(state, `taken-repo-ab${n === 1 ? '' : `-${n}`}`), '');
  const result = run(asSession(env, home), '--dir', dir, '--label', '検査', '--', 'exit 0');
  assert.notEqual(result.status, 0);
  assert.equal(fs.existsSync(path.join(dir, 'job.json')), false);
});

test('runner は job.json の bash で流し、使ったシェルをログに残す', { skip: !windows && 'Git Bash を選ぶのは Windows だけ' }, (t) => {
  const [bash] = shellFor('', process.platform, process.env, fs.existsSync);
  if (bash === 'pwsh') return t.skip('Git Bash が無い');
  const dir = tmp();
  writeJob(dir, { command: 'echo $((1+2))', cwd: dir, bash });
  // タブの側では PATH と ProgramFiles から Git Bash を見つけられない環境にする（Windows の環境変数は大文字小文字を区別しないので、PATH の綴りを1つにする）。
  const tabEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(path|programfiles|claude_code_git_bash_path)$/i.test(key)));
  const result = spawnSync(process.execPath, [script, '--runner', dir], { encoding: 'utf8', env: { ...tabEnv, PATH: path.dirname(process.execPath), ProgramFiles: path.join(dir, 'none') } });
  assert.equal(result.status, 0);
  const log = fs.readFileSync(path.join(dir, 'output.log'), 'utf8');
  assert.match(log, /^3$/m);
  assert.ok(log.includes(`[run-in-tab] shell: ${bash}`));
});

test('hc の名前が使われていれば、-2 を付けて作り直す', () => {
  const { env, state, calls } = fakeHc();
  const home = homeWithSession('repo-ab');
  // タブ名「repo-ab: 検査」は、日本語が落ちて repo-ab になる。
  fs.writeFileSync(path.join(state, 'taken-repo-ab'), '');
  const result = run(asSession(env, home), '--label', '検査', '--', 'exit 0');
  assert.equal(result.status, 0);
  const names = calls()
    .filter((line) => line.startsWith('run '))
    .map((line) => line.match(/--name (\S+)/)[1]);
  assert.deepEqual(names, ['repo-ab', 'repo-ab-2']);
});

test('見込みを過ぎたら、hc の端末を閉じずに待つのをやめ、hc read を案内する', () => {
  const { env, state } = fakeHc();
  const dir = tmp();
  const result = run(env, '--dir', dir, '--cwd', dir, '--expect', '0.03', '--', untilGo);
  assert.equal(result.status, 124);
  assert.match(result.stdout, /hc read t9/);
  assert.equal(fs.existsSync(path.join(state, 'closed')), false);
  // 待ち直して処理の終わりまで見届ける（後ろの処理が、一時フォルダを消した後に書かないため）。
  fs.writeFileSync(path.join(dir, 'go'), '');
  const again = run(env, '--attach', dir, '--expect', '1');
  assert.equal(again.status, 0);
});

test('hc の端末が終わりを記録しないまま終わった・消えたら、そう報告する', () => {
  for (const mark of ['finished', 'gone']) {
    const { env, state } = fakeHc();
    fs.writeFileSync(path.join(state, mark), '');
    const dir = tmp();
    writeJob(dir, { hc: 't9' });
    const result = run(env, '--attach', dir);
    assert.equal(result.status, 125);
    assert.match(result.stdout, /タブが閉じられました/);
  }
});

test('hc に端末の状態を聞いている間に処理が終わり、答えが遅れても、終わりの記録を読む', () => {
  const { env, state } = fakeHc();
  const dir = tmp();
  writeJob(dir, { hc: 't9' });
  fs.writeFileSync(path.join(state, 'finish-during-get'), path.join(dir, 'exit.json'));
  const result = run(env, '--attach', dir);
  assert.equal(result.status, 0, result.stdout);
});

test('列に並び、番が来たら始める。--expect は始まってから数え、終われば列から外れる', async () => {
  const { env, state } = fakeHc();
  const options = { home: state };
  oneBigAtATime(state);
  const ahead = queue.join({ process: process.pid, size: 'big', what: '先の処理' }, options);
  queue.start(ahead.id, options);
  const dir = tmp();
  const file = path.join(state, '.claude', 'locks', 'heavy-queue.json');
  const waiter = spawn('node', [script, '--dir', dir, '--label', 'CI', '--expect', '0.05', '--', shellCommand(`cat '${file}'; echo; node -e 0; echo "id=$HEAVY_QUEUE_ID"`, `Get-Content '${file}'; node -e 0; echo "id=$env:HEAVY_QUEUE_ID"`)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let said = '';
  for (const stream of [waiter.stdout, waiter.stderr]) stream.setEncoding('utf8').on('data', (text) => (said += text));
  // 失敗したときに原因を見分けられるよう、待つ側の出力と、始まり・終わりの時刻を失敗の文に載せる。
  const record = () => [said, ...['started.json', 'exit.json', 'output.log'].map((name) => `${name}: ${textOf(path.join(dir, name))}`)].join('\n');
  const done = new Promise((resolve) => waiter.on('close', resolve));
  try {
    // 並んでから、見込み（3秒）より長く待たせても、待つ側は返らない。
    await until('列に並ばない', () => textOf(path.join(dir, 'output.log')).includes('大きい処理の枠が空くのを待っている'));
    await sleep(3500);
    assert.equal(waiter.exitCode, null);
    assert.equal(fs.existsSync(path.join(dir, 'started.json')), false);
    queue.leave(ahead.id, { options });
    let code = await done;
    // 始まってからの長さはマシンの混み具合で変わり、見込みを過ぎることがある。過ぎたら、始まってから数えたことを見て、待ち直す。
    if (code === 124) {
      assert.ok(Date.now() - Date.parse(JSON.parse(textOf(path.join(dir, 'started.json'))).startedAt) >= 3000);
      code = run(env, '--attach', dir).status;
    }
    assert.equal(code, 0);
    const log = fs.readFileSync(path.join(dir, 'output.log'), 'utf8');
    const [job] = JSON.parse(/^\{"jobs".*\}$/m.exec(log)?.[0] ?? assert.fail(log)).jobs;
    assert.equal(job.label, 'CI');
    assert.equal(job.state, 'running');
    assert.match(log, new RegExp(`^id=${job.id}$`, 'm'));
    assert.ok(readJson(dir, 'exit.json').waitedSeconds >= 3);
    assert.deepEqual(queue.read(options), []);
  } catch (error) {
    const failed = new Error(`${error.message}\n${record()}`, { cause: error });
    // 先の処理を外し、待つ側とタブの処理が残らないようにする。
    waiter.kill();
    try {
      queue.leave(ahead.id, { options });
    } catch {
      // 後片付けの失敗で、元の失敗の記録を隠さない。
    }
    throw failed;
  }
});

test('VM の実行中に始めた短い処理は、抑えた優先度で流す', { skip: process.platform !== 'darwin' && 'taskpolicy は macOS にしか無い' }, () => {
  const { env, state } = fakeHc();
  const options = { home: state };
  const dir = tmp();
  const cwd = tmp();
  const command = 'node -e 0 && ps -o pri= -p $$';
  // 前にすぐ終わった回を覚えさせて、短い処理にする。
  const fields = queue.describe({ command, root: cwd }, options);
  assert.ok(fields, '列に並ぶ処理でない');
  const before = queue.join({ ...fields, process: process.pid }, options);
  queue.start(before.id, options);
  queue.leave(before.id, { code: 0, options });
  queue.start(queue.join({ process: process.pid, size: 'big', what: 'vm', vm: true }, options).id, options);
  assert.equal(run(env, '--dir', dir, '--cwd', cwd, '--', command).status, 0);
  const log = fs.readFileSync(path.join(dir, 'output.log'), 'utf8');
  assert.match(log, /優先度をさらに下げて流す/);
  // 抑えなければ 31。
  assert.ok(Number(/^\s*(\d+)\s*$/m.exec(log)?.[1]) <= 20, log);
});

test('並んだ処理の中から作ったタブは、その枠で流す', () => {
  const { env, state } = fakeHc();
  const options = { home: state };
  const outer = queue.join({ process: process.pid, size: 'big', what: '外の処理' }, options);
  queue.start(outer.id, options);
  const dir = tmp();
  const result = run({ ...env, HEAVY_QUEUE_ID: outer.id }, '--dir', dir, '--', 'node -e 0');
  assert.equal(result.status, 0, result.stdout);
  assert.equal(readJson(dir, 'job.json').ticket, outer.id);
  assert.deepEqual(queue.read(options).map((job) => job.id), [outer.id]);
});

test('順番を待っている間に止められたら、流さずに理由を残す', posixSignals, async () => {
  const home = tmp();
  const options = { home };
  oneBigAtATime(home);
  queue.start(queue.join({ process: process.pid, size: 'big' }, options).id, options);
  const dir = tmp();
  writeJob(dir, { command: 'node -e 0', cwd: dir });
  const child = spawn('node', [script, '--runner', dir], { stdio: 'ignore', env: { ...process.env, HOME: home, SHELL: '/bin/sh' } });
  await until('列に並ばない', () => queue.read(options).length === 2);
  child.kill('SIGHUP');
  await new Promise((resolve) => child.on('exit', resolve));
  const result = readJson(dir, 'exit.json');
  assert.equal(result.interruptedBy, 'SIGHUP');
  assert.match(result.error, /順番を待っている間/);
  assert.equal(queue.read(options).length, 1);
});

test('作業フォルダーが無ければ、流さずに、そう分かる理由を残す', () => {
  const home = tmp();
  const dir = tmp();
  const cwd = path.join(home, 'removed');
  writeJob(dir, { command: 'cargo test', cwd });
  spawnSync('node', [script, '--runner', dir], { stdio: 'ignore', env: { ...process.env, HOME: home, USERPROFILE: home, SHELL: '/bin/sh' } });
  const result = readJson(dir, 'exit.json');
  assert.equal(result.code, 127);
  assert.equal(result.interruptedBy, null);
  assert.ok(result.error.includes(`作業フォルダーが無い（並ばせた後に消えた）: ${cwd}`), result.error);
  assert.equal(fs.existsSync(path.join(dir, 'started.json')), false);
});

test('動き続けるものは、大きい処理が動いていても始まり、タブを残して返る', async () => {
  const { env, state } = fakeHc();
  const cwd = tmp();
  fs.mkdirSync(path.join(cwd, '.claude'));
  fs.writeFileSync(path.join(cwd, '.claude', 'heavy-commands.json'), JSON.stringify({ resident: ['node serve.cjs'] }));
  fs.writeFileSync(path.join(cwd, 'serve.cjs'), "setInterval(() => require('node:fs').existsSync('go') && process.exit(), 50); setTimeout(() => process.exit(), 20000);");
  spawnSync('git', ['init', '-q'], { cwd });
  const dir = tmp();
  oneBigAtATime(state);
  const busy = queue.join({ process: process.pid, size: 'big', what: 'build' }, { home: state });
  queue.start(busy.id, { home: state });
  // 並んでしまったら終わらないので、時間を切る。
  const result = spawnSync('node', [script, '--dir', dir, '--cwd', cwd, '--', 'node serve.cjs'], { encoding: 'utf8', env: { ...env, RUN_IN_TAB_SETTLE_MS: '500' }, timeout: 60_000 });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /動き続けています/);
  assert.deepEqual(queue.read({ home: state }).map(({ id }) => id), [busy.id]);
  assert.equal(fs.existsSync(path.join(state, 'closed')), false);
  assert.equal(fs.existsSync(path.join(dir, 'exit.json')), false);
  fs.writeFileSync(path.join(cwd, 'go'), '');
  await until('処理が終わらない', () => fs.existsSync(path.join(dir, 'exit.json')));
});
