// node --test scripts/guard-heavy-commands.test.cjs
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { commandSegments, hasPrePushHookAt, isHeavy, loadConfig, runsOutsideTab, outsideTabReason, segmentContext, seenOf } = require('./guard-heavy-commands.cjs');

// 資源は測らずに固定する（マシンの忙しさで結果が変わらないように）。8 GiB のうち 4 GiB が空いている。
const ROOMY = { GUARD_HEAVY_CPU_IDLE: '100', GUARD_HEAVY_MEMORY: JSON.stringify({ total: 8 * 1024 ** 3, available: 4 * 1024 ** 3, level: null }) };

test('Git Bash の /c/... の先でも pre-push を見つける', { skip: process.platform !== 'win32' }, () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-heavy-repo-'));
  assert.equal(spawnSync('git', ['init', '-q', repo]).status, 0);
  fs.writeFileSync(path.join(repo, '.git', 'hooks', 'pre-push'), '#!/bin/sh\n');
  const msys = repo.replace(/^([a-zA-Z]):/, (_, drive) => `/${drive.toLowerCase()}`).replaceAll('\\', '/');
  assert.equal(hasPrePushHookAt(os.tmpdir(), msys), true);
});

function projectWith(config) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-heavy-'));
  if (config !== undefined) {
    fs.mkdirSync(path.join(dir, '.claude'));
    fs.writeFileSync(path.join(dir, '.claude', 'heavy-commands.json'), config);
  }
  return dir;
}

const config = loadConfig(
  projectWith(
    JSON.stringify({
      defaults: true,
      heavy: ['just ci', 'just test', 'node e2e/run.mjs', { regex: '^node( -\\S+)* --test\\b' }],
      light: ['cargo check'],
    }),
  ),
);
const bash = (command) => ({ tool_name: 'Bash', tool_input: { command } });
const heavy = (input, prePush = true) => isHeavy(input, config, () => prePush);

test('設定に書いたものと既定を重いとみなす', () => {
  for (const command of [
    'just ci',
    'cd /x && just test',
    'FOO="x y" just ci',
    'echo a | (cargo build)',
    'cargo t',
    'pnpm install',
    'pnpm run build',
    'node e2e/run.mjs',
    'node --test-concurrency=1 --test tests/a.mjs',
    'git push',
    'git -C /x/repo push -u origin HEAD',
    'echo "don\'t" && just ci && echo \'x\'',
    'cat <<EOF > f && just ci\nbody\nEOF',
    'time just ci',
    'timeout -s KILL 600 cargo test',
    'env X=1 just ci',
    'nice -n 10 just test',
    'if true; then just ci; fi',
    'pnpm --filter web add zod',
    'pnpm -C web install',
    'pnpm -r install',
    'npm --prefix web ci',
    'yarn workspace web add zod',
    'docker compose build',
    'docker buildx build .',
    'docker compose -f x.yml build',
    'docker-compose --profile p up',
    'docker --context c build .',
    'docker image build .',
    'docker buildx bake',
    "# don't skip this\njust ci",
    "echo ok # it's fine\njust ci",
  ]) {
    assert.equal(heavy(bash(command)), true, command);
  }
  assert.equal(heavy({ tool_name: 'Workflow', tool_input: { script: 'x' } }), true);
  assert.equal(heavy({ tool_name: 'PowerShell', tool_input: { command: 'just ci' } }), true);
});

test('run-in-tab へ渡す重いコマンドは、重いがタブの外ではないとみなす', () => {
  const outside = (command) => runsOutsideTab(bash(command), config, () => true);
  for (const command of [
    "node ~/.agents/skills/heavy-task/scripts/run-in-tab.mjs -- 'just ci'",
    "node ~/x/run-in-tab.mjs --label 'CI の検査' --cwd /x -- 'cd /y && cargo test'",
    'herdr pane run w1:p1 "just ci"',
    "cd /x && node run-in-tab.mjs -- 'git push'",
  ]) {
    assert.equal(heavy(bash(command)), true, command);
    assert.equal(outside(command), false, command);
  }
  for (const command of ['just ci', 'cargo test | tail', 'git push', "herdr pane read w1:p1; just ci", 'CLAUDE_X=1 just ci', "node x.mjs -- 'just fmt' && just ci"]) {
    assert.equal(outside(command), true, command);
  }
  for (const command of ['git status', "node ~/x/run-in-tab.mjs -- 'just fmt'", "node ~/x/run-in-tab.mjs --attach /x", 'CLAUDE_FORCE_HEAVY=1 just ci']) {
    assert.equal(outside(command), false, command);
  }
  assert.equal(runsOutsideTab({ tool_name: 'Workflow', tool_input: { script: 'x' } }, config, () => true), false);
});

