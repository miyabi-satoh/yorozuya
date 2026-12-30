// コマンドの文字列から、重い処理を見つける。hook（guard-heavy-commands.cjs）と、列に並ぶ側（run-in-tab.mjs・heavy-queue.cjs）が使う。
//
// 何が重いかはプロジェクトによるので、プロジェクトの `.claude/heavy-commands.json` に書く。
// このファイルが無いプロジェクトでは、既定だけを見る (置き忘れたプロジェクトで何も止まらないのを避ける)。
//
//   {
//     "defaults": true,                        // 下の DEFAULT_HEAVY と pre-push のある git push も重いとみなす。書かなければ true
//     "heavy": ["just ci", "node e2e/run.mjs"], // コマンドの頭の語の並び。語の並びで書けないものは { "regex": "..." }
//     "light": ["cargo check"],                 // heavy や既定から外すもの
//     "resident": ["just serve"]                // 終わらずに動き続けるもの（開発サーバーなど）。列に並ばない。既定は、名前が dev のスクリプト
//   }
//
// コマンドの位置 (行頭、`;` `&` `|` `(` の後) に来たものだけを見る。引用の中身と heredoc の本文は、コミットメッセージや検索語なので見ない。
// 例外は、中身がコマンドだと分かるもの: 別の端末やほかのマシンへ送るもの (hc run・hc send・hc exec・herdr pane run・ssh・run-in-tab.mjs)、
// `bash -c '…'`、シェルのスクリプトのファイル (`bash x.sh`・`./x.sh`)、同じコマンドの heredoc で書いてすぐ流すスクリプト、設定に無い just のレシピ。

const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CONFIG_PATH = path.join('.claude', 'heavy-commands.json');

// パッケージマネージャーのオプション (`--filter web`・`-C dir`・`-r` など)。値を取るかは見分けず、後ろの語を取り違えたら正規表現の後戻りで読み直す。
const PM_OPTIONS = '(?: -\\S+(?: [^-\\s]\\S*)?)*';
// パッケージマネージャーとオプション。yarn の workspace・workspaces (foreach) を挟んだ形も含める。
const PM_PREFIX = `(?:(?:pnpm|npm|yarn|bun)${PM_OPTIONS}|yarn workspace \\S+|yarn workspaces(?: foreach)?${PM_OPTIONS})`;

// 道具を直に呼ぶ形の、道具の名前の前までと、その道具。
const TOOL_PREFIX = `(?:(?:npx|pnpx|bunx|bun x)${PM_OPTIONS}|${PM_PREFIX}(?: (?:exec|dlx)${PM_OPTIONS})?)(?: --)?`;
const TEST_TOOLS = '(?:playwright|vitest|jest|svelte-check|vite)';

// ADR: package.json の重いスクリプトによくある名前 (test:e2e・verify:merge・check・lint・dev など) と、テストやビルドの道具を直に呼ぶ形は、既定で拾う。
// プロジェクトの heavy-commands.json を置き忘れても、それらが見張りを素通りしないため (2026-12-11 に、素通りした処理がメモリ不足で打ち切られた)。
const DEFAULT_HEAVY = [
  ...['b', 'build', 't', 'test', 'c', 'check', 'clippy', 'r', 'run', 'install'].map((sub) => `cargo ${sub}`),
  // `pnpm install`・`pnpm --filter web add zod`・`pnpm -r install`・`npm --prefix web ci` など。オプションはスクリプトの既定と同じく挟んでよい。
  { regex: `^${PM_PREFIX} (?:install|i|ci|add)(?=\\s|$)` },
  // `pnpm test`・`npm t`・`npm run test:e2e`・`pnpm --filter web run build:web`・`yarn workspace web verify:merge` など。
  { regex: `^${PM_PREFIX}(?: run(?:-script)?${PM_OPTIONS})? (?:t|build|test|e2e|verify|check|lint|dev)(?:[:._-][\\w:.-]*)?(?=\\s|$)` },
  // `npx playwright test`・`pnpm exec vitest run`・`pnpm dlx svelte-check`・`pnpm vitest` など。
  { regex: `^${TOOL_PREFIX} ${TEST_TOOLS}(?=\\s|$)` },
  // VM を起動する流し手（vm-checks skill）。exec・put・screenshot などは、動いている VM に触るだけなので入れない。
  { regex: '^(?:bash |sh |pwsh(?: -\\S+)* |powershell(?: -\\S+)* )?\\S*vm-checks/scripts/(?:linux|macos|windows)/vm\\.(?:sh|ps1) (?:run|create|update|stage|setup|start|variant|warm)(?=\\s|$)' },
  'go build',
  'go test',
  // `docker build`・`docker buildx build`・`docker compose -f x.yml build`・`docker-compose --profile p up` など。オプションを挟んでよい。
  { regex: `^(?:docker${PM_OPTIONS} (?:compose${PM_OPTIONS} (?:build|up)|build|(?:image|builder) build|buildx${PM_OPTIONS} (?:build|bake))|docker-compose${PM_OPTIONS} (?:build|up))(?=\\s|$)` },
];

