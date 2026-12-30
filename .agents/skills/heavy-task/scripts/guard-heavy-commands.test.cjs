// node --test scripts/guard-heavy-commands.test.cjs
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');
const { classify, exitTells, commandSegments, heavySegments, segmentContext } = require('./commands.cjs');
const { hasPrePushHookAt, isHeavy, loadConfig, outsideReason } = require('./guard-heavy-commands.cjs');
const queue = require('./heavy-queue.cjs');

// 作ったフォルダーは、終わったら消す。
const temps = [];
after(() => temps.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 })));
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

// 資源は測らずに固定する（マシンの忙しさで結果が変わらないように）。
process.env.HEAVY_QUEUE_DISK_GB = '100';

// 列に並ばずに流れる重い処理があるか。
const outsideOf = (command, config) => heavySegments(command, config, () => true).some(({ via }) => via !== 'tab' && via !== 'queue');

test('Git Bash の /c/... の先でも pre-push を見つける', { skip: process.platform !== 'win32' }, () => {
  const repo = tempDir('guard-heavy-repo-');
  assert.equal(spawnSync('git', ['init', '-q', repo]).status, 0);
  fs.writeFileSync(path.join(repo, '.git', 'hooks', 'pre-push'), '#!/bin/sh\n');
  const msys = repo.replace(/^([a-zA-Z]):/, (_, drive) => `/${drive.toLowerCase()}`).replaceAll('\\', '/');
  assert.equal(hasPrePushHookAt(os.tmpdir(), msys), true);
});

function projectWith(config) {
  const dir = tempDir('guard-heavy-');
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
    'pnpm test --help',
    'just ci --help',
    'cargo run -- --version',
    'cargo run serve --help',
    'pnpm -r run vite --help',
    'pnpm -r run --if-present vitest --help',
    'cargo install ripgrep --version 14.0',
    'npx playwright test --reporter=list',
  ]) {
    assert.equal(heavy(bash(command)), true, command);
  }
  assert.equal(heavy({ tool_name: 'Workflow', tool_input: { script: 'just ci' } }), false);
  assert.equal(heavy({ tool_name: 'PowerShell', tool_input: { command: 'just ci' } }), true);
});