test('引用・heredoc・here-string の中の語や、軽いものは見逃す', () => {
  for (const command of [
    'git commit -m "just ci を直す"',
    'grep -rn "cargo test" docs',
    "echo 'git push'",
    "python3 - <<'EOF'\njust ci\nEOF\necho done",
    "$s = @'\njust test\n'@\nWrite-Output $s",
    'git status',
    'just fmt',
    'ls just-ci',
    'cargo check',
    'node scripts/check.mjs',
    'git commit -m "herdr pane run w1:p1 just ci を足す"',
    'herdr pane run w1:p1 "just fmt"',
    'herdr pane read w1:p1',
  ]) {
    assert.equal(heavy(bash(command)), false, command);
  }
});

test('herdr pane run でペインへ送るコマンドも見る', () => {
  for (const command of [
    'herdr pane run w1:p1 "just ci"',
    "herdr pane run w1:p1 'cd app && pnpm build'",
    'herdr pane run w1:p1 pnpm test',
    'herdr pane run "w1:p1" "PORT=3000 just test"',
    'cd /tmp && herdr pane run w1:p1 "just ci"',
    'echo "start" && herdr pane run w1:p1 "echo \\"x\\"; just ci"',
  ]) {
    assert.equal(heavy(bash(command)), true, command);
  }
});

test('pre-push のフックが無ければ git push は軽い', () => {
  assert.equal(heavy(bash('git push'), false), false);
});

test('git -C の先のリポジトリで pre-push を見る', () => {
  const dirs = [];
  isHeavy(bash('git -C ../other push'), config, (dir) => dirs.push(dir));
  isHeavy(bash('git push'), config, (dir) => dirs.push(dir));
  assert.deepEqual(dirs, ['../other', '']);
});

test('push 先のリポジトリが読めなければ、pre-push を見ずに重いとみなす', () => {
  const noHook = () => false;
  assert.equal(isHeavy(bash('cd /other && git push'), config, noHook), true);
  assert.equal(isHeavy(bash('git -C "C:\\Users\\A B\\repo" push'), config, noHook), true);
  assert.equal(isHeavy(bash('git -C /x push'), config, noHook), false);
});

test('設定の形が違えば読めないとする', () => {
  for (const bad of [
    '{ "heavy": "just ci" }',
    '{ "defaults": "false" }',
    '{ "heavy": [""] }',
    '{ "light": [{ "regex": "" }] }',
    '[]',
    'null',
  ]) {
    assert.throws(() => loadConfig(projectWith(bad)), undefined, bad);
  }
});

test('hc run・hc send で端末へ送るコマンドも、重いがタブの外ではないとみなす。hc exec は端末を作らないので見ない', () => {
  const outside = (command) => runsOutsideTab(bash(command), config, () => true);
  for (const command of [
    'hc run --bg --rm --no-notify --name build -- cargo build --release',
    'hc run "cd app && pnpm build"',
    'hc run --on vps --cwd=/srv/app cargo test',
    "hc send t3 'just ci'",
    'hc send --if idle build "npm run build"',
  ]) {
    assert.equal(heavy(bash(command)), true, command);
    assert.equal(outside(command), false, command);
  }
  for (const command of ['hc send t3 "just fmt"', 'hc read t3 --lines 40', 'hc ls', 'git commit -m "hc run cargo test を足す"', 'hc exec cargo build']) {
    assert.equal(heavy(bash(command)), false, command);
  }
});