// heredoc・here-string の本文と引用の中身を空にする。
// quoted を渡すと、空にした引用の中身を、出てきた順に足す。bodies を渡すと、heredoc の本文を { line, body } で足す（line は開始の行）。
function stripLiterals(command, quoted = [], bodies = []) {
  const lines = command.replace(/@(['"])\r?\n[\s\S]*?\r?\n\1@/g, "''").split('\n');
  const kept = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    kept.push(line);
    // 開始の行は残し、次の行から終わりの語の行までを飛ばす。
    for (const match of line.matchAll(/(?<!<)<<-?\s*(['"]?)(\w+)\1/g)) {
      const body = [];
      while (i + 1 < lines.length && lines[i + 1].trim() !== match[2]) body.push(lines[++i]);
      i++;
      bodies.push({ line, body: body.join('\n') });
    }
  }
  // 引用は左から順に読み、中身を空にする (二重引用符の中の ' などを取り違えないため)。
  let out = '';
  const text = kept.join('\n').replace(/\\\r?\n/g, ' ');
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '#' && (i === 0 || /[\s;&|()]/.test(text[i - 1]))) {
      // コメントは行の終わりまで飛ばす。中のアポストロフィ（don't など）を引用の始まりと読むと、後ろの行を見落とすため。
      while (i + 1 < text.length && text[i + 1] !== '\n') i++;
    } else if (c === '\\' && (text[i + 1] === "'" || text[i + 1] === '"')) {
      // 引用の外の \' は、引用の始まりではない。
      out += '\\_';
      i++;
    } else if (c === "'" || c === '"') {
      let content = '';
      let j = i;
      for (;;) {
        const from = j + 1;
        j = from;
        while (j < text.length && text[j] !== c) j += c === '"' && text[j] === '\\' ? 2 : 1;
        content += c === '"' ? text.slice(from, j).replace(/\\(["\\$`])/g, '$1') : text.slice(from, j);
        // '…'\''…' は、' を含む1つの引用。
        if (c !== "'" || text.slice(j + 1, j + 4) !== "\\''") break;
        content += "'";
        j += 3;
      }
      quoted.push(content);
      out += c + c;
      i = j;
    } else {
      out += c;
    }
  }
  return out;
}

// コマンドの頭に来ても、それ自体はコマンドの名前ではない語。
const WRAPPERS = new Set(['time', 'env', 'nohup', 'exec', 'command', 'if', 'elif', 'while', 'until', 'then', 'do', 'else', '{', '!']);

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

// 値を次の語に取る、git の大域オプション。
const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree']);

// `git -C <path> push` のように、push の前のオプションを飛ばす。push なら、-C の先 (無ければ '') を返す。
function gitPushDir(words) {
  if (words[0] !== 'git') return null;
  let dir = '';
  for (let i = 1; i < words.length; i++) {
    if (words[i] === 'push') return dir;
    if (!words[i].startsWith('-')) return null;
    if (words[i] === '-C') dir = words[i + 1] ?? '';
    if (GIT_VALUE_OPTIONS.has(words[i])) i++;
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

// FIX: Git Bash の `/c/...` は、Windows の node では `C:\c\...` と解決されるので、ドライブの形に直す。
function fromGitBashPath(value) {
  return process.platform === 'win32' && typeof value === 'string' ? value.replace(/^\/([a-zA-Z])(\/|$)/, '$1:/') : value;
}

// cwd から見た dir (git -C の先。空なら cwd) のリポジトリに pre-push のフックがあるか。
function hasPrePushHookAt(cwd, dir) {
  return hasPrePushHook(path.resolve(cwd, fromGitBashPath(dir)));
}

function resolveDir(cwd, dir) {
  if (!cwd || !dir || /['"$`]/.test(dir) || dir === '-') return null;
  if (dir === '~' || dir.startsWith('~/')) dir = os.homedir() + dir.slice(1);
  return path.resolve(cwd, fromGitBashPath(dir));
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

// git の大域オプションを除き、設定の語と照合できる形と実行先を返す。
function gitCommand(words, cwd) {
  if (words[0] !== 'git') return { words, cwd };
  let i = 1;
  while (words[i]?.startsWith('-')) {
    const option = words[i++];
    if (GIT_VALUE_OPTIONS.has(option)) {
      const value = words[i++];
      if (option === '-C') cwd = resolveDir(cwd, value);
    }
  }
  return { words: ['git', ...words.slice(i)], cwd };
}

// --- 送り先と中身 ---

const baseName = (word) => (word ?? '').replace(/^.*[\\/]/, '').replace(/\.exe$/i, '');
const PLACEHOLDER = /''|""/g;
// 語の全体が、空にした引用1つか。
const isPlaceholder = (word) => /^(?:''|"")$/.test(word ?? '');

// 引用を空にした文の一部を、中身に戻す。引用1つだけならその中身（シェルの行）、ほかの語と並ぶなら引用したまま戻す。
function restore(text, quotes) {
  // 後ろに付いたファイルへの出力（'…' > log）は、送る文ではない。
  text = text.replace(/(?:\d+|\*)?(?:>>?|<)\s*\S+/g, ' ');
  if (isPlaceholder(text.trim())) return quotes[0] ?? '';
  let next = 0;
  return text.replace(PLACEHOLDER, () => `"${(quotes[next++] ?? '').replace(/(["\\$`])/g, '\\$1')}"`);
}

// 区切りの中の語。matchAll の形で返す（語の位置も使うため）。
const tokensOf = (segment) => [...segment.matchAll(/\S+/g)];

// 区切りの中の、n 番目の語より後ろ（値を取るオプションを飛ばした後）を中身に戻して返す。options は飛ばしたオプション。
function tail(segment, quotes, from, valueOptions) {
  const tokens = tokensOf(segment);
  const options = {};
  let i = from;
  while (tokens[i]?.[0].startsWith('-')) {
    const word = tokens[i][0];
    i++;
    if (word === '--') break;
    const [name, value] = word.split('=');
    if (value !== undefined) options[name] = value;
    else if (valueOptions.test(word)) options[word] = tokens[i++]?.[0];
    else options[word] = true;
  }
  const start = tokens[i]?.index ?? segment.length;
  const quoteAt = (index) => quotes.slice((segment.slice(0, index).match(PLACEHOLDER) ?? []).length);
  for (const [name, value] of Object.entries(options)) {
    if (isPlaceholder(value)) options[name] = quoteAt(segment.search(new RegExp(`${name}(?:=|\\s+)`)) + name.length)[0];
  }
  return { options, text: restore(segment.slice(start), quoteAt(start)), one: restore(tokens[i]?.[0] ?? '', quoteAt(start)), first: tokens[i]?.[0], after: (n) => {
    const at = tokens[i + n]?.index ?? segment.length;
    return restore(segment.slice(at), quoteAt(at));
  } };
}

const HC_VALUES = /^--(?:on|name|cwd|label|parent|timeout|if)$/;
const SSH_VALUES = /^-[BbcDEeFIiJLlmOoPpQRSWw]$/;
const LOCAL_HOST = /(?:^|@)(?:127\.0\.0\.1|localhost|::1)$/;
const SHELLS = new Set(['bash', 'zsh', 'sh', 'dash', 'pwsh', 'powershell']);
const SCRIPT_MAX_BYTES = 256 * 1024;

// 中身がコマンドだと分かる区切りなら、その中身と、送り先 (via) を返す。
//   via: tab（run-in-tab.mjs。列に並ぶ）・queue（heavy-queue.cjs run。列に並ぶ）・pane（別の端末へ直に送る）・remote（ほかのマシンへ直に送る）
//   via が無ければ、その場で流れる（bash -c など）。
function innerOf(words, segment, quotes, cwd) {
  const offset = tokensOf(segment).findIndex((m) => m[0] === words[0]);
  const tool = baseName(words[0]);
  // --cwd を渡していれば、そのフォルダー。
  const cwdFrom = (options) => (options['--cwd'] ? resolveDir(cwd ?? '/', options['--cwd']) : cwd);
  if (tool === 'node') {
    const script = isPlaceholder(words[1]) ? quotes[0] : words[1];
    if (/(^|[\\/])run-in-tab\.mjs$/.test(script ?? '')) {
      const { options, text } = tail(segment, quotes, offset + 2, /^--(?:label|cwd|dir|tail|attach|expect)$/);
      const dash = tokensOf(segment).findIndex(([word]) => word === '--');
      return options['--attach'] ? null : { text: dash < 0 ? text : tail(segment, quotes, dash, /^$/).text, via: 'tab', cwd: cwdFrom(options), expect: options['--expect'] };
    }
    if (/(^|[\\/])heavy-queue\.cjs$/.test(script ?? '') && words[2] === 'run') {
      const { options, text } = tail(segment, quotes, offset + 3, /^--(?:label|expect)$/);
      return { text, via: 'queue', cwd, expect: options['--expect'] };
    }
    return null;
  }
  if (tool === 'herdr' && words[1] === 'pane' && words[2] === 'run') return { text: tail(segment, quotes, offset + 3, /^$/).after(1), via: 'pane', cwd: null };
  if (tool === 'hc' && ['run', 'send', 'exec'].includes(words[1])) {
    const { options, text, after } = tail(segment, quotes, offset + 2, HC_VALUES);
    if (words[1] === 'send') return { text: after(1), via: 'pane', cwd: null };
    if (options['--on']) return { text, via: 'remote', cwd: null };
    return { text, via: words[1] === 'run' ? 'pane' : undefined, cwd: cwdFrom(options) };
  }
  if (tool === 'ssh') {
    const { first, after } = tail(segment, quotes, offset + 1, SSH_VALUES);
    // 手元の VM の中で流すものは、VM の起動が列に並んでいる。
    return first && !LOCAL_HOST.test(first) ? { text: after(1), via: 'remote', cwd: null } : null;
  }
  if (SHELLS.has(tool)) {
    // sh の -n は、構文を調べるだけで流さない。
    const options = words.slice(1, words.findIndex((word, i) => i > 0 && !/^[-+]/.test(word)) >>> 0);
    if (!/^(?:pwsh|powershell)$/.test(tool) && options.some((word) => /^-[A-Za-z]*n[A-Za-z]*$/.test(word))) return null;
    const at = words.findIndex((word, i) => i > 0 && (/^-[a-z]*c$/.test(word) || /^-Command$/i.test(word)));
    if (at > 0) {
      const { text, one } = tail(segment, quotes, offset + at + 1, /^$/);
      // 流れるのは、sh では -c の次の語だけ（その後ろは中の $0・$1 に入る）、PowerShell では後ろの全部。
      return { text: /^(?:pwsh|powershell)$/.test(tool) ? text : one, cwd };
    }
    const fileAt = words.findIndex((word, i) => i > 0 && !word.startsWith('-'));
    return fileAt > 0 ? { script: words[fileAt], quotes, cwd } : null;
  }
  if (/[\\/]/.test(words[0]) && /\.(?:sh|bash|zsh)$/.test(words[0])) return { script: words[0], quotes, cwd };
  return null;
}

// 流すシェルのスクリプトの中身。同じコマンドの heredoc で書いたもの（まだファイルが無い・古いことがある）を先に見る。読めなければ ''。
function scriptText({ script, quotes, cwd }, bodies) {
  const name = isPlaceholder(script) ? quotes[0] : script;
  if (!name) return '';
  const written = bodies.filter(({ line }) => line.replace(/["']/g, '').split(/\s+|>+/).some((word) => word && baseName(word) === baseName(name)));
  if (written.length > 0) return written.map(({ body }) => body).join('\n');
  const file = resolveDir(cwd ?? (path.isAbsolute(name) || name.startsWith('~') ? '/' : null), name);
  if (!file) return '';
  try {
    const stat = fs.statSync(file);
    return stat.isFile() && stat.size <= SCRIPT_MAX_BYTES ? fs.readFileSync(file, 'utf8') : '';
  } catch {
    return '';
  }
}

// 計算の (( … )) を、中の引用の数だけを残して除く。中の $(wc -l < x) のような括弧も、対応を数えて一緒に除く。
function dropArithmetic(text) {
  for (let from; (from = text.search(/\$?\(\(/)) >= 0; ) {
    let end = text.indexOf('(', from);
    for (let depth = 0; end < text.length; end++) {
      if (text[end] === '(') depth++;
      else if (text[end] === ')' && --depth === 0) break;
    }
    text = `${text.slice(0, from)} ${(text.slice(from, end + 1).match(PLACEHOLDER) ?? []).join(' ')} ${text.slice(end + 1)}`;
  }
  return text;
}

// 引用と heredoc の中身を空にし、コマンドの区切りではない & や括弧（2>&1・&>・[[ … ]]・(( … )) の中）を除く。
function plainText(command, quoted, bodies) {
  return dropArithmetic(stripLiterals(command, quoted, bodies))
    .replace(/(?:\d+|\*)?[<>]&(?:\d+|-)/g, ' ')
    .replace(/&>/g, '>')
    .replace(/\[\[ .*? \]\]/g, (test) => test.replace(/[;&|()]/g, ' '));
}

const MAX_DEPTH = 4;

// 列に並ぶ形で流す経路（via）。
const QUEUED = new Set(['tab', 'queue']);

// 重い処理を流す別の端末の道具。hc を一番先に見る（hc の端末は core を起動した環境の HERDR_ENV=1 を引き継ぐことがある。
// restart-sessions の scripts/lib/mux.mjs と同じ見分け方）。
function tabTool() {
  if (process.env.HC_TERMINAL_ID) return 'hc';
  if (process.env.HERDR_ENV === '1') return 'Herdr';
  return null;
}

// コマンドの位置ごとに { words, via, cwd, moved, wrapper } を返す。cwd はそのコマンドが流れるフォルダー（分からなければ null）、
// moved は cd などで場所が変わったか、wrapper は中身（content）を続けて返したもの（bash x.sh など）か、outer は自分を中身に持つもの。
// wrapper のものには、中身がファイルから読んだスクリプトか（script）と中身（content）、列に並ぶ形ならそこへ渡すもの（sent）も付く。
function commandSegments(command, { cwd = null, via, depth = 0, moved = false, outer = null } = {}) {
  const quoted = [];
  const bodies = [];
  const segments = [];
  const text = plainText(command, quoted, bodies);
  // 区切りに分けると、サブシェル（`( … )`）の中か外かが分からなくなる。中の cd は外に効かないので、括弧がある
  // コマンドでは cd の先をたどらず、分からないものにする（cd の後の push は重いとみなす）。popd も戻り先を追わない。
  let plain = text;
  for (let before; before !== plain; ) [before, plain] = [plain, plain.replace(/\$\([^()]*\)/g, '')];
  const scoped = !/[()]/.test(plain);
  let seen = 0;
  for (const segment of text.split(/[;&|()\n]/)) {
    const quotes = quoted.slice(seen, (seen += (segment.match(PLACEHOLDER) ?? []).length));
    const words = commandWords(segment);
    if (words.length === 0 || words[0] === '}') continue;
    if (['cd', 'pushd', 'popd', 'Set-Location'].includes(words[0])) {
      moved = true;
      const args = words.slice(1).filter((word) => !['-P', '-L', '--'].includes(word));
      const dir = isPlaceholder(args[0]) ? quotes[0] : args[0];
      cwd = cwd && scoped && words[0] !== 'popd' ? (args.length === 0 ? os.homedir() : args.length === 1 ? resolveDir(cwd, dir) : null) : null;
    }
    const found = { words, via, cwd, moved, outer, wrapper: false };
    segments.push(found);
    if (depth >= MAX_DEPTH) continue;
    const inner = innerOf(words, segment, quotes, cwd);
    if (!inner) continue;
    const content = inner.script === undefined ? inner.text : scriptText(inner, bodies);
    if (!content) continue;
    found.wrapper = true;
    found.script = inner.script !== undefined;
    found.content = content;
    // 列に並ぶ側が受け取るコマンドの全体（hook が、並んだら待つかを同じ読み方で見る）。
    if (QUEUED.has(inner.via)) found.sent = { command: content, cwd: inner.cwd, expectMinutes: Number(inner.expect) || undefined };
    segments.push(...commandSegments(content, { cwd: inner.cwd, via: inner.via ?? via, depth: depth + 1, moved: moved || inner.via === 'pane', outer: found }));
  }
  return segments;
}

// 終了コードが 0 なら、中の処理がどれもうまく終わったと言えるか。&& のほかでつなぐ・! で反転すると、失敗が終了コードに出ない。
// bash -c の中身も見る。スクリプトのファイルは、ほかの道具と同じく、失敗を終了コードで返すものとして扱う。
function exitTells(command, cwd = null) {
  const tells = (text) => !/[;|\n]|(?<!&)&(?!&)|(?:^|[&({])\s*!\s/.test(plainText(text).trim());
  return tells(command) && commandSegments(command, { cwd }).every(({ content, script }) => content === undefined || script || tells(content));
}

// --- 設定 ---

// 当てはまれば、当てはまった所の文字列（処理の種類の名前に使う）、当てはまらなければ null を返す関数にする。
function toMatcher(spec) {
  if (typeof spec === 'string' && spec.trim()) {
    const prefix = spec.trim().split(/\s+/);
    return (words) => (prefix.every((word, i) => words[i] === word) ? prefix.join(' ') : null);
  }
  if (spec && typeof spec.regex === 'string' && spec.regex) {
    const regex = new RegExp(spec.regex);
    return (words) => {
      const match = regex.exec(words.join(' '));
      return match ? match[0].trim() || words.slice(0, 2).join(' ') : null;
    };
  }
  throw new Error(`読めない指定: ${JSON.stringify(spec)}`);
}

// toMatcher の関数のどれかに当てはまるか。
const matchesAny = (matchers, words) => matchers.some((match) => match(words) !== null);

// 終わらずに動き続けるもの（開発サーバー）。別のタブで流すが、列には並ばない。
// ADR: 始めのビルドの間も並ばせない。人が見るために開くもので、大きい処理が終わるのを待つと、その間ずっと見られないため。
// dev:build のように続く名前は、終わるものも多いので入れない。
const DEFAULT_RESIDENT = [{ regex: `^${PM_PREFIX}(?: run(?:-script)?${PM_OPTIONS})? dev(?=\\s|$)` }, { regex: '^just dev(?=\\s|$)' }];

function specList(raw, key) {
  const value = raw[key] ?? [];
  if (!Array.isArray(value)) throw new Error(`${key} は配列で書く`);
  return value.map(toMatcher);
}

const defaultConfig = () => ({ defaults: true, heavy: DEFAULT_HEAVY.map(toMatcher), light: [], resident: DEFAULT_RESIDENT.map(toMatcher) });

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
  const base = defaults ? defaultConfig() : { heavy: [], resident: [] };
  return { defaults, heavy: [...base.heavy, ...specList(raw, 'heavy')], light: specList(raw, 'light'), resident: [...base.resident, ...specList(raw, 'resident')] };
}

function repoRoot(dir) {
  const ancestor = existingDir(dir);
  if (!ancestor) return null;
  const result = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: ancestor, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 });
  return result.status === 0 ? result.stdout.trim() || null : null;
}

// 流れる場所ごとの設定を引く。cwd はセッションの場所で、そこではセッションの設定を使う。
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
        const root = repoRoot(dir);
        config = root ? loadConfig(root) : existingDir(dir) ? defaultConfig() : sessionConfig;
      } catch {
        // 先のリポジトリの設定が読めなければ、セッションの設定（light を含む）でなく既定だけで見る。先の重い push を、元の light で通さないため。
        config = defaultConfig();
      }
      cache.set(dir, config);
      return config;
    },
    prePush(dir) {
      return hasPrePushHook(existingDir(dir));
    },
  };
}

// --- 重い処理 ---

// 設定に無い just のレシピは、流れるコマンド（依存するレシピを含む）を just に出させて見る。設定への書き忘れで素通りしないように。
// --dry-run は、レシピを流さずにコマンドを標準エラーへ出す。
function justCommands(words, cwd) {
  const args = withoutOutput(words).slice(1);
  if (words[0] !== 'just' || !cwd || !args[0] || args[0].startsWith('-')) return '';
  const result = spawnSync('just', ['--dry-run', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 2000 });
  return result.status === 0 ? result.stderr : '';
}

const isVm = (words) => /(?:^|[\\/])vm\.(?:sh|ps1)(?:\s|$)|^just \S*-vm(?:\s|$)/.test(words.join(' '));

// 版・使い方・テストの一覧を出すだけで、仕事をしない形。値を取る --version（cargo install x --version 1.2）は仕事をするので、最後の語のときだけ版とみなす。
// --help・--version は、自分で読んで終わると分かっている道具だけで見る。スクリプト・レシピ・作ったプログラム（pnpm test・just・cargo run・docker run）は、引数を見ずに仕事をしうるため。
// 道具の名前より前に run がある形（pnpm -r run vite）は、道具でなく、同じ名前のスクリプトを流す。
const SCRIPT_RUN = `(?:(?!${TEST_TOOLS} )\\S+ )+run(?:-script)? `;
const READS_OWN_FLAGS = new RegExp(`^(?:cargo (?!\\+|(?:r|run)(?=\\s|$))|go (?:build|test) |docker(?!.* (?:run|exec) )|git push |(?!${SCRIPT_RUN})(?:${TOOL_PREFIX} )?${TEST_TOOLS} )`);
function isInfo(words) {
  const line = withoutOutput(words).join(' ').replace(/ -- .*$/, '');
  return (/ --(?:help(?=\s|$)|version$)/.test(line) && READS_OWN_FLAGS.test(line)) || /(?:^|\s)playwright test(?=\s).* --list(?=\s|$)/.test(line);
}

// 仕事をデーモンにさせ、CPU が自分の子孫に出ないもの。up は、開いたまま見るのに使うことが多いので入れない（CPU で見る）。
const isOutside = (words) => /^docker(?:-compose)?(?=\s)(?!.*\sup(?:\s|$))/.test(words.join(' '));

// 自分か、自分を中身に持つもの（bash x.sh など）が、設定の kind（light・resident）に当てはまるか。
function isListed(kind, segment, context, config) {
  for (let at = segment; at; at = at.outer) {
    const git = gitCommand(at.words, at.cwd);
    const matchers = (context ? context.configAt(git.cwd) : config)[kind];
    if (matchesAny(matchers, git.words)) return true;
  }
  return false;
}

// コマンドの中の重い処理を { key, words, via, cwd, vm } で返す。key は、設定か既定に当てはまった所（処理の種類の名前）。
// context が無い呼び出しは、相対パスのまま prePush に渡す。
function heavySegments(command, config, prePush, context) {
  const found = [];
  for (const segment of commandSegments(command, { cwd: context?.cwd ?? null })) {
    const git = gitCommand(segment.words, segment.cwd);
    const current = context ? context.configAt(git.cwd) : config;
    const first = (matchers) => matchers.reduce((key, match) => key ?? match(git.words), null);
    if (isListed('light', segment, context, config) || isInfo(git.words)) continue;
    let key = first(current.resident) ?? first(current.heavy);
    if (key === null && current.defaults) {
      const pushDir = gitPushDir(segment.words);
      if (pushDir !== null && pushIsHeavy(segment, git.cwd, pushDir, prePush, context)) key = 'git push';
    }
    if (key === null && segment.via !== 'remote' && context) {
      const recipe = justCommands(segment.words, segment.cwd);
      if (recipe && heavyInRecipe(recipe, current)) key = segment.words.slice(0, 2).join(' ');
    }
    if (key !== null) found.push({ ...segment, key, vm: isVm(segment.words) });
  }
  return found;
}

function pushIsHeavy(segment, cwd, pushDir, prePush, context) {
  // ほかのマシンのリポジトリの pre-push は、ここからは分からない。
  if (segment.via === 'remote') return false;
  if (context) return cwd ? context.prePush(cwd) : true;
  if (segment.moved || /['"$`]/.test(pushDir) || pushDir === '-') return true;
  return prePush(pushDir);
}

function heavyInRecipe(recipe, config) {
  return commandSegments(recipe).some(({ words }) => !matchesAny(config.light, words) && matchesAny([...config.resident, ...config.heavy], words));
}

// CPU もメモリもほとんど使わない道具。run-in-tab.mjs で流しても、これだけなら列に並ばない。
// claude・codex は、待つのがほとんどで、中で流す重い処理は、その中の hook と列が見る。
const LIGHT_TOOLS = new Set(
  ('sleep echo printf true false : source . lsof cd pushd popd export set unset test [ [[ exit return read wait trap local cat tail head grep rg sed awk sort uniq wc ls cp mv rm mkdir touch ln chmod date tee jq cmp diff ' +
    'for while until if elif fi done esac case in break continue shift function kill pgrep ps which basename dirname mktemp pwd id whoami hostname uname df du stat git gh curl ssh scp hc herdr codex claude Start-Sleep Write-Output').split(' '),
);

// 出力先を除いた語の並び。出力先は、処理の名前と種類に入れない。
const withoutOutput = (words) => words.join(' ').replace(/(?:(?:^|\s)(?:\d|&))?>>?\s*\S+/g, ' ').split(' ').filter(Boolean);

// すぐ終わり、付いていても処理の長さが変わらないもの。待つもの（sleep・gh run watch・git fetch など）と、後のビルドを長くするもの（git clean など）は入れない。
const QUICK = /^(?:(?:cd|pushd|popd|echo|printf|true|:|test|\[|export|pwd|date|ls|cat|head|tail|grep|wc)(?=\s|$)|git (?:add|branch|checkout|commit|diff|log|rev-parse|show|status|switch)(?=\s|$)|gh pr (?:create|edit|view|list|comment)(?=\s|$))/;

// 書き方が違っても長さが同じくらいになる処理をまとめる、処理の種類。[{ command, cwd }] で返し（cwd の無いものは環境変数）、まとめられなければ null。
// 除くのは、ブランチや worktree が変わるたびに変わる所（push の送り先とオプション・すぐ終わるもの・絶対パスを渡す *_DIR の環境変数）だけ。
// ADR: push のほかは、&& でつないだ素直なコマンドだけをまとめる。引用・$( )・heredoc・スクリプトの中身はここから見えず、絞ったテストの長さで
// 全体のテストを短いとみなしうるため。
function kindOf(command, segments) {
  const plain = plainText(command).trim();
  const parts = [...plain.matchAll(/(?<=^|[\s;&|(])([A-Za-z_]\w*)=(\S*)/g)]
    .filter(([, name, value]) => !(name.endsWith('_DIR') && /^(?:[\\/~]|[A-Za-z]:)/.test(value)))
    .map(([text]) => ({ command: text }));
  let onlyPush = true;
  for (const segment of segments) {
    const push = gitPushDir(segment.words) !== null;
    const { words, cwd } = gitCommand(segment.words, segment.cwd);
    const text = withoutOutput(words).join(' ');
    if (!push && (text === '' || QUICK.test(text))) continue;
    if (!cwd || segment.wrapper) return null;
    onlyPush &&= push;
    parts.push({ command: push ? 'git push' : text, cwd });
  }
  if (!parts.some(({ cwd }) => cwd) || parts.some(({ command: text }) => /''|""|\$/.test(text))) return null;
  return onlyPush || !/[;|\n()<`$]/.test(plain) ? parts : null;
}

// 列に並ぶ側が使う。cwd で流すコマンドを { queue, resident, vm, outside, keys, kind, steps } にする。
//   queue: 列に並ぶか。重いと分かるものと、軽いと言い切れないもの（run-in-tab.mjs へ渡した、設定にも既定にも無いスクリプトなど）は並ぶ。
//     開発サーバーだけなら並ばない。前後にビルドやテストがあれば、その分のために並ぶ。
//   resident: 終わらずに動き続けるものか。最後に流れる処理（軽いものを除く）が開発サーバーなら、止めるまで終わらない。前に別の処理があっても同じで、
//     後ろに別の処理があれば（サーバーを裏で動かして流すテストなど）、それが終わるのを待つ。
//   outside: 仕事をデーモンにさせるもの（docker）を含むか。
//   keys: 処理の種類の名前。
//   kind: 長さを見積もるときの、処理の種類（kindOf）。
//   steps: 流れる処理のうち、軽いと分かるもの以外を、流れる順に { key, command, cwd } で。
//     スクリプトの中で流れるものは、中身でなく、外側のスクリプト1つにする。スクリプトは後で消えたり変わったりするので、中身で名前を付けると、同じ処理が時期によって別の名前になる。
function classify(command, cwd, extraLight = []) {
  let config;
  try {
    config = loadConfig(repoRoot(cwd) ?? cwd);
  } catch {
    config = defaultConfig();
  }
  const light = extraLight.flatMap((spec) => {
    try {
      return [toMatcher(spec)];
    } catch {
      return []; // 読めない指定は無いものとし、列に並ばせる側に倒す。
    }
  });
  const context = segmentContext(cwd, config);
  const lightHere = (segment) => matchesAny(light, segment.words) || isListed('light', segment, context, config);
  const heavy = heavySegments(command, config, undefined, context).filter((segment) => !lightHere(segment));
  const known = new Map(heavy.map(({ words, key }) => [words.join(' '), key]));
  const keyOf = ({ words }) => known.get(words.join(' '));
  const isKnown = ({ words }) => known.has(words.join(' '));
  const segments = commandSegments(command, { cwd });
  const working = segments.filter(
    (segment) => !segment.wrapper && !lightHere(segment) && (isKnown(segment) || !LIGHT_TOOLS.has(baseName(segment.words[0]))),
  );
  const unknown = working.filter((segment) => !isKnown(segment));
  const queued = [...heavy, ...unknown];
  const last = working.at(-1) ?? heavy.at(-1);
  const residentHere = (segment) => isListed('resident', segment, context, config);
  const nameOf = (words) => withoutOutput(words).filter((word) => !word.startsWith('-')).slice(0, 2).map(baseName).join(' ');
  const named = heavy.length > 0 ? heavy.map(({ key }) => key) : unknown.map(({ words }) => nameOf(words));
  const short = (key) => key.split(' ').map((word) => (/[\\/]/.test(word) ? baseName(word) : word)).join(' ');
  const inHeavy = ({ outer }) => Boolean(outer) && (isKnown(outer) || inHeavy(outer));
  const scriptOf = (segment) => {
    let top = segment;
    for (let at = segment.outer; at; at = at.outer) if (at.script) top = at;
    return top;
  };
  const inQueue = (segment) => isKnown(segment) || unknown.includes(segment);
  // `> log` だけの区切りは、流れるコマンドが無い。
  const steps = [...new Set(segments.filter((segment) => inQueue(segment) && !inHeavy(segment)).map(scriptOf))].filter(({ words }) => withoutOutput(words).length > 0);
  return {
    queue: queued.some((segment) => !residentHere(segment)),
    resident: Boolean(last && residentHere(last)),
    vm: queued.some(({ words, vm }) => vm || isVm(words)),
    outside: queued.some(({ words }) => isOutside(words)),
    keys: [...new Set(named.map(short))],
    kind: kindOf(command, segments),
    steps: steps.map((step) => ({ key: short(keyOf(step) ?? nameOf(step.words)), command: withoutOutput(step.words).join(' '), cwd: gitCommand(step.words, step.cwd).cwd })),
  };
}

module.exports = { CONFIG_PATH, QUEUED, classify, commandSegments, exitTells, fromGitBashPath, hasPrePushHookAt, heavySegments, isPlaceholder, loadConfig, repoRoot, segmentContext, tabTool };
