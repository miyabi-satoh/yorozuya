#!/usr/bin/env node
// PreToolUse の hook。マシンが厳しいときに、重い処理 (ビルド・テスト・push など) を始めさせない。
// 目安は heavy-task skill（このスキルの SKILL.md）に合わせる。
// CPU の空きが 10% を切っていれば止める。
//
// 何が重いかはプロジェクトによるので、プロジェクトの `.claude/heavy-commands.json` に書く。
// このファイルが無いプロジェクトでは、既定だけを見る (置き忘れたプロジェクトで何も止まらないのを避ける)。
//
//   {
//     "defaults": true,                        // 下の DEFAULT_HEAVY と Workflow・pre-push のある git push も重いとみなす。書かなければ true
//     "heavy": ["just ci", "node e2e/run.mjs"], // コマンドの頭の語の並び。語の並びで書けないものは { "regex": "..." }
//     "light": ["cargo check"]                  // heavy や既定から外すもの
//   }
//
// 引用の中身と heredoc・here-string の本文は見ず、コマンドの位置 (行頭、`;` `&` `|` `(` の後) に来たものだけを見る。
// 例外は `herdr pane run <ペイン> <コマンド>`・
// `hc run [オプション] <コマンド>`・`hc send <端末> <文>`・`node run-in-tab.mjs ... -- <コマンド>` で、
// ペインへ送るコマンドも同じように見る (ビルドやテストもペインで流すことがあるため)。
// hc の端末と Herdr の中では、重い処理をペインの外で流すのも止める。ログと終了コードがタブの側に残り、途中で打ち切られても理由が分かるため。
// 測れないときや入力が読めないときは、何もせずに通す (hook の不具合で作業を止めないため)。
// 重い処理を通したら、始める瞬間の鍵 (machine-locks skill の cpu の鍵) を START_WINDOW_MS のあいだ置き、その間のほかのセッションの重い処理を止める。
// 3つの OS で同じに動くよう、負荷は node の os モジュールで測る。

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// ユーザーが強行を認めたときに、ツールの入力に含めて通すための印。
const FORCE_MARK = 'CLAUDE_FORCE_HEAVY=1';
// heavy-wait の mod（mod/hooks/register.ts）が同じ値で空いたかを見るので、変えるときはそちらも合わせる。止めた理由の文も mod が読み取るので、文の形は変えない。
const CPU_IDLE_MIN = 10;
const CONFIG_PATH = path.join('.claude', 'heavy-commands.json');

// パッケージマネージャーのオプション (`--filter web`・`-C dir`・`-r` など)。値を取るかは見分けず、後ろの語を取り違えたら正規表現の後戻りで読み直す。
const PM_OPTIONS = '(?: -\\S+(?: [^-\\s]\\S*)?)*';
// パッケージマネージャーとオプション。yarn の workspace・workspaces (foreach) を挟んだ形も含める。
const PM_PREFIX = `(?:(?:pnpm|npm|yarn|bun)${PM_OPTIONS}|yarn workspace \\S+|yarn workspaces(?: foreach)?${PM_OPTIONS})`;

// ADR: package.json の重いスクリプトによくある名前 (test:e2e・verify:merge・check・lint・dev など) と、テストやビルドの道具を直に呼ぶ形は、既定で拾う。
// プロジェクトの heavy-commands.json を置き忘れても、それらが見張りを素通りしないため (2026-12-11 に、素通りした処理がメモリ不足で打ち切られた)。
const DEFAULT_HEAVY = [
  ...['b', 'build', 't', 'test', 'c', 'check', 'clippy', 'r', 'run', 'install'].map((sub) => `cargo ${sub}`),
  // `pnpm install`・`pnpm --filter web add zod`・`pnpm -r install`・`npm --prefix web ci` など。オプションはスクリプトの既定と同じく挟んでよい。
  { regex: `^${PM_PREFIX} (?:install|i|ci|add)(?=\\s|$)` },
  // `pnpm test`・`npm t`・`npm run test:e2e`・`pnpm --filter web run build:web`・`yarn workspace web verify:merge` など。
  { regex: `^${PM_PREFIX}(?: run(?:-script)?${PM_OPTIONS})? (?:t|build|test|e2e|verify|check|lint|dev)(?:[:._-][\\w:.-]*)?(?=\\s|$)` },
  // `npx playwright test`・`pnpm exec vitest run`・`pnpm dlx svelte-check`・`pnpm vitest` など。
  { regex: `^(?:(?:npx|pnpx|bunx|bun x)${PM_OPTIONS}|${PM_PREFIX}(?: (?:exec|dlx)${PM_OPTIONS})?)(?: --)? (?:playwright|vitest|jest|svelte-check|vite)(?=\\s|$)` },
  'go build',
  'go test',
  // `docker build`・`docker buildx build`・`docker compose -f x.yml build`・`docker-compose --profile p up` など。オプションを挟んでよい。
  { regex: `^(?:docker${PM_OPTIONS} (?:compose${PM_OPTIONS} (?:build|up)|build|(?:image|builder) build|buildx${PM_OPTIONS} (?:build|bake))|docker-compose${PM_OPTIONS} (?:build|up))(?=\\s|$)` },
];