test('ほかの道具の引数に hc run が混ざっても、hc の形では読まない（Herdr・run-in-tab の読み方のまま）', () => {
  const sent = (command) => commandSegments(command).filter((words) => words.inPane).map((words) => words.join(' '));
  assert.deepEqual(sent("node run-in-tab.mjs --label fix-hc run -- 'npm test'"), ['npm test']);
  assert.deepEqual(sent('herdr pane run w1:p1 "hc run cargo test"'), ['hc run cargo test']);
  // hc はパスで書いても拾う。
  assert.deepEqual(sent('/usr/local/bin/hc run -- just ci'), ['just ci']);
  assert.deepEqual(sent('~/.local/bin/hc send t3 "cargo test"'), ['cargo test']);
});

test('強行の印があっても重いとみなす（一覧には載せる）が、タブの外で流してよい', () => {
  assert.equal(heavy(bash('CLAUDE_FORCE_HEAVY=1 just ci')), true);
  assert.equal(runsOutsideTab(bash('CLAUDE_FORCE_HEAVY=1 just ci'), config, () => true), false);
});

test('見た一覧の印を読む', () => {
  assert.deepEqual(seenOf(bash('CLAUDE_HEAVY_SEEN=ab12,cd34 just ci')), ['ab12', 'cd34']);
  assert.deepEqual(seenOf(bash('CLAUDE_HEAVY_SEEN=none just ci')), []);
  assert.deepEqual(seenOf({ tool_name: 'PowerShell', tool_input: { command: "$env:CLAUDE_HEAVY_SEEN='ab12'; just ci" } }), ['ab12']);
  assert.deepEqual(seenOf({ tool_name: 'Workflow', tool_input: { script: '// CLAUDE_HEAVY_SEEN=ab12' } }), ['ab12']);
  assert.equal(seenOf(bash('just ci')), null);
});

test('ペインへ送る git push は、pre-push を見ずに重いとみなす', () => {
  // ペインがどのリポジトリにいるかは分からない。
  assert.equal(heavy(bash('herdr pane run w1:p1 "git push"'), false), true);
  assert.equal(heavy(bash('git push'), false), false);
});

test('defaults が false なら、書いたものだけを見る', () => {
  const own = loadConfig(projectWith(JSON.stringify({ defaults: false, heavy: ['just ci'] })));
  assert.equal(isHeavy(bash('just ci'), own, () => true), true);
  assert.equal(isHeavy(bash('cargo build'), own, () => true), false);
  assert.equal(isHeavy(bash('git push'), own, () => true), false);
  assert.equal(isHeavy({ tool_name: 'Workflow', tool_input: {} }, own, () => true), false);
});

// 試す側が hc の端末や Herdr の中でも、タブへ回す判定に入らないよう、既定ではどれも外す。
function runHook(projectDir, command, env = {}) {
  return spawnSync(process.execPath, [path.join(__dirname, 'guard-heavy-commands.cjs')], {
    input: JSON.stringify({ ...bash(command), cwd: projectDir }),
    env: { ...process.env, HC_TERMINAL_ID: '', HERDR_ENV: '', CLAUDE_PROJECT_DIR: projectDir, ...ROOMY, ...env },
    encoding: 'utf8',
  });
}

test('Herdr の中では、重い処理をタブの外で流すのを止め、その道具の名前で案内する', () => {
  const project = projectWith(JSON.stringify({ heavy: ['just ci'] }));
  const reason = (env) => JSON.parse(runHook(project, 'just ci', env).stdout).hookSpecificOutput.permissionDecisionReason;
  assert.match(reason({ HERDR_ENV: '1' }), /^重い処理は、Herdr の別のタブで流してください/);
  assert.equal(runHook(project, "node run-in-tab.mjs -- 'just ci'", { HERDR_ENV: '1' }).stdout, '');
});

test('hc の端末では、HERDR_ENV=1 を引き継いでいても hc の別の端末で流すよう案内する', () => {
  const project = projectWith(JSON.stringify({ heavy: ['just ci'] }));
  const out = runHook(project, 'just ci', { HC_TERMINAL_ID: 't3', HERDR_ENV: '1' });
  assert.match(JSON.parse(out.stdout).hookSpecificOutput.permissionDecisionReason, /^重い処理は、hc の別の端末で流してください/);
  assert.equal(runHook(project, "hc run --bg --name ci -- just ci", { HC_TERMINAL_ID: 't3' }).stdout, '');
});

