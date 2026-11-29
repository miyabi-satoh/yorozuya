// 終わる前の確かめ（exit-self.md「終わる前の確かめ」）。作業したセッションとは別の、読み取りだけの確かめ役に、
// 依頼が済んだか・やり残しが無いかを、会話ログと成果物から条件ごとに判定させる。exit-self-hc.mjs が使う。
// 判定は確かめ役（Codex、落ちたら claude -p）がし、このファイルは材料を集めて渡し、返った判定を機械的にまとめるだけ。
// 確かめ役は止める側にだけ効く（済んでいない・根拠が無いと返せば閉じない）。読み違えても、閉じるのが遅れるだけで後戻りできない操作には進まない。
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL = path.resolve(HERE, '..', '..');
const TEMPLATE = path.join(SKILL, 'scripts', 'exit-check-prompt.md');
const EXTRACT = path.join(SKILL, 'scripts', 'extract-transcript.mjs');

// Bash ツールの上限（10分）に収める。全体を9分30秒で締め、Codex に5分、落ちたときの claude に残り（4分まで）を充てる。
// 材料集め（抜き出し・fetch・gh）が遅れた分は、確かめ役の持ち時間から引く。
export const TOTAL_BUDGET_MS = 570_000;
export const CODEX_TIMEOUT_MS = 300_000;
export const CLAUDE_TIMEOUT_MS = 240_000;
// これより持ち時間が少なければ、確かめ役を起動しない（答えを待たずに打ち切るだけになるため）。
const MIN_CHECKER_MS = 60_000;
// 会話の抜き出しをそのまま渡す上限。超えた分は中を省き、確かめ役が JSONL から読む。
const CONVERSATION_LIMIT = 400_000;
const PR_VIEW_LIMIT = 10;

export const STATUSES = ['met', 'handed', 'user_decided', 'not_met', 'unknown'];
// 閉じない判定。根拠が無い件も止める: セッションはコマンドの出力などで根拠を会話に残せるので、止めても抜けられる。
const BLOCKING = new Set(['not_met', 'unknown']);

// Codex の --output-schema は、全部の項目を required にし、additionalProperties を false にした形でないと断る。
export const VERDICT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['request', 'items', 'notes'],
  properties: {
    request: { type: 'string' },
    items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['condition', 'status', 'evidence'],
        properties: {
          condition: { type: 'string' },
          status: { type: 'string', enum: STATUSES },
          evidence: { type: 'string' },
        },
      },
    },
    notes: { type: 'string' },
  },
};

// 確かめの記録の置き場。セッションごとに、回ごとの依頼文・結果・ログと、最後の回の結果（last.json）を残す。
export const checksDir = (sid, home = homedir()) => path.join(home, '.claude', 'session-checks', sid);

// テンプレートの {{名前}} を値で埋める。値の中の {{…}} は埋め直さない（会話に出ても崩れないように1回で置き換える）。
export function fillTemplate(template, values) {
  return template.replace(/\{\{(\w+)\}\}/g, (whole, key) => (key in values ? String(values[key]) : whole));
}

// 会話ログの最初の記録の時刻。PR を探す起点にする。前の資料を引き継いだセッション（再起動・/clear の後）は、
// 前のセッションの PR も数に入るよう、24時間さかのぼる。時刻が読めなければ null。
export function sinceOf(lines, { inherited = false } = {}) {
  for (const line of lines) {
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    const time = Date.parse(record?.timestamp ?? '');
    if (Number.isFinite(time)) return new Date(inherited ? time - 24 * 3600_000 : time).toISOString();
  }
  return null;
}

// 文の中の GitHub の PR の URL（重なりを除き、出た順）。
export function prUrlsIn(text) {
  const seen = new Set();
  for (const match of String(text).matchAll(/https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/g)) seen.add(`https://github.com/${match[1]}/pull/${match[2]}`);
  return [...seen];
}