// heredoc・here-string の本文と引用の中身は、コミットメッセージや検索語なので見ない。
// quoted を渡すと、空にした引用の中身を、出てきた順に足す。
function stripLiterals(command, quoted = []) {
  const lines = command.replace(/@(['"])\r?\n[\s\S]*?\r?\n\1@/g, "''").split('\n');
  const kept = [];
  for (let i = 0; i < lines.length; i++) {
    kept.push(lines[i]);
    // 開始の行は残し、次の行から終わりの語の行までを飛ばす。
    for (const match of lines[i].matchAll(/<<-?\s*(['"]?)(\w+)\1/g)) {
      while (i + 1 < lines.length && lines[i + 1].trim() !== match[2]) i++;
      i++;
    }
  }
  // 引用は左から順に読み、中身を空にする (二重引用符の中の ' などを取り違えないため)。
  let out = '';
  const text = kept.join('\n');
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '#' && (i === 0 || /[\s;&|()]/.test(text[i - 1]))) {
      // コメントは行の終わりまで飛ばす。中のアポストロフィ（don't など）を引用の始まりと読むと、後ろの行を見落とすため。
      while (i + 1 < text.length && text[i + 1] !== '\n') i++;
    } else if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== c) j += c === '"' && text[j] === '\\' ? 2 : 1;
      const content = text.slice(i + 1, j);
      quoted.push(c === '"' ? content.replace(/\\(["\\$`])/g, '$1') : content);
      out += c + c;
      i = j;
    } else {
      out += c;
    }
  }
  return out;
}

// コマンドの頭に来ても、それ自体はコマンドの名前ではない語。
const WRAPPERS = new Set(['time', 'env', 'nohup', 'exec', 'command', 'then', 'do', 'else', '{', '!']);

// 環境変数の前置や time・timeout などを除いた語の並びにする。
function commandWords(segment) {
  const words = segment.trim().split(/\s+/).filter(Boolean);
  for (;;) {
    if (/^[A-Za-z_]\w*=/.test(words[0] ?? '') || WRAPPERS.has(words[0])) {
      words.shift();
    } else if (words[0] === 'timeout' || words[0] === 'nice') {
      // timeout [-k 5] [-s KILL] 600 …、nice -n 10 …
      words.shift();
      while (words[0]?.startsWith('-')) words.splice(0, ['-k', '-s', '-n'].includes(words[0]) ? 2 : 1);
      if (words[0] !== undefined && /^\d/.test(words[0])) words.shift();
    } else {
      break;
    }
  }
  return words;
}

// `herdr pane run <ペイン> <コマンド>` か `node run-in-tab.mjs ... -- <コマンド>` なら、ペインへ送るコマンドを返す。引用で渡していれば、その中身に戻す。
// quotes は、この区切りに出てくる引用の中身 (出てきた順)。
// hc run はオプションの後の残り全部 (引用1つなら、その中身がシェルの行になる)、hc send は端末の次の1語 (引用ならその中身。hc send --help で文は引数1つ) を送るコマンドとみなす。
// 値を取る hc run のオプションは hc run --help のもの。hc exec は端末を作らずに流すので、ここに入れない (タブの外とみなす)。
const HC_RUN_VALUE_OPTIONS = '--(?:name|cwd|on|label|parent|timeout)';

// hc の形は、区切りのコマンドの語が hc のときだけ当てる。ほかの道具の引数に hc run が混ざっても (`--text cmd -- hc run foo`・`--label fix-hc run`)、hc と読まないため。
function paneCommand(segment, quotes, tool) {
  const toHc =
    tool === 'hc' &&
    (segment.match(new RegExp(`^(.*?\\bhc\\s+run\\s+(?:(?:${HC_RUN_VALUE_OPTIONS}(?:\\s+|=)\\S+|--[\\w-]+)\\s+)*(?:--\\s+)?)(\\S.*)$`, 's')) ??
      segment.match(/^(.*?\bhc\s+send\s+(?:(?:--(?:if|timeout)(?:\s+|=)\S+|--[\w-]+)\s+)*(?:--\s+)?\S+\s+)(\S+)/s));
  if (toHc) {
    let next = (toHc[1].match(/''|""/g) ?? []).length;
    return toHc[2].replace(/''|""/g, () => quotes[next++] ?? '');
  }
  const sent = segment.match(/^(.*?\bherdr\s+pane\s+run\s+\S+\s+|.*?\brun-in-tab\.mjs\s+(?:.*?\s)?--\s+)(\S.*)$/s);
  if (!sent) return null;
  let next = (sent[1].match(/''|""/g) ?? []).length;
  return sent[2].replace(/''|""/g, () => quotes[next++] ?? '');
}

// コマンドの位置ごとの語の並びにする。
function commandSegments(command, nested = false) {
  const quoted = [];
  const segments = [];
  let seen = 0;
  for (const segment of stripLiterals(command, quoted).split(/[;&|()\n]/)) {
    const quotes = quoted.slice(seen, (seen += (segment.match(/''|""/g) ?? []).length));
    const words = commandWords(segment);
    if (words.length === 0) continue;
    segments.push(words);
    // ペインへ送るコマンドの中の `herdr pane run` までは追わない。
    // hc はパスで書いても (`/usr/local/bin/hc run …`) 拾う。herdr は語そのものだけを見る (前からの読み方のまま)。
    const tool = /(^|[\\/])hc(\.exe)?$/.test(words[0]) ? 'hc' : words[0];
    const sendsToPane = words[0] === 'herdr' || tool === 'hc' || (words[0] === 'node' && /(^|[\\/])run-in-tab\.mjs$/.test(words[1] ?? ''));
    const sent = !nested && sendsToPane ? paneCommand(segment, quotes, tool) : null;
    if (sent === null) continue;
    for (const inner of commandSegments(sent, true)) segments.push(Object.assign(inner, { inPane: true }));
  }
  return segments;
}

function toMatcher(spec) {
  if (typeof spec === 'string' && spec.trim()) {
    const prefix = spec.trim().split(/\s+/);
    return (words) => prefix.every((word, i) => words[i] === word);
  }
  if (spec && typeof spec.regex === 'string' && spec.regex) {
    const regex = new RegExp(spec.regex);
    return (words) => regex.test(words.join(' '));
  }
  throw new Error(`読めない指定: ${JSON.stringify(spec)}`);
}

// `git -C <path> push` のように、push の前のオプションを飛ばす。push なら、-C の先 (無ければ '') を返す。
function gitPushDir(words) {
  if (words[0] !== 'git') return null;
  let dir = '';
  for (let i = 1; i < words.length; i++) {
    if (words[i] === 'push') return dir;
    if (!words[i].startsWith('-')) return null;
    if (words[i] === '-C') dir = words[i + 1] ?? '';
    if (['-C', '-c', '--git-dir', '--work-tree'].includes(words[i])) i++;
  }
  return null;
}

function hasPrePushHook(cwd) {
  try {
    const hook = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-path', 'hooks/pre-push'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    }).trim();
    return fs.existsSync(hook);
  } catch {
    return false;
  }
}

// cwd から見た dir (git -C の先。空なら cwd) のリポジトリに pre-push のフックがあるか。
// FIX: Git Bash の `/c/...` は、Windows の node では `C:\c\...` と解決されるので、ドライブの形に直す。
function hasPrePushHookAt(cwd, dir) {
  const target = process.platform === 'win32' ? dir.replace(/^\/([a-zA-Z])(\/|$)/, '$1:/') : dir;
  return hasPrePushHook(path.resolve(cwd, target));
}

function specList(raw, key) {
  const value = raw[key] ?? [];
  if (!Array.isArray(value)) throw new Error(`${key} は配列で書く`);
  return value.map(toMatcher);
}

// 設定を読んで、判定に使う形にする。ファイルが無ければ既定だけ。形が違えば throw する。
function loadConfig(projectDir) {
  let text = '{}';
  try {
    text = fs.readFileSync(path.join(projectDir, CONFIG_PATH), 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const raw = JSON.parse(text);
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('オブジェクトで書く');
  const defaults = raw.defaults ?? true;
  if (typeof defaults !== 'boolean') throw new Error('defaults は true か false で書く');
  const heavy = [...(defaults ? DEFAULT_HEAVY.map(toMatcher) : []), ...specList(raw, 'heavy')];
  return { defaults, heavy, light: specList(raw, 'light') };
}

// FIX: Git Bash のドライブ表記を Windows の node が解決できる形に直す。
function resolveDir(cwd, dir) {
  if (!cwd || !dir || /['"$`]/.test(dir) || dir === '-') return null;
  if (dir === '~' || dir.startsWith('~/')) dir = os.homedir() + dir.slice(1);
  if (process.platform === 'win32') dir = dir.replace(/^\/([a-zA-Z])(\/|$)/, '$1:/');
  return path.resolve(cwd, dir);
}

function existingDir(dir) {
  while (dir) {
    try { if (fs.statSync(dir).isDirectory()) return dir; } catch {}
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
}

function segmentContext(cwd, sessionConfig) {
  const cache = new Map();
  return {
    cwd,
    configAt(dir) {
      // セッションの場所では、セッションの設定（リポジトリの外でも読める）を使う。
      if (!dir || dir === cwd) return sessionConfig;
      if (cache.has(dir)) return cache.get(dir);
      let config = sessionConfig;
      try {
        const ancestor = existingDir(dir);
        if (!ancestor) return sessionConfig;
        const root = execFileSync('git', ['rev-parse', '--show-toplevel'], {
          cwd: ancestor, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000,
        }).trim();
        if (root) config = loadConfig(root);
      } catch {
        // 先のリポジトリや設定が読めなければ、セッションの設定（light を含む）でなく既定だけで見る。先の重い push を、元の light で通さないため。
        config = { defaults: true, heavy: DEFAULT_HEAVY.map(toMatcher), light: [] };
      }
      cache.set(dir, config);
      return config;
    },
    prePush(dir) { return hasPrePushHook(existingDir(dir)); },
  };
}

// git の大域オプションを除き、設定の語と照合できる形と実行先を返す。
function gitCommand(words, cwd) {
  if (words[0] !== 'git') return { words, cwd };
  let i = 1;
  while (words[i]?.startsWith('-')) {
    const option = words[i++];
    if (['-C', '-c', '--git-dir', '--work-tree'].includes(option)) {
      const value = words[i++];
      if (option === '-C') cwd = resolveDir(cwd, value);
    }
  }
  return { words: ['git', ...words.slice(i)], cwd };
}

// context が無い呼び出しは、従来どおり相対パスを prePush に渡す。
function heavySegments(command, config, prePush, context) {
  let cwd = context?.cwd ?? null;
  let movedDir = false;
  // 区切りに分けると、サブシェル（`( … )`）の中か外かが分からなくなる。中の cd は外に効かないので、括弧がある
  // コマンドでは cd の先をたどらず、分からないものにする（cd の後の push は重いとみなす、前からの読み方）。popd も戻り先を追わない。
  let plain = stripLiterals(command);
  for (let before; before !== plain; ) [before, plain] = [plain, plain.replace(/\$\([^()]*\)/g, '')];
  const scoped = !/[()]/.test(plain);
  return commandSegments(command).filter((words) => {
    if (!words.inPane && ['cd', 'pushd', 'popd', 'Set-Location'].includes(words[0])) {
      movedDir = true;
      const args = words.slice(1).filter((word) => !['-P', '-L', '--'].includes(word));
      cwd = cwd && scoped && words[0] !== 'popd' ? (args.length === 0 ? os.homedir() : args.length === 1 ? resolveDir(cwd, args[0]) : null) : null;
    }
    const git = gitCommand(words, cwd);
    const currentConfig = words.inPane || !context ? config : context.configAt(git.cwd);
    const matchWords = words.inPane ? words : git.words;
    if (currentConfig.light.some((match) => match(matchWords))) return false;
    if (currentConfig.heavy.some((match) => match(matchWords))) return true;
    const pushDir = currentConfig.defaults ? gitPushDir(words) : null;
    if (pushDir === null) return false;
    if (words.inPane) return true;
    if (context) return git.cwd ? context.prePush(git.cwd) : true;
    if (movedDir || /['"$`]/.test(pushDir) || pushDir === '-') return true;
    return prePush(pushDir);
  });
}

function isHeavy(input, config, prePush, context) {
  if (JSON.stringify(input.tool_input ?? {}).includes(FORCE_MARK)) return false;
  if (input.tool_name === 'Workflow') return config.defaults;
  const command = input.tool_input?.command;
  if (typeof command !== 'string') return false;
  return heavySegments(command, config, prePush, context).length > 0;
}

// 重い処理を、ペインへ送らずに流そうとしていれば true。Workflow はタブで流せないので見ない。
function runsOutsideTab(input, config, prePush, context) {
  if (JSON.stringify(input.tool_input ?? {}).includes(FORCE_MARK)) return false;
  const command = input.tool_input?.command;
  if (typeof command !== 'string') return false;
  return heavySegments(command, config, prePush, context).some((words) => !words.inPane);
}

function cpuTotals() {
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    idle += cpu.times.idle;
    for (const time of Object.values(cpu.times)) total += time;
  }
  return { idle, total };
}

// 1秒の間の CPU の空き (%)。GUARD_HEAVY_CPU_IDLE (テスト専用) があれば、測らずにその値を使う。
async function cpuIdlePercent() {
  const fixed = process.env.GUARD_HEAVY_CPU_IDLE;
  if (fixed !== undefined && fixed !== '' && Number.isFinite(Number(fixed))) return Number(fixed);
  const before = cpuTotals();
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const after = cpuTotals();
  const total = after.total - before.total;
  return total > 0 ? ((after.idle - before.idle) / total) * 100 : null;
}

function output(hookSpecificOutput) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...hookSpecificOutput } }));
}

// 重い処理をタブへ回す道具の名前。hc の端末か Herdr の中でなければ null (タブへ回させない)。
// hc を一番先に見る (hc の端末は core を起動した環境の HERDR_ENV=1 を引き継ぐことがある。
// restart-sessions の scripts/lib/mux.mjs と同じ見分け方)。
function tabTool() {
  if (process.env.HC_TERMINAL_ID) return 'hc';
  if (process.env.HERDR_ENV === '1') return 'Herdr';
  return null;
}

function outsideTabReason(tool, dir = __dirname) {
  return [
    `重い処理は、${tool} の別の${tool === 'hc' ? '端末' : 'タブ'}で流してください。ログと終了コードが残り、途中で打ち切られても理由が分かります。`,
    `node ${path.join(dir, 'run-in-tab.mjs').replace(/\\/g, '/')} --label <用途> -- '<コマンド>'`,
    ...(process.platform === 'win32' ? ['タブのコマンドは Windows でも Git Bash で動くので、PowerShell の書き方（Set-Location・$env: など）でなく bash の書き方で渡します。'] : []),
    `タブで流せない事情があるときだけ、コマンドの頭に ${FORCE_MARK} を付けます。`,
  ].join('\n');
}

// toolName は hook のときのツールの名前。--admit で測ったときは undefined。
function forceHint(toolName) {
  if (toolName === undefined) return '強行を認められたときだけ、--admit を通さずに流します。';
  return toolName === 'Workflow'
    ? `Workflow では、script に // ${FORCE_MARK} の注釈を足してください。`
    : `Bash ではコマンドの頭に ${FORCE_MARK} を付け、PowerShell では $env:${FORCE_MARK}; を前に置いてください。`;
}

const WAIT_HINT =
  'heavy-wait の mod があれば、空きを測り続け、空いたとき (15分たっても厳しいときも) にプラグインのメッセージで知らせるので、その間は軽い作業を進めてください。mod が無ければ、5分待って確かめ直すのを3回 (計15分) 繰り返します。';

function denyReason(toolName, idle) {
  return [
    `CPU の空きが ${idle.toFixed(1)}% で、${CPU_IDLE_MIN}% を切っているため、重い処理を止めました。`,
    WAIT_HINT,
    `それでも厳しいままなら、待ち続けるか強行するかをユーザーに確かめてください。強行を認められたときだけ、${FORCE_MARK} を含めて実行し直します。`,
    forceHint(toolName),
  ].join('\n');
}

// ほかのセッションが重い処理を始めて START_WINDOW_MS のうちは、空きを測っても、始めた処理の負荷がまだ出ていないことがあるので止める。
// 2つのセッションがほぼ同時に測ると、どちらも空いて見えて両方が始めるため。
// ADR: 鍵を持つのは始めてから決まった時間だけで、処理が終わるまでではない（ユーザーの決定）。空いていれば重い処理どうしも並べられ、終わりを取りこぼして皆が待つことも無いため。
const START_WINDOW_MS = 60 * 1000;

// heavy-wait の mod が、止めた理由の書き出しで見分けるので、文の形は変えない。
function windowReason(toolName, held, now) {
  const seconds = Math.max(1, Math.ceil((held.until - now) / 1000));
  return [
    `ほかのセッションが重い処理を始めたところなので、重い処理を止めました (${held.root} の「${held.what}」、あと${seconds}秒)。始めた処理の負荷が CPU の空きに出るまで待つためです。`,
    WAIT_HINT,
    `急ぐ事情があればユーザーに確かめ、強行を認められたときだけ ${FORCE_MARK} を含めて実行し直します。`,
    forceHint(toolName),
  ].join('\n');
}

// 鍵の土台 (machine-locks skill)。同じリポジトリの隣の skill にある (hook は symlink を解いたパスで読まれる)。
// 無ければ、始める瞬間の鍵を使わずに、空きだけを見る。
function loadLocks() {
  try {
    return require(path.join(__dirname, '..', '..', 'machine-locks', 'scripts', 'locks.cjs'));
  } catch {
    return null;
  }
}

// 鍵を扱えないとき (ファイルを書けないなど) は、鍵を使わずに空きだけで決める (hook の不具合で作業を止めないため)。
function tryLocks(fn) {
  try {
    return fn();
  } catch {
    return null;
  }
}

// 重い処理を始めてよいか。session が無いときは、空きだけを見る。
// ほかのセッションの始める瞬間の鍵を先に見るのは、効いていれば1秒かけて測らずに済むため。置くときにもう一度見るので、その間に置かれても重ならない。
const HOOK_WAIT_MS = 5 * 60 * 1000;
// GUARD_HEAVY_WAIT_MS と GUARD_HEAVY_POLL_MS はテスト専用のミリ秒指定。
function testMillis(name, fallback) {
  const value = process.env[name];
  return value !== undefined && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : fallback;
}

async function admit({ session, root, what, toolName, waitMs = 0 }) {
  const locks = session ? loadLocks() : null;
  const start = Date.now();
  for (;;) {
    let held = locks && tryLocks(() => locks.status('cpu', {}).lock);
    let idle;
    if (!held || held.session === session) {
      idle = await cpuIdlePercent();
      if (idle === null) return { ok: true, idle };
      if (idle >= CPU_IDLE_MIN) {
        const taken = locks && tryLocks(() => locks.acquire('cpu', { session, root, what, ms: START_WINDOW_MS }));
        if (!taken || taken.ok) return { ok: true, idle };
        held = taken.heldBy;
      } else held = null;
    }
    const now = Date.now();
    const reason = held ? windowReason(toolName, held, now) : denyReason(toolName, idle);
    const delay = held ? Math.max(0, held.until - now) + Math.random() * 1000 : testMillis('GUARD_HEAVY_POLL_MS', 15000);
    if (waitMs === 0 || now - start >= waitMs) {
      const waited = now - start;
      const suffix = waitMs > 0 ? `\n${Math.ceil(waited / 1000)}秒待ちました。` : '';
      return { ok: false, idle, reason: reason.replace('\n', `${suffix}\n`) };
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(delay, waitMs - (now - start))));
  }
}

// 鍵に書く「何をするか」。止めたほかのセッションに見せる。
function describe(input, config, prePush, context) {
  if (input.tool_name === 'Workflow') return 'Workflow';
  const text = (heavySegments(input.tool_input?.command ?? '', config, prePush, context)[0] ?? []).join(' ');
  return text.length > 80 ? `${text.slice(0, 79)}…` : text || '(重い処理)';
}

async function main() {
  let input;
  try {
    input = JSON.parse(fs.readFileSync(0, 'utf8'));
  } catch {
    return;
  }
  const projectDir = process.env.CLAUDE_PROJECT_DIR || input.cwd;
  if (!projectDir) return;

  let config;
  try {
    config = loadConfig(projectDir);
  } catch (error) {
    output({ additionalContext: `${CONFIG_PATH} を読めないため、重い処理の見張りが効いていません: ${error.message}` });
    return;
  }
  const cwd = input.cwd || projectDir;
  const prePush = (dir) => hasPrePushHookAt(cwd, dir);
  const context = segmentContext(cwd, config);
  const tool = tabTool();
  if (tool && runsOutsideTab(input, config, prePush, context)) {
    output({ permissionDecision: 'deny', permissionDecisionReason: outsideTabReason(tool) });
    return;
  }
  if (!isHeavy(input, config, prePush, context)) return;

  const { ok, reason } = await admit({ session: input.agent_id ? `${input.session_id}:${input.agent_id}` : input.session_id, root: cwd, what: describe(input, config, prePush, context), toolName: input.tool_name, waitMs: testMillis('GUARD_HEAVY_WAIT_MS', HOOK_WAIT_MS) });
  if (!ok) output({ permissionDecision: 'deny', permissionDecisionReason: reason });
}

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}

// heavy-wait の mod が、止めた後に流し直してよいかを測り直すのに使う。
// 空き (測れなければ null) と、ほかのセッションの始める瞬間の鍵 (無ければ null) を JSON で1行出す。
async function ready(session) {
  const locks = loadLocks();
  const held = locks && tryLocks(() => locks.status('cpu', {}).lock);
  const idle = await cpuIdlePercent();
  process.stdout.write(`${JSON.stringify({ idle, heldBy: held && held.session !== session ? held : null })}\n`);
}

// hook が拾わない重い処理を始める前に、hook と同じ判断をする (heavy-task skill の手順)。
// 始めてよければ 0、待つなら理由を出して 1 で返す。
async function admitCommand() {
  const session = argValue('--session') ?? process.env.CLAUDE_CODE_SESSION_ID;
  const what = argValue('--what');
  if (!session || !what) {
    process.stderr.write('--what <何をするか> と、--session <自分を見分ける文字列> (Claude Code なら無くてよい) が要る\n');
    return 2;
  }
  const wait = argValue('--wait');
  const waitMs = wait !== undefined && /^\d+(?:\.\d+)?$/.test(wait) ? Number(wait) * 1000 : 0;
  const result = await admit({ session, root: process.cwd(), what, waitMs });
  const idle = result.idle == null ? '測れなかった' : `${result.idle.toFixed(1)}%`;
  process.stdout.write(result.ok ? `始めてよい (CPU の空き: ${idle})\n` : `${result.reason}\n`);
  return result.ok ? 0 : 1;
}

if (require.main === module && process.argv.includes('--ready')) {
  ready(argValue('--ready')).catch(() => {});
} else if (require.main === module && process.argv.includes('--admit')) {
  admitCommand().then(
    (code) => (process.exitCode = code),
    () => (process.exitCode = 0),
  );
} else if (require.main === module) {
  main().catch(() => {});
} else {
  module.exports = { commandSegments, hasPrePushHookAt, isHeavy, loadConfig, runsOutsideTab, outsideTabReason, segmentContext };
}