test('defaults を書かなければ、既定も見る', () => {
  const own = loadConfig(projectWith(JSON.stringify({ heavy: ['just ci'] })));
  assert.equal(isHeavy(bash('just ci'), own, () => true), true);
  assert.equal(isHeavy(bash('cargo build'), own, () => true), true);
});

test('設定ファイルが無いプロジェクトでは、既定だけを見る', () => {
  const none = loadConfig(projectWith());
  assert.equal(isHeavy(bash('cargo build'), none, () => true), true);
  assert.equal(isHeavy(bash('git push'), none, () => true), true);
  assert.equal(isHeavy(bash('git push'), none, () => false), false);
  assert.equal(isHeavy({ tool_name: 'Workflow', tool_input: {} }, none, () => true), true);
  assert.equal(isHeavy(bash('just ci'), none, () => true), false);
  const result = runHook(projectWith(), 'git status');
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
});

test('設定ファイルが無くても、JS の重いスクリプトとテストの道具は既定で拾う', () => {
  const none = loadConfig(projectWith());
  for (const command of [
    'pnpm test',
    'pnpm run test',
    'pnpm run test:e2e',
    'pnpm test:e2e -- --grep x',
    'pnpm run verify:merge',
    'pnpm --filter web run build:web',
    'pnpm -C app check',
    'pnpm -r test',
    'npm run e2e',
    'npm run test-unit',
    'yarn lint',
    'yarn dev',
    'bun run build',
    'npm t',
    'npm run-script test:unit',
    'yarn workspace web test:e2e',
    'bun x vitest',
    'pnpm -r t',
    'npm --workspace web t',
    'yarn workspaces foreach -A run test',
    'yarn workspaces run test',
    'yarn workspace web vitest',
    'yarn workspace web exec vitest',
    'pnpm exec playwright test tests/a.spec.ts',
    'npx playwright test',
    'npx --yes vitest run',
    'pnpm dlx svelte-check',
    'pnpm vitest run',
    'npm exec -- jest',
    'pnpx vite build',
    'cd app && pnpm run check:types',
  ]) {
    assert.equal(isHeavy(bash(command), none, () => true), true, command);
  }
  for (const command of [
    'pnpm --version',
    'pnpm ls vitest',
    'pnpm why playwright',
    'npm view vitest version',
    'pnpm run format',
    'pnpm run testdata',
    'npx prettier --check .',
    'echo "pnpm run test:e2e"',
  ]) {
    assert.equal(isHeavy(bash(command), none, () => true), false, command);
  }
  const off = loadConfig(projectWith(JSON.stringify({ defaults: false })));
  assert.equal(isHeavy(bash('pnpm run test:e2e'), off, () => true), false);
  const light = loadConfig(projectWith(JSON.stringify({ light: ['pnpm run check'] })));
  assert.equal(isHeavy(bash('pnpm run check'), light, () => true), false);
});

test('設定ファイルが読めなければ、止めずに知らせる', () => {
  const result = runHook(projectWith('{ broken'), 'just ci');
  assert.equal(result.status, 0);
  const output = JSON.parse(result.stdout).hookSpecificOutput;
  assert.equal(output.permissionDecision, undefined);
  assert.match(output.additionalContext, /heavy-commands\.json/);
});

test('読めない入力では何もしない', () => {
  const result = spawnSync(process.execPath, [path.join(__dirname, 'guard-heavy-commands.cjs')], {
    input: 'garbage',
    encoding: 'utf8',
  });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
});

