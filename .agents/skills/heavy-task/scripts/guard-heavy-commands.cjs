#!/usr/bin/env node
// PreToolUse の hook。重い処理 (ビルド・テスト・push など) を始める前に、同じマシンのほかの重い処理と資源の様子を見る。
// ほかに重い処理が実行中でなく、資源も空いていれば、一覧 (heavy-jobs.cjs) に載せて通す。そうでなければ、材料
// (実行中の重い処理・同じマシンのセッション・CPU とメモリの空き) を添えて止め、始めるかをセッションに判断させる
// (heavy-task skill の SKILL.md「重ねるかを決める」)。セッションが始めると決めたら、見た一覧の印を付けて実行し直す。
// メモリが尽きかけているときだけは、判断にかかわらず止める。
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
// 通した処理は、始める前に一覧に載せる。タブで流すものは run-in-tab.mjs のタブの側が引き取り、終わるまで載せておく。

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const jobs = require('./heavy-jobs.cjs');

// ユーザーが強行を認めたときに、ツールの入力に含めて通すための印。
const FORCE_MARK = 'CLAUDE_FORCE_HEAVY=1';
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
    const viaTab = words[0] === 'node';
    for (const inner of commandSegments(sent, true)) segments.push(Object.assign(inner, { inPane: true, viaTab, sent }));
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