test('run-in-tab.mjs と heavy-queue.cjs run へ渡す重いコマンドは、列に並ぶとみなす', () => {
  const outside = (command) => outsideOf(command, config);
  for (const command of [
    "node ~/.agents/skills/heavy-task/scripts/run-in-tab.mjs -- 'just ci'",
    "node ~/x/run-in-tab.mjs --label 'CI の検査' --cwd /x -- 'cd /y && cargo test'",
    "cd /x && node run-in-tab.mjs -- 'git push'",
    "node '/a b/run-in-tab.mjs' -- 'just ci'",
    'node ~/x/heavy-queue.cjs run --label a -- just ci',
    `hc run --on my-mac -- bash -lc 'node ~/x/heavy-queue.cjs run -- just ci'`,
  ]) {
    assert.equal(heavy(bash(command)), true, command);
    assert.equal(outside(command), false, command);
  }
  for (const command of ['just ci', 'cargo test | tail', 'git push', "herdr pane read w1:p1; just ci", 'CLAUDE_X=1 just ci', 'CLAUDE_FORCE_HEAVY=1 just ci', "node x.mjs -- 'just fmt' && just ci", 'herdr pane run w1:p1 "just ci"']) {
    assert.equal(outside(command), true, command);
  }
  for (const command of ['git status', "node ~/x/run-in-tab.mjs -- 'just fmt'", "node ~/x/run-in-tab.mjs --attach /x"]) {
    assert.equal(outside(command), false, command);
  }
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
    'cargo build --help',
    'pnpm exec vitest --version',
    'pnpm --filter web exec vitest --version',
    'yarn workspace web vitest --help',
    'npx vitest run --help',
    'vitest run --help',
    'git push --help',
    'cargo test --version 2>&1 | head -1',
    'npx playwright test --list',
    'pnpm exec playwright test e2e/a.spec.ts --list > list.txt',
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

test('hc run・hc send・hc exec・ssh で送る重い処理は、列に並ばないので止める', () => {
  const outside = (command) => outsideOf(command, config);
  for (const command of [
    'hc run --bg --rm --no-notify --name build -- cargo build --release',
    'hc run "cd app && pnpm build"',
    'hc run --on vps --cwd=/srv/app cargo test',
    "hc send t3 'just ci'",
    'hc send --if idle build "npm run build"',
    'hc exec cargo build',
    'hc exec --on my-linux --cwd /x node --test',
    'hc run --on my-mac --bg -- zsh -lc "cd x && just ci"',
    'ssh my-linux "cd x && cargo build"',
    'ssh -p 22 -i key me@my-linux cargo build',
  ]) {
    assert.equal(heavy(bash(command)), true, command);
    assert.equal(outside(command), true, command);
  }
  for (const command of ['hc send t3 "just fmt"', 'hc read t3 --lines 40', 'hc ls', 'git commit -m "hc run cargo test を足す"', 'ssh my-linux uptime', 'ssh -p 2222 me@127.0.0.1 "cargo build"', 'hc exec --on my-linux git push']) {
    assert.equal(heavy(bash(command)), false, command);
  }
});

test('ほかの道具の引数に hc run が混ざっても、hc の形では読まない（Herdr・run-in-tab の読み方のまま）', () => {
  const sent = (command) => commandSegments(command).filter(({ via }) => via).map(({ words }) => words.join(' '));
  assert.deepEqual(sent("node run-in-tab.mjs --label fix-hc run -- 'npm test'"), ['npm test']);
  assert.deepEqual(sent("node run-in-tab.mjs --label 'a -- b' --cwd '/x y' -- 'npm test'"), ['npm test']);
  assert.deepEqual(sent('herdr pane run w1:p1 "hc run cargo test"'), ['hc run cargo test', 'cargo test']);
  // hc はパスで書いても拾う。
  assert.deepEqual(sent('/usr/local/bin/hc run -- just ci'), ['just ci']);
  assert.deepEqual(sent('~/.local/bin/hc send t3 "cargo test"'), ['cargo test']);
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
});

// ほんとうの列と設定に触れないホーム。
const emptyHome = tempDir('guard-home-');

// 試す側が hc の端末や Herdr の中でも、タブへ回す判定に入らないよう、既定ではどれも外す。
function runHook(projectDir, command, env = {}) {
  return spawnSync(process.execPath, [path.join(__dirname, 'guard-heavy-commands.cjs')], {
    input: JSON.stringify({ ...bash(command), cwd: projectDir }),
    env: { ...process.env, HC_TERMINAL_ID: '', HERDR_ENV: '', CLAUDE_PROJECT_DIR: projectDir, HOME: emptyHome, USERPROFILE: emptyHome, ...env },
    encoding: 'utf8',
  });
}

test('Herdr の中では、重い処理をタブの外で流すのを止め、その道具の名前で案内する', () => {
  const project = projectWith(JSON.stringify({ heavy: ['just ci'] }));
  const reason = (env) => JSON.parse(runHook(project, 'just ci', env).stdout).hookSpecificOutput.permissionDecisionReason;
  assert.match(reason({ HERDR_ENV: '1' }), /^重い処理は、Herdr の別のタブで、マシンの列に/);
  assert.equal(runHook(project, "node run-in-tab.mjs -- 'just ci'", { HERDR_ENV: '1' }).stdout, '');
});

test('hc の端末では、HERDR_ENV=1 を引き継いでいても hc の別の端末で流すよう案内する', () => {
  const project = projectWith(JSON.stringify({ heavy: ['just ci'] }));
  const out = runHook(project, 'just ci', { HC_TERMINAL_ID: 't3', HERDR_ENV: '1' });
  assert.match(JSON.parse(out.stdout).hookSpecificOutput.permissionDecisionReason, /^重い処理は、hc の別の端末で、マシンの列に/);
  assert.notEqual(runHook(project, 'hc run --bg --name ci -- just ci', { HC_TERMINAL_ID: 't3' }).stdout, '');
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

const decisionOf = (result) => (result.stdout === '' ? {} : JSON.parse(result.stdout).hookSpecificOutput);
function hookIn(home, project, command, { env = {}, background } = {}) {
  return decisionOf(
    spawnSync(process.execPath, [path.join(__dirname, 'guard-heavy-commands.cjs')], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command, ...(background ? { run_in_background: true } : {}) }, cwd: project }),
      env: { ...process.env, HC_TERMINAL_ID: 't1', HERDR_ENV: '', HEAVY_QUEUE_ID: '', CLAUDE_PROJECT_DIR: project, HOME: home, USERPROFILE: home, ...env },
      encoding: 'utf8',
    }),
  );
}