test('CPU が埋まっていれば重い処理を拒む', async () => {
  const burners = os.cpus().map(() => spawn(process.execPath, ['-e', 'for(;;){}']));
  try {
    await new Promise((resolve) => setTimeout(resolve, 500));
    const project = projectWith(JSON.stringify({ heavy: ['just ci'] }));
    // ほんとうに測るのはこのテストだけ。ほかは GUARD_HEAVY_CPU_IDLE で空きを固定し、マシンの忙しさで結果が変わらないようにする。
    const denied = JSON.parse(runHook(project, 'just ci', { GUARD_HEAVY_CPU_IDLE: '' }).stdout).hookSpecificOutput;
    assert.equal(denied.permissionDecision, 'deny');
    assert.equal(runHook(project, 'git status', { GUARD_HEAVY_CPU_IDLE: '' }).stdout, '');
  } finally {
    for (const burner of burners) burner.kill();
  }
});

// 一覧は、HOME を試しのフォルダーにして、ほんとうの一覧に触れない。
function hookAs(project, home, session, command = 'just ci', { agent, env = {}, toolInput = {} } = {}) {
  return spawnSync(process.execPath, [path.join(__dirname, 'guard-heavy-commands.cjs')], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command, ...toolInput }, cwd: project, ...(session ? { session_id: session } : {}), ...(agent ? { agent_id: agent } : {}) }),
    env: { ...process.env, HC_TERMINAL_ID: '', HERDR_ENV: '', CLAUDE_PROJECT_DIR: project, HOME: home, USERPROFILE: home, CLAUDE_PID: '', ...ROOMY, ...env },
    encoding: 'utf8',
  });
}
const decision = (result) => (result.stdout === '' ? 'allow' : JSON.parse(result.stdout).hookSpecificOutput.permissionDecision);
const reasonOf = (result) => JSON.parse(result.stdout).hookSpecificOutput.permissionDecisionReason;
const jobsIn = (home) => JSON.parse(fs.readFileSync(path.join(home, '.claude', 'locks', 'heavy-jobs.json'), 'utf8'));

test('Windows の案内のパスはスラッシュで区切る', () => {
  assert.match(outsideTabReason('Herdr', 'C:\\work\\heavy-task\\scripts'), /C:\/work\/heavy-task\/scripts\/run-in-tab\.mjs/);
});

test('ほかに重い処理が無く空いていれば、一覧に載せて通す。動いていれば材料を添えて止める', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-home-'));
  const project = projectWith(JSON.stringify({ heavy: ['just ci'] }));
  assert.equal(decision(hookAs(project, home, 'a')), 'allow');
  const [job] = jobsIn(home);
  assert.equal(job.session, 'a');
  assert.equal(job.what, 'just ci');
  assert.equal(job.foreground, true);
  const denied = hookAs(project, home, 'b');
  assert.equal(decision(denied), 'deny');
  const reason = reasonOf(denied);
  assert.match(reason, /^重い処理を始める前に判断が要るので、止めました（ほかの重い処理を 1 件実行中）/);
  assert.match(reason, /CPU の空き 100%/);
  assert.match(reason, /メモリの空き 4\.0 GiB \/ 8\.0 GiB/);
  assert.match(reason, /「just ci」/);
  assert.match(reason, new RegExp(`CLAUDE_HEAVY_SEEN=${job.id}`));
  assert.equal(decision(hookAs(project, home, 'b', 'git status')), 'allow', '軽いものは止めない');
  assert.equal(decision(hookAs(project, home, 'a')), 'allow', '自分の前景の処理は、次の処理を出した時点で終わっている');
});

test('見た一覧の印があれば通し、見た後に増えた処理があればもう一度止める', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-home-'));
  const project = projectWith(JSON.stringify({ heavy: ['just ci'] }));
  assert.equal(decision(hookAs(project, home, 'a')), 'allow');
  const [first] = jobsIn(home);
  assert.equal(decision(hookAs(project, home, 'b', `CLAUDE_HEAVY_SEEN=${first.id} just ci`)), 'allow');
  assert.equal(jobsIn(home).length, 2);
  const again = hookAs(project, home, 'c', `CLAUDE_HEAVY_SEEN=${first.id} just ci`);
  assert.equal(decision(again), 'deny');
  assert.match(reasonOf(again), /一覧を見た後に、ほかの重い処理が 1 件増えた/);
  const ids = jobsIn(home).map((job) => job.id).join(',');
  assert.match(reasonOf(again), new RegExp(`CLAUDE_HEAVY_SEEN=${ids}`));
  assert.equal(decision(hookAs(project, home, 'c', `CLAUDE_HEAVY_SEEN=${ids},zzzz just ci`)), 'allow', '見た処理が終わって減っていてもよい');
});