// 確かめ役の答えをまとめる。形が違えば null（確かめ役が落ちたものとして扱う）。
// 閉じてよいかは、どの件も止める判定でないこと。件が1つも無い答えは、確かめていないものとして null にする。
export function combineVerdict(answer) {
  if (!answer || typeof answer !== 'object' || !Array.isArray(answer.items) || answer.items.length === 0) return null;
  // 条件が空の件と、通す判定（met・handed・user_decided）なのに根拠が空の件は、確かめていないものとして答え全体を退ける。
  // 止める判定は根拠が空でも止める件として残す（退けると「確かめ役が落ちた」になり、--unchecked への道が開くため）。
  const filled = (text) => typeof text === 'string' && text.trim() !== '';
  const items = answer.items.filter(
    (item) => item && filled(item.condition) && STATUSES.includes(item.status) && (BLOCKING.has(item.status) || filled(item.evidence)),
  );
  if (items.length !== answer.items.length) return null;
  // 止める件は根拠が無くても残すので、ここで文字列にそろえる（表示で落ちないように）。
  for (const item of items) item.evidence = String(item.evidence ?? '');
  const gaps = items.filter((item) => BLOCKING.has(item.status));
  return { pass: gaps.length === 0, request: String(answer.request ?? ''), items, gaps, notes: String(answer.notes ?? '') };
}

// 止めた件を、セッションに見せる形にする。
export function formatGaps(verdict) {
  const label = { not_met: '済んでいない', unknown: '根拠が見つからない' };
  return verdict.gaps.map((gap) => `- [${label[gap.status]}] ${gap.condition}（${gap.evidence.trim() || '確かめ役は根拠を書いていない'}）`).join('\n');
}

// Codex の起動引数。ユーザーの設定（hook・MCP など）を読まず、読み取りだけで動かす（codex-review skill と同じ形）。
// --ignore-user-config の下では認証の置き場も読まれないので、~/.codex/auth.json があれば file、無ければ keyring を渡す。
export function codexArgs({ cwd, schemaFile, resultFile, platform = process.platform, home = homedir() }) {
  const store = existsSync(path.join(home, '.codex', 'auth.json')) ? 'file' : 'keyring';
  return [
    'exec',
    '-s',
    'read-only',
    '-C',
    cwd,
    '--skip-git-repo-check',
    '--ignore-user-config',
    '-c',
    `cli_auth_credentials_store=${store}`,
    ...(platform === 'win32' ? ['-c', 'windows.sandbox=unelevated'] : []),
    '--disable',
    'apps',
    '-m',
    'gpt-6-luna',
    '-c',
    'model_reasoning_effort=medium',
    '--output-schema',
    schemaFile,
    '-o',
    resultFile,
    '-',
  ];
}

// claude -p の起動引数。--safe-mode で hook・CLAUDE.md・プラグイン・MCP を読まず（この確かめが確かめ役の中で走り直さないように）、
// 道具は読むものと、変えない git の読み取りだけにする。許していない道具は dontAsk で断られる。
// branch は -D・-m で変えられるので許さない。log・show・diff の --output はファイルを書くので、断る側（deny が優先）に置く。
// `git -C * log *` の形は、* に `-c` などの git の引数が入って任意のコマンドが通る（Claude Code 2.1.332 が警告する）ので使わない。
// `cd <dir> && git …` も dontAsk で断られる（同じ版で実測）。ほかのリポジトリは、ファイルを読ませる。
export const CLAUDE_ALLOWED = ['Read', 'Grep', 'Glob', ...['log', 'show', 'status', 'diff'].map((sub) => `Bash(git ${sub} *)`)];
// --ext-diff・--textconv は、リポジトリの設定にある外のプログラムを走らせるので断る。git は長い引数の省略形（--ext-d など）も受けるので、短い頭で断る。
export const CLAUDE_DENIED = ['Bash(*--ou*)', 'Bash(*--ext*)', 'Bash(*--textc*)'];
export function claudeArgs({ schema }) {
  return [
    '-p',
    '--safe-mode',
    '--model',
    'sonnet',
    '--output-format',
    'json',
    '--json-schema',
    JSON.stringify(schema),
    '--tools',
    'Read,Grep,Glob,Bash',
    '--permission-mode',
    'dontAsk',
    '--no-session-persistence',
    '--max-turns',
    '80',
    '--disallowedTools',
    ...CLAUDE_DENIED,
    '--allowedTools',
    ...CLAUDE_ALLOWED,
  ];
}