// 強行の印があっても重いとみなす（印は、判断と歯止めを飛ばすだけで、一覧には載せる）。
function isHeavy(input, config, prePush, context) {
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

// --- 始めるかの判断 ---

// セッションが一覧を見て始めると決めたときに付ける印。値は、そのとき見た一覧の id（無ければ none）。
// 見た後に増えた処理があれば、もう一度止めて材料を返す（2つのセッションが同じ一覧を見て、互いを知らずに始めないため）。
const SEEN_MARK = 'CLAUDE_HEAVY_SEEN';
const SEEN_PATTERN = new RegExp(`${SEEN_MARK}=[\\\\'"]*([\\w,-]+)`);

function seenOf(input) {
  const match = SEEN_PATTERN.exec(JSON.stringify(input.tool_input ?? {}));
  if (!match) return null;
  return match[1] === 'none' ? [] : match[1].split(',').filter(Boolean);
}

function seenHint(toolName, ids) {
  const value = ids.length > 0 ? ids.join(',') : 'none';
  if (toolName === undefined) return `--seen ${value} を付けて --admit を実行し直します。`;
  if (toolName === 'Workflow') return `script に // ${SEEN_MARK}=${value} の注釈を足して実行し直します。`;
  if (toolName === 'PowerShell') return `$env:${SEEN_MARK}='${value}'; を前に置いて実行し直します。`;
  return `コマンドの頭に ${SEEN_MARK}=${value} を付けて実行し直します。`;
}

function forceHint(toolName) {
  if (toolName === undefined) return '強行を認められたときだけ、--admit を通さずに流します。';
  return toolName === 'Workflow'
    ? `Workflow では、script に // ${FORCE_MARK} の注釈を足してください。`
    : `Bash ではコマンドの頭に ${FORCE_MARK} を付け、PowerShell では $env:${FORCE_MARK}; を前に置いてください。`;
}

// heavy-wait の mod（mod/hooks/register.ts）が、止めた理由の書き出しで見分けるので、書き出しの形は変えない。
const JUDGE_HEAD = '重い処理を始める前に判断が要るので、止めました';
const MEMORY_HEAD = 'メモリが尽きかけているため、重い処理を止めました';

function judgeReason({ toolName, why, ids, text }) {
  return [
    `${JUDGE_HEAD}（${why}）。`,
    text,
    '決め方は heavy-task skill の「重ねるかを決める」: 待つ・軽い形にする（テストを絞る・ワーカーを減らす）・先に軽い作業を進める・始める、のどれか。',
    `始めると決めたら、${seenHint(toolName, ids)}その後に増えた重い処理があれば、もう一度止めて材料を返します。`,
    'heavy-wait の mod があれば、実行中の処理が終わったときか空いたときに、材料を添えて通知するので、待つ間は軽い作業を進めてください。',
  ].join('\n');
}

function memoryReason({ toolName, text }) {
  return [
    `${MEMORY_HEAD}。どう判断しても、今は重ねません（実行中の処理まで、打ち切りやスワップで落ちるか止まるため）。`,
    text,
    'heavy-wait の mod があれば、メモリが戻ったときに通知するので、待つ間は軽い作業を進めてください。',
    `急ぐ事情があればユーザーに確かめ、強行を認められたときだけ ${FORCE_MARK} を含めて実行し直します。`,
    forceHint(toolName),
  ].join('\n');
}

// 判断を求める理由。others は実行中の重い処理。
function whyJudge(others, measured, added) {
  if (added) return `一覧を見た後に、ほかの重い処理が ${added} 件増えた`;
  if (others.length > 0) return `ほかの重い処理を ${others.length} 件実行中`;
  if (measured.idle !== null && measured.idle < jobs.CPU_IDLE_MIN) return `CPU の空きが ${measured.idle.toFixed(0)}% で、${jobs.CPU_IDLE_MIN}% を切っている`;
  return 'メモリの空きが少ない';
}

// 重い処理を始めてよいか決め、始めてよければ一覧に載せる。
// 返すのは { ok: true, job? } か { ok: false, reason }。session が無ければ一覧に載せず、資源だけで決める。
async function decide({ session, root, what, command, tab, foreground, ms, toolName, seen, force }) {
  const measured = await jobs.measure();
  const self = { session, terminal: process.env.HC_TERMINAL_ID || undefined };
  const text = (list) => jobs.materials({ jobs: list, measured, terms: jobs.terminals(), self: session, selfTerminal: self.terminal });
  if (measured.memory.critical && !force) return { ok: false, kind: 'memory', reason: memoryReason({ toolName, text: text(jobs.list()) }) };
  const mode = force ? 'force' : seen ? 'seen' : jobs.roomy(measured) ? 'quiet' : null;
  let admitted = null;
  if (mode && session) {
    try {
      admitted = jobs.admit({ mode, seen: seen ?? undefined, session, terminal: self.terminal, root, what, command, tab, foreground, ms });
    } catch {
      // 一覧を扱えないとき（ファイルを書けないなど）は、一覧を使わずに資源だけで決める (hook の不具合で作業を止めないため)。
      admitted = null;
    }
    if (admitted === null) return { ok: true };
    if (admitted.ok) return { ok: true, job: admitted.job };
  } else if (mode) {
    return { ok: true };
  }
  const others = admitted?.jobs ?? jobs.list() ?? [];
  const why = whyJudge(others, measured, seen && admitted ? admitted.added.length : 0);
  return { ok: false, kind: 'judge', reason: judgeReason({ toolName, why, ids: others.map((job) => job.id), text: text(others) }) };
}

// 鍵に書く「何をするか」と、タブへ渡したコマンド（run-in-tab.mjs が自分の予約を見つけるのに使う）。
function describe(input, config, prePush, context) {
  if (input.tool_name === 'Workflow') return { what: 'Workflow', tab: false };
  const segment = heavySegments(input.tool_input?.command ?? '', config, prePush, context)[0] ?? [];
  const text = segment.join(' ');
  return { what: text.length > 80 ? `${text.slice(0, 79)}…` : text || '(重い処理)', tab: Boolean(segment.viaTab), command: segment.viaTab ? segment.sent : undefined };
}

// run-in-tab.mjs の --heavy で、--admit で載せた一覧の id を渡していれば true。--admit で判断して載せてあるので、二重に載せない。
// id が、このセッションの --admit の載せたまだ始まっていない処理として一覧に生きていなければ（切れた・打ち間違い・ほかのセッションの id）、ふつうに判断する。
function admittedTab(input, session) {
  const command = input.tool_input?.command;
  if (typeof command !== 'string') return false;
  for (const words of commandSegments(command)) {
    if (words.inPane || !/(^|[\\/])node(\.exe)?$/.test(words[0]) || !/(^|[\\/])run-in-tab\.mjs$/.test(words[1] ?? '')) continue;
    const options = words.indexOf('--') < 0 ? words : words.slice(0, words.indexOf('--'));
    const at = options.findIndex((word) => word === '--heavy' || word.startsWith('--heavy='));
    const id = at < 0 ? undefined : words[at].startsWith('--heavy=') ? words[at].slice(8) : words[at + 1];
    if (!id || !session) continue;
    try {
      if ((jobs.list() ?? []).some((job) => job.id === id && !job.adopted && !job.tab && (job.session === session || session.startsWith(`${job.session}:`)))) return true;
    } catch {
      // 一覧を読めなければ、ふつうに判断する。
    }
  }
  return false;
}

// 始めるところとして一覧に載せておく長さ。タブで流すものはタブの側が引き取る（heavy-jobs.cjs の RESERVE_TAB_MS）。
// 前景で流すものは Bash の timeout まで（既定 2 分・上限 10 分）、後ろで流すものと Workflow は終わりが分からないので 30 分。
function reserveMs(input, tab) {
  if (tab) return 5 * 60 * 1000;
  if (input.tool_name === 'Workflow' || input.tool_input?.run_in_background) return 30 * 60 * 1000;
  const timeout = Number(input.tool_input?.timeout);
  return Math.min(Number.isFinite(timeout) && timeout > 0 ? timeout : 120_000, 600_000) + 30_000;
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
  const session = input.session_id ? (input.agent_id ? `${input.session_id}:${input.agent_id}` : input.session_id) : undefined;
  // タブへ渡すものだけが重いときに限る（同じ行のタブの外の重い処理は、ふつうに判断する）。
  if (admittedTab(input, session) && heavySegments(input.tool_input?.command ?? '', config, prePush, context).every((words) => words.inPane)) return;

  const force = JSON.stringify(input.tool_input ?? {}).includes(FORCE_MARK);
  const described = describe(input, config, prePush, context);
  const foreground = !described.tab && input.tool_name !== 'Workflow' && !input.tool_input?.run_in_background;
  const result = await decide({ session, root: cwd, ...described, foreground, ms: reserveMs(input, described.tab), toolName: input.tool_name, seen: seenOf(input), force });
  if (!result.ok) output({ permissionDecision: 'deny', permissionDecisionReason: result.reason });
}

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}