test('一覧が空でも、CPU やメモリが厳しければ材料を添えて止める', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-home-'));
  const project = projectWith(JSON.stringify({ heavy: ['just ci'] }));
  const cpu = hookAs(project, home, 'a', 'just ci', { env: { GUARD_HEAVY_CPU_IDLE: '4' } });
  assert.match(reasonOf(cpu), /CPU の空きが 4% で、10% を切っている/);
  assert.match(reasonOf(cpu), /CLAUDE_HEAVY_SEEN=none/);
  const memory = hookAs(project, home, 'a', 'just ci', { env: { GUARD_HEAVY_MEMORY: JSON.stringify({ total: 8 * 1024 ** 3, available: 1.5 * 1024 ** 3, level: null }) } });
  assert.match(reasonOf(memory), /メモリの空きが少ない/);
  const mac = hookAs(project, home, 'a', 'just ci', { env: { GUARD_HEAVY_MEMORY: JSON.stringify({ total: 8 * 1024 ** 3, available: 3 * 1024 ** 3, level: 2 }) } });
  assert.match(reasonOf(mac), /OS の判定: 注意/);
  assert.equal(decision(hookAs(project, home, 'a', 'CLAUDE_HEAVY_SEEN=none just ci', { env: { GUARD_HEAVY_CPU_IDLE: '4' } })), 'allow');
});

test('メモリが尽きかけていれば、見た一覧の印があっても止め、強行の印だけが通す', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-home-'));
  const project = projectWith(JSON.stringify({ heavy: ['just ci'] }));
  for (const memory of [{ total: 8 * 1024 ** 3, available: 0.5 * 1024 ** 3, level: null }, { total: 8 * 1024 ** 3, available: 3 * 1024 ** 3, level: 4 }]) {
    const env = { GUARD_HEAVY_MEMORY: JSON.stringify(memory) };
    const stopped = hookAs(project, home, 'a', 'CLAUDE_HEAVY_SEEN=none just ci', { env });
    assert.match(reasonOf(stopped), /^メモリが尽きかけているため、重い処理を止めました/);
    assert.equal(decision(hookAs(project, home, 'a', 'CLAUDE_FORCE_HEAVY=1 just ci', { env })), 'allow');
  }
  assert.equal(jobsIn(home).length, 1, '強行した処理も一覧に載せる（同じセッションの前景の処理は置き換える）');
  // 64 GiB のマシンで空きが 5 GiB（1割未満でも 4 GiB 以上）は、尽きかけとみなさない。
  const big = { GUARD_HEAVY_MEMORY: JSON.stringify({ total: 64 * 1024 ** 3, available: 5 * 1024 ** 3, level: null }) };
  assert.equal(decision(hookAs(project, home, 'b', `CLAUDE_HEAVY_SEEN=${jobsIn(home)[0].id} just ci`, { env: big })), 'allow');
});

test('同じセッションでもサブエージェントは別の持ち主として扱う', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-agent-'));
  const project = projectWith(JSON.stringify({ heavy: ['just ci'] }));
  assert.equal(decision(hookAs(project, home, 'a', 'just ci', { agent: 'one' })), 'allow');
  assert.equal(decision(hookAs(project, home, 'a', 'just ci', { agent: 'one' })), 'allow');
  assert.equal(decision(hookAs(project, home, 'a', 'just ci', { agent: 'two' })), 'deny');
});

test('後ろで流す処理は、同じセッションが次の処理を出しても動いているものとして残す', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-home-'));
  const project = projectWith(JSON.stringify({ heavy: ['just ci'] }));
  assert.equal(decision(hookAs(project, home, 'a', 'just ci', { toolInput: { run_in_background: true } })), 'allow');
  assert.equal(decision(hookAs(project, home, 'a')), 'deny');
});