test('案内のパスは、Windows でもスラッシュで区切る', () => {
  assert.match(outsideReason([{ key: 'just ci' }], 'Herdr', 'C:\\work\\heavy-task\\scripts'), /C:\/work\/heavy-task\/scripts\/run-in-tab\.mjs/);
});

test('止める理由は、流す先に合わせて案内する', () => {
  const home = tempDir('guard-home-');
  const project = projectWith(JSON.stringify({ heavy: ['just ci'], resident: ['just serve'] }));
  assert.match(hookIn(home, project, 'just ci').permissionDecisionReason, /^重い処理は、hc の別の端末[\s\S]*見つけた重い処理: just ci[\s\S]*run-in-tab\.mjs/);
  assert.match(hookIn(home, project, 'just ci', { env: { HC_TERMINAL_ID: '' } }).permissionDecisionReason, /^重い処理は、[\s\S]*heavy-queue\.cjs run --/);
  assert.match(hookIn(home, project, 'hc run --on my-mac -- just ci').permissionDecisionReason, /^重い処理は、ほかのマシンへ直に送らず[\s\S]*--timeout/);
});

test('並ぶ形は通す。すぐ始まらないときだけ、前景を止めて run_in_background を求める', () => {
  const home = tempDir('guard-home-');
  fs.mkdirSync(path.join(home, '.claude'));
  fs.writeFileSync(path.join(home, '.claude', 'heavy-queue.json'), JSON.stringify({ big: 1 }));
  const project = projectWith(JSON.stringify({ heavy: ['just ci'] }));
  const command = "node run-in-tab.mjs --label ci -- 'just ci'";
  assert.equal(hookIn(home, project, command).permissionDecision, undefined);
  const job = queue.join({ process: process.pid, size: 'big', keys: ['x'], repo: 'r', what: 'x', root: project }, { home });
  queue.start(job.id, { home });
  queue.leave(job.id, { options: { home } });
  const low = hookIn(home, project, command, { env: { HEAVY_QUEUE_DISK_GB: '1' } });
  assert.match(low.permissionDecisionReason, /ディスクの空き/, '枠が空いていても、ディスクの空きで待つなら止める');
  const again = queue.join({ process: process.pid, size: 'big', keys: ['x'], repo: 'r', what: 'x', root: project }, { home });
  queue.start(again.id, { home });
  const waits = hookIn(home, project, command);
  assert.equal(waits.permissionDecision, 'deny');
  assert.match(waits.permissionDecisionReason, /^重い処理は、[\s\S]*run_in_background: true/);
  assert.equal(hookIn(home, project, command, { background: true }).permissionDecision, undefined);
  assert.equal(hookIn(home, project, "hc run --on my-mac -- node heavy-queue.cjs run -- 'just ci'").permissionDecision, undefined, 'ほかのマシンの列に並ぶものは、ここの列では待たない');
  assert.equal(hookIn(home, project, "node run-in-tab.mjs -- 'sleep 5'").permissionDecision, undefined, '軽いものは並ばない');
  assert.equal(hookIn(home, project, "node run-in-tab.mjs -- 'node unknown.mjs'").permissionDecision, 'deny', '軽いと言い切れないものは並ぶので、同じに扱う');
});

test('15分を超えそうな処理は、止めずに、分けるよう案内する', () => {
  const home = tempDir('guard-home-');
  const project = projectWith(JSON.stringify({ heavy: ['just ci'], resident: ['just serve'] }));
  const hook = (command) => hookIn(home, project, command, { background: true, env: { HEAVY_QUEUE_DISK_GB: '100' } });
  const advised = (command) => {
    const { permissionDecision, additionalContext } = hook(command);
    assert.equal(permissionDecision, undefined, command);
    return /15分以内の単位に分け/.test(additionalContext ?? '');
  };
  // 長さを覚えていなければ、--expect（普段の2倍ほど）で見る。
  assert.equal(advised("node run-in-tab.mjs --expect 30 -- 'just ci'"), false);
  assert.equal(advised("node run-in-tab.mjs --expect 40 --label x -- 'just ci'"), true);
  assert.equal(advised("node heavy-queue.cjs run --expect=40 -- 'just ci'"), true);
  assert.equal(advised("node run-in-tab.mjs -- 'just ci'"), false);
  assert.equal(advised("node run-in-tab.mjs --expect 40 -- 'sleep 5'"), false, '並ばないものは案内しない');
  assert.equal(advised("node run-in-tab.mjs --expect 40 -- 'just serve'"), false);
  // 覚えていれば、その中央値だけで見る。
  const { run } = queue.describe({ command: 'just ci', root: project }, { home });
  const remember = (...minutes) => {
    fs.mkdirSync(path.join(home, '.claude', 'locks'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'locks', 'heavy-queue-history.json'), JSON.stringify({ [run]: { runs: minutes.map((n) => n * 60_000), at: Date.now() } }));
  };
  remember(10, 12, 50);
  assert.equal(advised("node run-in-tab.mjs --expect 90 -- 'just ci'"), false, '1回だけ長かった処理は案内しない');
  remember(20, 16, 3);
  assert.equal(advised("node run-in-tab.mjs --expect 10 -- 'just ci'"), true);
});