// heavy-wait の mod が、止めた後に判断し直す材料が出たかを見るのに使う。JSON を1行出す。
// ids は実行中の重い処理の id、roomy は資源が空いているか、critical はメモリが尽きかけているか、text は材料の文。
async function ready(session) {
  const measured = await jobs.measure();
  const list = jobs.list();
  const text = jobs.materials({ jobs: list, measured, terms: jobs.terminals(), self: session, selfTerminal: process.env.HC_TERMINAL_ID });
  process.stdout.write(`${JSON.stringify({ ids: (list ?? []).map((job) => job.id), roomy: jobs.roomy(measured), critical: measured.memory.critical, idle: measured.idle, text })}\n`);
}

// hook が拾わない重い処理を始める前に、hook と同じ判断をする (heavy-task skill の手順)。
// 始めてよければ一覧に載せて 0、判断が要るか止めたなら材料を出して 1 で返す。
async function admitCommand() {
  const session = argValue('--session') ?? process.env.CLAUDE_CODE_SESSION_ID;
  const what = argValue('--what');
  const minutesText = argValue('--minutes') ?? '60';
  const minutes = Number(minutesText);
  if (!session || !what || !(minutes > 0)) {
    process.stderr.write('--what <何をするか> と、--session <自分を見分ける文字列> (Claude Code なら無くてよい) が要る。--minutes は正の数\n');
    return 2;
  }
  const seenText = argValue('--seen');
  const seen = seenText === undefined ? null : seenText === 'none' ? [] : seenText.split(',').filter(Boolean);
  const result = await decide({ session, root: process.cwd(), what, ms: minutes * 60_000, seen });
  if (!result.ok) {
    process.stdout.write(`${result.reason}\n`);
    return 1;
  }
  const id = result.job?.id;
  process.stdout.write(id ? `始めてよい（一覧の id: ${id}）。run-in-tab.mjs で流すなら --heavy ${id} を付け、ほかの流し方なら終わったときに --done ${id} を実行する。\n` : '始めてよい（一覧には載せていない）。\n');
  return 0;
}

// 材料だけを出す。
async function statusCommand() {
  const session = argValue('--session') ?? process.env.CLAUDE_CODE_SESSION_ID;
  const measured = await jobs.measure();
  process.stdout.write(`${jobs.materials({ jobs: jobs.list(), measured, terms: jobs.terminals(), self: session, selfTerminal: process.env.HC_TERMINAL_ID })}\n`);
  return 0;
}

function doneCommand() {
  const id = argValue('--done');
  if (!id) return 2;
  process.stdout.write(jobs.end(id) ? `一覧から外した: ${id}\n` : `一覧に無かった: ${id}\n`);
  return 0;
}

const commands = { '--ready': () => ready(argValue('--ready')), '--admit': admitCommand, '--status': statusCommand, '--done': doneCommand };
const command = Object.keys(commands).find((name) => process.argv.includes(name));
if (require.main === module && command) {
  Promise.resolve(commands[command]()).then(
    (code) => (process.exitCode = code ?? 0),
    // 測れない・一覧を扱えないときは、止めずに始めてよいとする (--admit。hook と同じ)。
    () => (process.exitCode = 0),
  );
} else if (require.main === module) {
  main().catch(() => {});
} else {
  module.exports = { commandSegments, hasPrePushHookAt, isHeavy, loadConfig, runsOutsideTab, outsideTabReason, segmentContext, seenOf };
}