test('タブへ渡す処理は、タブへ渡したコマンドと一緒に予約として載せる', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-home-'));
  const project = projectWith(JSON.stringify({ heavy: ['just ci'] }));
  assert.equal(decision(hookAs(project, home, 'a', "node run-in-tab.mjs --label ci -- 'just ci 2>&1'")), 'allow');
  const [job] = jobsIn(home);
  assert.equal(job.tab, true);
  assert.equal(job.command, 'just ci 2>&1');
  assert.ok(job.until - job.since === 5 * 60 * 1000);
});

test('--admit の id を run-in-tab.mjs の --heavy で渡したものは、二重に載せない', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-home-'));
  const project = projectWith(JSON.stringify({ heavy: ['just ci'] }));
  const run = (...args) => spawnSync(process.execPath, [path.join(__dirname, 'guard-heavy-commands.cjs'), ...args], { env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_PID: '', HC_TERMINAL_ID: '', ...ROOMY }, encoding: 'utf8' });
  const id = /一覧の id: (\w+)/.exec(run('--admit', '--session', 'a', '--what', 'x').stdout)[1];
  assert.equal(decision(hookAs(project, home, 'a', `node run-in-tab.mjs --heavy ${id} -- 'just ci'`)), 'allow');
  assert.equal(decision(hookAs(project, home, 'a', `FOO=1 /usr/bin/node run-in-tab.mjs --heavy=${id} -- 'just ci'`)), 'allow');
  assert.equal(decision(hookAs(project, home, 'a', `node run-in-tab.mjs --heavy ${id} -- 'just ci'`, { agent: 'one' })), 'allow', 'サブエージェントは呼び出し元の --admit を使える');
  assert.equal(jobsIn(home).length, 1);
  assert.equal(decision(hookAs(project, home, 'b', `node run-in-tab.mjs --heavy ${id} -- 'just ci'`)), 'deny', 'ほかのセッションの id では飛ばさない');
  assert.equal(decision(hookAs(project, home, 'b', "node run-in-tab.mjs --heavy zzzz -- 'just ci'")), 'deny', '一覧に無い id では、ふつうに判断する');
  assert.equal(decision(hookAs(project, home, 'b', `echo --heavy ${id}; node run-in-tab.mjs -- 'just ci'`)), 'deny', 'run-in-tab.mjs の引数でなければ見ない');
});

test('セッションが分からなければ、一覧に載せずに資源だけを見る', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-home-'));
  const project = projectWith(JSON.stringify({ heavy: ['just ci'] }));
  assert.equal(decision(hookAs(project, home, undefined)), 'allow');
  assert.equal(fs.existsSync(path.join(home, '.claude', 'locks', 'heavy-jobs.json')), false);
});

test('--admit は hook と同じ判断で一覧に載せ、--done で外す。--ready は材料を JSON で出す', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-home-'));
  const run = (...args) =>
    spawnSync(process.execPath, [path.join(__dirname, 'guard-heavy-commands.cjs'), ...args], {
      env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_PID: '', CLAUDE_CODE_SESSION_ID: '', HC_TERMINAL_ID: '', ...ROOMY },
      encoding: 'utf8',
    });
  const first = run('--admit', '--session', 'a', '--what', '全体のビルド');
  assert.equal(first.status, 0);
  const id = /一覧の id: (\w+)/.exec(first.stdout)[1];
  const second = run('--admit', '--session', 'b', '--what', '変換');
  assert.equal(second.status, 1);
  assert.match(second.stdout, /「全体のビルド」/);
  assert.match(second.stdout, new RegExp(`--seen ${id} を付けて --admit`));
  assert.equal(run('--admit', '--session', 'b', '--what', '変換', '--seen', id).status, 0);
  assert.equal(run('--admit', '--what', 'x').status, 2);
  const ready = JSON.parse(run('--ready', 'b').stdout);
  assert.equal(ready.ids.length, 2);
  assert.equal(ready.roomy, true);
  assert.equal(ready.critical, false);
  assert.match(ready.text, /実行中の重い処理（2件）/);
  assert.match(run('--done', id).stdout, /一覧から外した/);
  assert.equal(JSON.parse(run('--ready', 'b').stdout).ids.length, 1);
  assert.match(run('--status').stdout, /このマシン: CPU の空き 100%/);
});