test('列の順番を変えるのは、設定した場所のセッションだけが確かめずにできる', () => {
  const home = tempDir('guard-home-');
  const project = projectWith();
  for (const command of ['node ~/x/heavy-queue.cjs top ab12', 'node "$HOME/x/heavy-queue.cjs" top ab12', 'cd /x && node heavy-queue.cjs top ab12']) {
    assert.equal(hookIn(home, project, command).permissionDecision, 'ask', command);
  }
  for (const command of ['node ~/x/heavy-queue.cjs status', 'git commit -m "heavy-queue.cjs top を足す"', 'grep -n "heavy-queue.cjs top" README.md']) {
    assert.equal(hookIn(home, project, command).permissionDecision, undefined, command);
  }
  fs.mkdirSync(path.join(home, '.claude'));
  fs.writeFileSync(path.join(home, '.claude', 'heavy-queue.json'), JSON.stringify({ topFrom: [project] }));
  assert.equal(hookIn(home, project, 'node ~/x/heavy-queue.cjs top ab12').permissionDecision, undefined);
});

test('bash -c・スクリプトのファイル・heredoc で書いたスクリプトの中も見る', () => {
  const dir = projectWith(JSON.stringify({ heavy: ['just ci'] }));
  fs.writeFileSync(path.join(dir, 'x.sh'), '#!/bin/bash\nset -e\ncargo build\n');
  fs.writeFileSync(path.join(dir, 'light.sh'), 'echo cargo build\n');
  const project = loadConfig(dir);
  const found = (command) => heavySegments(command, project, () => true, segmentContext(dir, project)).map(({ key }) => key);
  const allowed = loadConfig(projectWith(JSON.stringify({ light: ['bash x.sh'] })));
  assert.deepEqual(heavySegments('bash x.sh', allowed, () => true, segmentContext(dir, allowed)), [], 'light に書いたスクリプトの中身は見ない');
  assert.deepEqual(found("bash -c 'cd x; cargo build'"), ['cargo build']);
  assert.deepEqual(found('zsh -lc "just ci"'), ['just ci']);
  assert.deepEqual(found('bash x.sh'), ['cargo build']);
  assert.deepEqual(found('./x.sh a'), ['cargo build']);
  for (const command of ['bash -n x.sh', 'sh -en x.sh', "bash -n -c 'cargo build'"]) assert.deepEqual(found(command), [], `構文を調べるだけ: ${command}`);
  assert.deepEqual(found('bash x.sh -n'), ['cargo build'], 'スクリプトに渡す -n は別');
  assert.deepEqual(found('bash --norc x.sh'), ['cargo build']);
  assert.deepEqual(found("cat > y.sh <<'E'\njust ci\nE\nbash y.sh"), ['just ci']);
  assert.deepEqual(found('bash light.sh'), []);
  assert.deepEqual(found('source x.sh'), [], '関数を読み込むだけのことが多いので見ない');
  assert.deepEqual(found("bash -lc 'just ci' 2>&1 | tail -20"), ['just ci']);
  assert.deepEqual(found("ssh my-mac 'just ci' > log"), ['just ci']);
  assert.deepEqual(found("bash -c 'echo $1' x 'just ci'"), []);
  assert.deepEqual(found("LANG='C' bash -lc 'just ci'"), ['just ci']);
  assert.deepEqual(found('pwsh -NoProfile -Command cargo build'), ['cargo build']);
  assert.deepEqual(found("pwsh -c 'cargo build' *>&1"), ['cargo build']);
  assert.deepEqual(found("powershell -Command 'just ci' *> log.txt"), ['just ci']);
  assert.deepEqual(found('n=$(($(wc -l < f) + 1)) && just ci'), ['just ci']);
  assert.deepEqual(found('grep -q x <<<yes\njust ci'), ['just ci'], 'here-string の後ろの行も見る');
  assert.deepEqual(found('until just ci; do sleep 5; done'), ['just ci']);
  assert.deepEqual(found('if ! cargo build; then echo x; fi'), ['cargo build']);
  assert.deepEqual(found('bash missing.sh'), []);
  assert.deepEqual(found("cat > y.md <<'E'\njust ci\nE\nbash light.sh"), [], '流さないファイルの中身は見ない');
  assert.deepEqual(found("node -e 'it'\\''s' && just ci"), ['just ci']);
});