// claude -p --output-format json の出力から、構造化した答えを取り出す。無ければ null。
export function parseClaudeOutput(stdout) {
  try {
    const out = JSON.parse(stdout);
    return out && !out.is_error && out.structured_output && typeof out.structured_output === 'object' ? out.structured_output : null;
  } catch {
    return null;
  }
}

function run(program, args, { input, timeout, cwd, env }) {
  // spawnSync は timeout 0 を「打ち切らない」と読むので、1秒より短くしない。
  // 数でない持ち時間は計算の誤りなので、確かめ役を1秒で打ち切って「落ちた」に見せず、そのまま止まる。
  if (!Number.isFinite(timeout)) throw new Error(`持ち時間が数でない: ${timeout}`);
  const limit = Math.max(1000, timeout);
  const result = spawnSync(program, args, { input, timeout: limit, cwd, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  const why = result.error
    ? result.error.code === 'ETIMEDOUT'
      ? `${Math.round(limit / 1000)}秒で打ち切った`
      : `起動できない（${result.error.message}）`
    : result.status !== 0
      ? `終了コード ${result.status}`
      : '';
  return { ...result, why };
}

function gh(args, timeout = 30_000) {
  const result = run('gh', args, { timeout });
  if (result.why) return { error: `gh ${args[0]} ${args[1] ?? ''}: ${result.why} ${String(result.stderr ?? '').trim().slice(0, 200)}`.trim() };
  try {
    return { value: JSON.parse(result.stdout) };
  } catch {
    return { error: `gh ${args[0]} の出力を JSON として読めない` };
  }
}

// その間に更新された、ユーザーの PR の一覧（全リポジトリ）。確かめ役はネットワークに出られないので、ここで取って渡す。
// 検索の索引は少し遅れるので、会話に出た PR の URL は1件ずつ引き直して、状態を上書きする。
export function collectPrs(since, conversationText) {
  const notes = [];
  const prs = new Map();
  if (since) {
    const found = gh(['search', 'prs', '--author=@me', `--updated=>=${since}`, '--json', 'repository,number,title,state,url,closedAt,updatedAt', '--limit', '100']);
    if (found.error) notes.push(found.error);
    for (const pr of found.value ?? []) prs.set(pr.url, { repo: pr.repository?.nameWithOwner, number: pr.number, title: pr.title, state: pr.state, url: pr.url });
  } else {
    notes.push('会話ログの開始時刻が読めず、PR を検索していない');
  }
  const urls = prUrlsIn(conversationText);
  if (urls.length > PR_VIEW_LIMIT) notes.push(`会話に出た PR ${urls.length}件のうち、最初の${PR_VIEW_LIMIT}件だけを引き直した（ほかは検索の結果のまま）`);
  for (const url of urls.slice(0, PR_VIEW_LIMIT)) {
    const viewed = gh(['pr', 'view', url, '--json', 'number,title,state,mergedAt,url,headRefName'], 15_000);
    if (viewed.error) notes.push(viewed.error);
    else prs.set(url, { ...prs.get(url), ...viewed.value });
  }
  return { since, prs: [...prs.values()], notes };
}

// セッションに当てはまる指示ファイル。cwd から git のルートまでの各階層の AGENTS.md・CLAUDE.md、共通の指示、この skill の exit-self.md。
export function instructionFiles(cwd, home = homedir()) {
  const root = run('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { timeout: 10_000 });
  const dirs = root.why ? [cwd] : dirsUpTo(cwd, root.stdout.trim());
  const files = [
    ...new Set([
      ...dirs.flatMap((dir) => ['AGENTS.md', 'CLAUDE.md'].map((name) => path.join(dir, name))),
      path.join(home, '.agents', 'AGENTS.md'),
      path.join(home, '.claude', 'CLAUDE.md'),
      path.join(SKILL, 'exit-self.md'),
    ]),
  ];
  return files.filter((file) => existsSync(file));
}

// from から to（from の祖先）までの各階層。symlink と Windows の書き方の違いを除くため、実パスにして比べる。
// それでも to が祖先でなければ、from と to の2つ（ルートの指示ファイルを落とさないため）。
export function dirsUpTo(from, to, platform = process.platform) {
  // macOS・Windows のファイルシステムは大文字と小文字を区別しないので、比べるときだけそろえる。
  const key = (p) => (platform === 'darwin' || platform === 'win32' ? p.toLowerCase() : p);
  const real = (p) => {
    try {
      return realpathSync.native(p);
    } catch {
      return path.resolve(p);
    }
  };
  const start = real(from);
  const stop = real(to);
  const dirs = [];
  let dir = start;
  for (;;) {
    dirs.push(dir);
    if (key(dir) === key(stop)) return dirs;
    const parent = path.dirname(dir);
    if (parent === dir) return [start, stop];
    dir = parent;
  }
}

function nextRound(dir) {
  const used = readdirSync(dir)
    .map((name) => Number(/^(\d+)-/.exec(name)?.[1]))
    .filter(Number.isFinite);
  return used.length ? Math.max(...used) + 1 : 1;
}

function conversationOf(sid, outFile) {
  const result = run(process.execPath, [EXTRACT, sid, '--out', outFile], { timeout: 60_000 });
  if (result.why) return { error: `会話を抜き出せない（${result.why}: ${String(result.stderr ?? '').trim().slice(0, 200)}）` };
  const text = readFileSync(outFile, 'utf8');
  if (text.length <= CONVERSATION_LIMIT) return { text };
  const head = Math.floor(CONVERSATION_LIMIT / 4);
  const tail = CONVERSATION_LIMIT - head;
  return { text: `${text.slice(0, head)}\n\n[中略: 約${text.length - CONVERSATION_LIMIT}文字。全文は ${outFile}、ツールの出力は JSONL]\n\n${text.slice(-tail)}` };
}

// 確かめを1回流す。返り値は { outcome: 'pass' | 'gaps' | 'failed', checker, verdict, reason, resultFile }。
// 記録は checksDir(sid) に残し、最後の回の要点を last.json に書く（--unchecked が、確かめ役が落ちた直後かを見る）。
export function runCheck({ sid, cwd, transcript, lines, summary, claudeBin = 'claude', home = homedir(), log = () => {}, now = Date.now }) {
  const deadline = now() + TOTAL_BUDGET_MS;
  const left = () => deadline - now();
  const dir = checksDir(sid, home);
  mkdirSync(dir, { recursive: true });
  const n = nextRound(dir);
  const file = (suffix) => path.join(dir, `${n}-${suffix}`);
  const lastFile = path.join(dir, 'last.json');
  const writeLast = (state) => writeFileSync(lastFile, `${JSON.stringify({ round: n, time: new Date(now()).toISOString(), summary, ...state, verdict: undefined }, null, 2)}\n`);
  // 回の途中で落ちても前の回の failed が残らないよう、始めに running を書く（--unchecked は failed のときだけ通る）。
  writeLast({ outcome: 'running' });
  const finish = (state) => {
    writeLast(state);
    return state;
  };

  const conversation = conversationOf(sid, file('conversation.md'));
  if (conversation.error) return finish({ outcome: 'failed', reason: conversation.error });
  // 確かめ役は fetch できないので、cwd のリポジトリの origin を新しくしておく。失敗しても、手元の状態で確かめさせ、そのことを伝える。
  const fetched = run('git', ['-C', cwd, 'fetch', '--quiet'], { timeout: 30_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  log('PR の状態を集めている');
  // 前の資料をつないだ抜き出しかは、見出し（extract-transcript.mjs が書く）で見る。
  const prs = collectPrs(sinceOf(lines, { inherited: conversation.text.includes('\n# 前の資料') }), conversation.text);
  if (fetched.why) prs.notes.push(`cwd のリポジトリの git fetch が通らなかった（${fetched.why}）。origin の参照は古いかもしれない`);
  const prompt = fillTemplate(readFileSync(TEMPLATE, 'utf8'), {
    cwd,
    transcript,
    instructions: instructionFiles(cwd, home).map((f) => `\`${f}\``).join(', '),
    prs: JSON.stringify(prs, null, 2),
    summary,
    conversation: conversation.text,
  });
  writeFileSync(file('prompt.md'), prompt);
  const schemaFile = file('schema.json');
  writeFileSync(schemaFile, JSON.stringify(VERDICT_SCHEMA));

  const reasons = [];
  // 1. Codex。作業した Claude と別のモデルに見させる。
  if (left() < MIN_CHECKER_MS) return finish({ outcome: 'failed', reason: '材料集めで持ち時間を使い切った' });
  log('Codex が確かめている（最大5分）');
  const codexResult = file('codex.json');
  const codex = run('codex', codexArgs({ cwd, schemaFile, resultFile: codexResult, home }), { input: prompt, timeout: Math.min(CODEX_TIMEOUT_MS, left() - MIN_CHECKER_MS), cwd });
  writeFileSync(file('codex-log.txt'), `${codex.stdout ?? ''}\n${codex.stderr ?? ''}`);
  if (!codex.why && existsSync(codexResult)) {
    let answer = null;
    try {
      answer = JSON.parse(readFileSync(codexResult, 'utf8'));
    } catch {
      // 下で形の違いとして扱う。
    }
    const verdict = combineVerdict(answer);
    if (verdict) return finish({ outcome: verdict.pass ? 'pass' : 'gaps', checker: 'codex', verdict, resultFile: codexResult });
    reasons.push('Codex の答えの形が違う');
  } else {
    // 原因（枠切れ・モデル名など）が分かるよう、ログの末尾を添える。
    const tail = String(codex.stderr ?? '').trim().split('\n').at(-1)?.slice(0, 150) ?? '';
    reasons.push(`Codex が答えなかった（${codex.why || '結果のファイルが無い'}${tail ? `: ${tail}` : ''}）`);
  }

  // 2. Codex が落ちた（枠切れ・時間切れ・エラー）ときだけ、claude -p に代える。
  if (left() < MIN_CHECKER_MS) return finish({ outcome: 'failed', reason: `${reasons.join('、')}。claude -p に代える持ち時間が残っていない` });
  log(`${reasons[0]}。claude -p が確かめている（最大4分）`);
  const claude = run(claudeBin, claudeArgs({ schema: VERDICT_SCHEMA }), { input: prompt, timeout: Math.min(CLAUDE_TIMEOUT_MS, left()), cwd });
  const claudeResult = file('claude.json');
  writeFileSync(claudeResult, claude.stdout ?? '');
  if (claude.stderr) writeFileSync(file('claude-log.txt'), claude.stderr);
  const verdict = claude.why ? null : combineVerdict(parseClaudeOutput(claude.stdout ?? ''));
  if (verdict) return finish({ outcome: verdict.pass ? 'pass' : 'gaps', checker: 'claude', verdict, resultFile: claudeResult });
  reasons.push(claude.why ? `claude -p が答えなかった（${claude.why}）` : 'claude -p の答えの形が違う');
  return finish({ outcome: 'failed', reason: reasons.join('、') });
}

// --unchecked で閉じる前に、了承を使ったことを書く。1回の了承で閉じるのは1回だけにする（閉じられずに続けたら、聞き直す）。
export function markUncheckedUsed(sid, home = homedir()) {
  const file = path.join(checksDir(sid, home), 'last.json');
  const last = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, `${JSON.stringify({ ...last, outcome: 'unchecked_used', usedAt: new Date().toISOString() }, null, 2)}\n`);
}

// 直前の回で確かめ役がどちらも落ちたか（--unchecked を許すのはそのときだけ）。落ちていれば { reason, time }、ほかは null。
export function lastFailure(sid, home = homedir()) {
  try {
    const last = JSON.parse(readFileSync(path.join(checksDir(sid, home), 'last.json'), 'utf8'));
    return last?.outcome === 'failed' ? { reason: String(last.reason ?? '理由不明'), time: String(last.time ?? '') } : null;
  } catch {
    return null;
  }
}