function gitRepo(configText) {
  const dir = projectWith(configText);
  assert.equal(spawnSync('git', ['init', '-q', dir]).status, 0);
  return dir;
}

function addPushHook(dir) {
  fs.writeFileSync(path.join(dir, '.git', 'hooks', 'pre-push'), '#!/bin/sh\n');
}

test('実行先のリポジトリごとに設定と pre-push を見る', () => {
  const session = projectWith();
  const light = gitRepo(JSON.stringify({ light: ['git push'] }));
  const normal = gitRepo();
  const custom = gitRepo(JSON.stringify({ heavy: ['just ci'] }));
  addPushHook(light);
  addPushHook(normal);
  const blocked = (command, env = {}) => runHook(session, command, { HC_TERMINAL_ID: 't1', ...env }).stdout !== '';
  assert.equal(blocked(`cd ${light} && git push`), false);
  assert.equal(blocked(`git -C ${light} push`), false);
  assert.equal(blocked(`git -c foo=bar -C ${light} push`), false);
  assert.equal(blocked(`cd ${normal} && git push`), true);
  fs.unlinkSync(path.join(normal, '.git', 'hooks', 'pre-push'));
  assert.equal(blocked(`cd ${normal} && git push`), false);
  assert.equal(blocked('cd "$X" && git push'), true);
  assert.equal(blocked(`git worktree add ${light}/.claude/worktrees/new branch && cd ${light}/.claude/worktrees/new && git push`), false);
  assert.equal(blocked(`cd ${custom} && just ci`), true);
  assert.equal(blocked(`cd ~/${path.basename(light)} && git push`, { HOME: path.dirname(light), USERPROFILE: path.dirname(light) }), false);
  fs.writeFileSync(path.join(light, '.claude', 'heavy-commands.json'), '{ broken');
  assert.equal(blocked(`cd ${light} && git push`), true);
});

test('サブシェルの中の cd と popd は、外のコマンドの場所に持ち越さない', () => {
  const light = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-heavy-light-'));
  assert.equal(spawnSync('git', ['init', '-q', light]).status, 0);
  fs.writeFileSync(path.join(light, '.git', 'hooks', 'pre-push'), '#!/bin/sh\n');
  fs.mkdirSync(path.join(light, '.claude'));
  fs.writeFileSync(path.join(light, '.claude', 'heavy-commands.json'), JSON.stringify({ light: ['git push'] }));
  const here = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-heavy-here-'));
  assert.equal(spawnSync('git', ['init', '-q', here]).status, 0);
  fs.writeFileSync(path.join(here, '.git', 'hooks', 'pre-push'), '#!/bin/sh\n');
  const config = loadConfig(here);
  const check = (command) => isHeavy(bash(command), config, () => true, segmentContext(here, config));
  assert.equal(check(`cd ${light} && git push`), false, '括弧が無ければ cd の先の設定を見る');
  assert.equal(check(`(cd ${light} && git log); git push`), true);
  assert.equal(check(`pushd ${light} && popd && git push`), true);
  assert.equal(check(`echo $(date) && cd ${light} && git push`), false, '$( ) はサブシェルの括弧に数えない');
});

test('cd の先のリポジトリの設定が読めなければ、セッションの light でなく既定で見る', () => {
  const broken = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-heavy-broken-'));
  assert.equal(spawnSync('git', ['init', '-q', broken]).status, 0);
  fs.writeFileSync(path.join(broken, '.git', 'hooks', 'pre-push'), '#!/bin/sh\n');
  fs.mkdirSync(path.join(broken, '.claude'));
  fs.writeFileSync(path.join(broken, '.claude', 'heavy-commands.json'), '{ broken');
  const here = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-heavy-here-'));
  fs.mkdirSync(path.join(here, '.claude'));
  fs.writeFileSync(path.join(here, '.claude', 'heavy-commands.json'), JSON.stringify({ light: ['git push'] }));
  const config = loadConfig(here);
  assert.equal(isHeavy(bash(`cd ${broken} && git push`), config, () => true, segmentContext(here, config)), true);
});