test('設定に無い just のレシピは、流れるコマンドで見る', { skip: spawnSync('just', ['--version']).status !== 0 && 'just が無い' }, () => {
  const dir = projectWith();
  fs.writeFileSync(path.join(dir, 'justfile'), 'release: build\n  echo done\nbuild:\n  cargo build --release\nfmt:\n  echo fmt\n');
  const project = loadConfig(dir);
  const found = (command) => heavySegments(command, project, () => true, segmentContext(dir, project)).map(({ key }) => key);
  assert.deepEqual(found('just release'), ['just release']);
  assert.deepEqual(found('just fmt'), []);
  for (const command of ['just release 2>&1 | tail', 'just release > x.log', 'just release > x.log 2>&1']) assert.deepEqual(found(command), ['just release'], command);
});

test('列に並ぶか・種類の名前・動き続けるものを見分ける', () => {
  const dir = projectWith(JSON.stringify({ heavy: ['just ci'], light: ['node wait.mjs'], resident: ['just serve'] }));
  assert.equal(spawnSync('git', ['init', '-q', dir]).status, 0);
  assert.deepEqual(classify('sleep 5; gh run watch 1', dir), { queue: false, resident: false, vm: false, outside: false, keys: [], kind: null, steps: [] });
  for (const command of ['gh run watch 1 2>&1 | tail', 'echo x >&2', 'gh pr view &> log', 'if [[ a == b && -n "$x" ]]; then sleep 1; fi', 'for ((i = 0; i < 3; i++)); do sleep $((i * 2)); done', 'echo $((now - start))', 'while [ $(($(date +%s) - $(stat -c %Y log))) -lt 60 ]; do sleep 5; done', 'echo $((now - start)) && sleep $(( (a + b) * 2 ))', '{ sleep 1; }']) {
    assert.equal(classify(command, dir).queue, false, command);
  }
  assert.equal(classify('until cargo test; do sleep 5; done', dir).queue, true);
  assert.equal(classify('source .env && gh run watch', dir).queue, false, 'source は、ほかのコマンドの準備とみなす');
  for (const command of ['docker compose build', 'pnpm build && docker run x', 'docker-compose -f x.yml build']) assert.equal(classify(command, dir).outside, true, command);
  for (const command of ['docker compose up', 'docker-compose -f x.yml up', 'pnpm build']) assert.equal(classify(command, dir).outside, false, command);
  assert.equal(classify('pnpm dev:build', dir).resident, false);
  assert.equal(classify('pnpm dev & sleep 10; node scripts/e2e.mjs', dir).resident, false);
  for (const command of ['pnpm dev', 'source .env && pnpm dev', 'node wait.mjs && pnpm dev 2>&1 | tee dev.log', 'pnpm dev & wait', 'just dev']) {
    assert.equal(classify(command, dir).resident, true, command);
    assert.equal(classify(command, dir).queue, false, `開発サーバーだけなら並ばない: ${command}`);
  }
  for (const command of ['just ci && pnpm dev', 'pnpm dev & just ci', 'pnpm dev & sleep 10; node scripts/e2e.mjs']) assert.equal(classify(command, dir).queue, true, `ビルドやテストの分は並ぶ: ${command}`);
  assert.equal(classify('pnpm dev & just ci', dir).resident, false, '後ろに終わる処理があれば、動き続けるものとみなさない');
  const served = projectWith(JSON.stringify({ resident: ['bash server.sh'] }));
  fs.writeFileSync(path.join(served, 'server.sh'), 'node server.mjs\n');
  assert.equal(classify('bash server.sh', served).resident, true, 'resident に書いたスクリプトの中のサーバーも同じ');
  for (const command of ['cargo test', 'cd web && cargo test 2>&1', "echo 'a; b' && cargo test", 'test ! -f .skip && cargo test', '# x\ncargo test']) assert.equal(exitTells(command), true, command);
  for (const command of ['cargo test | tail', 'cargo test; echo x', 'cargo test || true', 'cargo test &', 'cargo test\necho x', '! cargo test', "bash -c 'cargo test 2>&1 | tail'"]) assert.equal(exitTells(command), false, command);
  assert.equal(classify('node wait.mjs', dir).queue, false);
  assert.equal(classify('node other.mjs', dir, ['node other.mjs']).queue, false);
  assert.equal(classify('node other.mjs', dir, [{ regex: '(' }]).queue, true, '読めない light は無いものとする');
  assert.deepEqual(classify('node --x scripts/other.mjs a', dir).keys, ['node other.mjs']);
  assert.deepEqual(classify('just ci && cargo test --lib', dir).keys, ['just ci', 'cargo test']);
  const steps = (command) => classify(command, dir).steps.map(({ key, command: words }) => [key, words]);
  assert.deepEqual(steps('A=1 just ci --fast > log 2>&1 && just ci; echo x'), [['just ci', 'just ci --fast'], ['just ci', 'just ci']], '同じ種類でも、流れる回ごとに出す');
  assert.deepEqual(steps('node --x scripts/other.mjs a'), [['node other.mjs', 'node --x scripts/other.mjs a']]);
  fs.writeFileSync(path.join(dir, 'all.sh'), 'cargo build\nnode other.mjs\njust ci\n');
  assert.deepEqual(steps('bash all.sh'), [['bash all.sh', 'bash all.sh']]);
  assert.deepEqual(steps('node other.mjs && just ci'), [['node other.mjs', 'node other.mjs'], ['just ci', 'just ci']], '重いと分からないものも、時間を使うので出す');
  for (const command of ['make >/tmp/a.log', 'make>a.log', 'make 2>>a.log']) assert.deepEqual(steps(command), [['make', 'make']], command);
  assert.deepEqual(steps('> log; > out just ci'), [['just ci', 'just ci']], '出力先だけの区切りは出さない');
  assert.deepEqual(steps('bash all.sh one; bash gone.sh two'), [['bash all.sh', 'bash all.sh one'], ['bash gone.sh', 'bash gone.sh two']], 'スクリプトが消えていても、同じ形の名前になる');
  const elsewhere = gitRepo();
  addPushHook(elsewhere);
  assert.equal(classify(`git -C ${elsewhere} push`, dir).steps[0].cwd, elsewhere, 'git -C の先を場所にする');
  const listed = projectWith(JSON.stringify({ heavy: ['bash all.sh'] }));
  fs.writeFileSync(path.join(listed, 'all.sh'), 'cargo build\n');
  assert.deepEqual(classify('bash all.sh', listed).steps.map(({ key }) => key), ['bash all.sh'], '重いスクリプトの中身は、別に数えない');
  assert.equal(classify('just serve', dir).resident, true);
  assert.equal(classify('pnpm run dev', dir).resident, true);
  assert.equal(classify('just ci', dir).resident, false);
  assert.equal(classify('bash ~/x/vm-checks/scripts/linux/vm.sh run a -- x', dir).vm, true);
  assert.equal(classify('bash ~/x/vm-checks/scripts/linux/vm.sh status', dir).keys.length, 1);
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
  const light = tempDir('guard-heavy-light-');
  assert.equal(spawnSync('git', ['init', '-q', light]).status, 0);
  fs.writeFileSync(path.join(light, '.git', 'hooks', 'pre-push'), '#!/bin/sh\n');
  fs.mkdirSync(path.join(light, '.claude'));
  fs.writeFileSync(path.join(light, '.claude', 'heavy-commands.json'), JSON.stringify({ light: ['git push'] }));
  const here = tempDir('guard-heavy-here-');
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
  const broken = tempDir('guard-heavy-broken-');
  assert.equal(spawnSync('git', ['init', '-q', broken]).status, 0);
  fs.writeFileSync(path.join(broken, '.git', 'hooks', 'pre-push'), '#!/bin/sh\n');
  fs.mkdirSync(path.join(broken, '.claude'));
  fs.writeFileSync(path.join(broken, '.claude', 'heavy-commands.json'), '{ broken');
  const here = tempDir('guard-heavy-here-');
  fs.mkdirSync(path.join(here, '.claude'));
  fs.writeFileSync(path.join(here, '.claude', 'heavy-commands.json'), JSON.stringify({ light: ['git push'] }));
  const config = loadConfig(here);
  assert.equal(isHeavy(bash(`cd ${broken} && git push`), config, () => true, segmentContext(here, config)), true);
});
