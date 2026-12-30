#!/usr/bin/env node
// マシンに1つの、重い処理の列。並んだ順に、同時に2つまで始める。始めるかは、セッションでなくここの決まりが決める。
//
// 列は ~/.claude/locks/heavy-queue.json の1つのファイルで、常駐するプロセスは無い。並んだ処理を受け持つプロセス
// （run-in-tab.mjs のタブの側・下の run・vm-checks の流し手）が、それぞれ列を見に来て、自分の番なら始める。
// 読み書きの取り合いは machine-locks skill の withMutex で決める。受け持ちのプロセスが落ちたものは、列から外れたとみなす。
//
// 始める決まり:
// - 枠。合わせて2つまでで、そのうち VM を使う処理は1つまで。始めてから終わるまで枠を使う。
// - 設定の big を 1 にしたマシンでは、大きい処理（ふだん SMALL_MS より長いか、長さの分からないもの）を1つずつにし、もう1つの枠は短い処理だけが使う。
// - 待っている処理があれば、動いている処理の CPU の使い方を1分ごとに測り、2回続けてほとんど使っていないものは枠を空けたものとして数える。
// - ディスクの空きが下限を切っている間は、大きい処理を始めない。
// ADR: 2つまで重ねる。1つずつでは、長い処理（VM の確認は1時間近くかかることがある）の後ろで、数分のビルドや push がどれも待つため。
// 重ねると CPU を取り合い、時間切れでテストが落ちることがある（2026-12-23 に、16 GiB のマシンで、ほかのビルドと重なって CPU の空きが 0% になり、
// e2e の4件が5秒の待ちの時間切れになった）。それが困るマシンは、big を 1 にする。
// ADR: VM は1つまで。割り当てたメモリを止めるまで占めるので、2つ入らないマシンがあるため。
// ADR: 枠を使うかは、コマンドの種類でなく、CPU を使い続けているかで決める。途中で待つ処理（CI の待ち・間をあけて繰り返す確認・人が見終わるまで
// 開いておくもの）は、ビルドやテストと同じコマンドの形でも来て、書き出した一覧では漏れる。枠は2つしかないので、漏れたものが2つあれば列の全部が止まる。
// ADR: 始める前に、CPU とメモリの空きは見ない。動いているのは多くて1つで、その終わりを待つと、1つずつ動かすのと変わらなくなる。
//
// 使い方:
//   node heavy-queue.cjs status [--json]        実行中の処理・順番待ちの処理・ディスクの空き
//   node heavy-queue.cjs run [--label <用途>] [--expect <分>] -- <コマンド> [引数...]   （'<コマンドの文>' を1つ渡せばシェルで流す）
//                                               列に並び、番が来たらその場で流す（終了コードはコマンドのもの）
//   node heavy-queue.cjs top <id>               待っている処理を先頭へ移す（ユーザーが急ぐと言ったときだけ）
//
// 設定（無くてよい）: ~/.claude/heavy-queue.json
//   { "big": 2, "diskFloorGB": 5, "light": ["node x.mjs"], "topFrom": ["~/hub"] }
//   light は、待つのがほとんどで並ばなくてよいコマンド（書き方は commands.cjs の heavy と同じ）。topFrom は top を確かめずに使えるフォルダー。

const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { classify, exitTells, repoRoot } = require('./commands.cjs');

const RESOURCE = 'heavy-queue';
// 列に並んで始まった処理の id。中で流すコマンドが引き継ぎ、もう一度並ばない（枠を持ったまま自分の後ろに並ぶと、進まなくなるため）。
const TICKET = 'HEAVY_QUEUE_ID';
const GB = 1000 ** 3;
const MINUTE = 60 * 1000;

// 同時に動かす数。
const SLOTS = 2;
const SMALL_MS = 3 * MINUTE;
// テスト専用。
const POLL_MS = Number(process.env.HEAVY_QUEUE_POLL_MS) || 2000;
// 枠が空いているのに始められないまま、これだけたったら知らせる。
const STUCK_MS = 15 * MINUTE;
// 見込みを過ぎた VM・流し手の落ちた VM を、待つ側が止めに行く間隔（vm-checks skill）。
const REAP_MS = MINUTE;
// CPU の使い方を測る間隔で、その間の平均で見る。HEAVY_QUEUE_IDLE_MS はテスト専用。
const IDLE_MS = Number(process.env.HEAVY_QUEUE_IDLE_MS) || MINUTE;
// 測った結果と、次に比べる前の値は、これより古ければ使わない。
const IDLE_FRESH_MS = 1.5 * IDLE_MS;
// 使う CPU がコア半分より少なければ、ほとんど使っていないとみなす。リンクのように1コアだけ使う段は、使っているものに数える。
const IDLE_CORES = 0.5;
// マシン全体の CPU の空きがこれより少なければ、枠を空けない。シミュレーターやビルドのデーモンのように、前からある別のプロセスに仕事をさせる
// 処理は、子孫のプロセスの CPU に出ないため。空きがこれより多いままの処理は見分けられず、動いていても枠を空けることがある。
const IDLE_MACHINE = 0.3;
// 測る間に終わったプロセスの CPU は、ps にも Windows の一覧にも残らない。マシン全体で使った CPU のうち、生きているプロセスの分で説明の付かない
// 分が、全コアの4分の1か2コアの少ないほうを超えたら、短いプロセスを次々に起動する処理（並べた lint・小さいファイルのビルドなど）かもしれないので、
// 枠を空けない。カーネルの分もここに入る（8コアの mac の実測で、大きい処理がなくても 0.9〜1.8 コア）ので、これより下げられない。短いプロセスを
// 1つずつ順に起動するだけの処理（1コアほど）は見分けられず、枠を空けることがある。
const unseenLimit = (cores) => Math.min(cores / 4, 2);
// 止める知らせを無視する処理は、この後で強制終了する。HEAVY_QUEUE_GRACE_MS はテスト専用。
const INTERRUPT_GRACE_MS = Number(process.env.HEAVY_QUEUE_GRACE_MS) || 5000;
// Windows で、Ctrl+C かタブを閉じた知らせで終わった子の終了コード。そのまま返すと 58 に丸められ、普通の失敗に見える。
const STATUS_CONTROL_C_EXIT = 0xc000013a;
// シグナルで終わった処理の終了コード（シェルと同じ 128 + 番号）。
const signalExit = (name) => 128 + (os.constants.signals[name] ?? 0);
// 落ちた処理の pid がほかのプロセスに使い回されていないかを、待つ側が見る間隔。
const PRUNE_MS = 10 * MINUTE;
const RUNS_KEPT = 5;
// 1件の長さの目安（SKILL.md「1件の長さの目安」）。始まってから終わるまでで、順番待ちは含まない。
const TARGET_MS = 5 * MINUTE;
const SPLIT_MS = 15 * MINUTE;
const KEYS_KEPT = 500;

// 鍵の土台（machine-locks skill）。同じリポジトリの隣の skill にある。
function loadLocks() {
  return require(path.join(__dirname, '..', '..', 'machine-locks', 'scripts', 'locks.cjs'));
}

// run-in-tab.mjs の既定の置き場の親。1回ごとのフォルダーに、コマンドと始まり・終わりの記録が残る。
const runsRoot = () => path.join(os.tmpdir(), 'run-in-tab');

const homeOf = (options) => options.home ?? os.homedir();
const nowOf = (options) => options.now ?? Date.now();
const locksOf = (options) => options.locks ?? loadLocks();
const queueFile = (options) => locksOf(options).lockPath(RESOURCE, options);
const historyFile = (options) => locksOf(options).lockPath(`${RESOURCE}-history`, options);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 列のファイルを読む。無い・壊れているなら空とし、読めなかっただけ（Windows で置き換えの途中など）なら投げる（自分の処理が消えたと取り違えないため）。
function readQueue(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

const atLeast = (value, min, fallback) => (Number.isFinite(value) && value >= min ? value : fallback);

function configOf(options = {}) {
  const raw = readJson(path.join(homeOf(options), '.claude', 'heavy-queue.json')) ?? {};
  return {
    big: raw.big === 1 ? 1 : SLOTS,
    diskFloorGB: atLeast(raw.diskFloorGB, 0, 5),
    light: Array.isArray(raw.light) ? raw.light : [],
    topFrom: Array.isArray(raw.topFrom) ? raw.topFrom.filter((dir) => typeof dir === 'string') : [],
  };
}

// --- 列 ---
// 1件: { id, seq, rank?, state: waiting|running, process, size, vm, outside?, keys, run, kind?, loose?, repo, what, label, root, session, name, since, started?, expectEnd?, besideVm?, vmStopped?, quietAt?, idleAt?, also?, note? }
// also は、同じ枠で流しているほかの受け持ちのプロセス（並んだ処理の中から作ったタブ。process の子孫にはならない）。
// quietAt は、CPU をほとんど使っていないと測った時刻。続けてもう1回そう測ったら、枠を空けた時刻を idleAt に書く（markIdle）。
// besideVm は、VM の実行中に始めた短い処理の印（lowered）。

const isJob = (job) => job && typeof job.id === 'string' && Number.isInteger(job.process) && typeof job.seq === 'number';

function read(options = {}) {
  const jobs = readQueue(queueFile(options))?.jobs;
  const locks = locksOf(options);
  return (Array.isArray(jobs) ? jobs : []).filter((job) => isJob(job) && locks.pidAlive(job.process)).sort(byOrder);
}

const isRunning = (job) => job.state === 'running';
const isWaiting = (job) => !isRunning(job);
const byId = (jobs, id) => jobs.find((job) => job.id === id);

// 先頭へ移したもの（rank が大きいほど先）、並んだ順。
const byOrder = (a, b) => (b.rank ?? 0) - (a.rank ?? 0) || a.seq - b.seq;

function change(options, fn) {
  const locks = locksOf(options);
  return locks.withMutex(RESOURCE, options, () => {
    const jobs = read(options);
    const value = fn(jobs);
    locks.writeAtomic(queueFile(options), JSON.stringify({ jobs }));
    return value;
  });
}

// match に当てはまる最初の処理を列から外して返す。無ければ null。
function take(jobs, match) {
  const at = jobs.findIndex(match);
  return at < 0 ? null : jobs.splice(at, 1)[0];
}

// 短い処理として数えるか。短いはずの処理が長引いたら、大きい処理として数え直す。VM は短くてもメモリを大きく取るので、大きい処理に数える。
const isSmall = (job, now) => job.size === 'small' && !job.vm && !(isRunning(job) && now - job.started > SMALL_MS);

// VM を使っていて、まだ止めていないか。vmStopped は、並んだ処理の中で起動した VM を止めた印。
const holdsVm = (job) => Boolean(job.vm && !job.vmStopped);

// CPU を使っていなくても枠を使い続けるものか。VM は始めに割り当てたメモリを止めるまで占め、outside（Docker）は仕事をデーモンにさせるので、動いているかを CPU で見分けられない。
const holdsTurn = (job) => Boolean(job.outside || holdsVm(job));

// 動いていても、CPU をほとんど使っていないので枠を空けたものか。測るのは待っている処理なので、古い結果は使わない（また動き出しているかもしれない）。
const isIdle = (job, now) => job.idleAt !== undefined && !holdsTurn(job) && now - job.idleAt < IDLE_FRESH_MS;

// 待っている処理のうち、枠が空いていて始めてよいものを決める。返すのは id から { ok, why } への Map。
// 並んだ順に枠を渡す。ほかの VM を待つ処理は、後ろの処理に追い越させる。VM が終わればその枠が空き、並んだ順で先に見るので、追い越され続けない。
// ディスクの空きを待っている処理（note のあるもの）は、枠を取っておかない。後ろの大きい処理も同じ空きを待つので、取っておくと、空きを
// 見ない短い処理まで止まる。
function turns(jobs, config, now) {
  const using = jobs.filter((job) => isRunning(job) && !isIdle(job, now));
  const blocked = (job) => {
    if (using.length >= SLOTS) return '枠が空くのを待っている';
    // VM を止めた後の処理も数える。同じ処理が次の VM を起動することがあり、その間にほかの VM が始まると、枠を持ったまま待つことになるため。
    if (job.vm && using.some((other) => other.vm)) return 'ほかの VM の処理が終わるのを待っている';
    if (!isSmall(job, now) && using.filter((other) => !isSmall(other, now)).length >= config.big) return '大きい処理の枠が空くのを待っている';
    return null;
  };
  const result = new Map();
  for (const job of jobs.filter(isWaiting)) {
    const why = blocked(job);
    if (why === null && !job.note) using.push(job);
    result.set(job.id, { ok: why === null, why });
  }
  return result;
}

function join(fields, options = {}) {
  const now = nowOf(options);
  return change(options, (jobs) => {
    let id;
    do id = crypto.randomBytes(3).toString('hex').slice(0, 4);
    while (byId(jobs, id));
    const job = { ...fields, id, seq: Math.max(now, ...jobs.map((other) => other.seq + 1)), state: 'waiting', since: now };
    jobs.push(job);
    return job;
  });
}

// 列のファイルが消されたときに、同じ番号と順番で並び直す。
function rejoin(job, options = {}) {
  change(options, (jobs) => {
    if (!byId(jobs, job.id)) jobs.push(job);
  });
}

// 自分の番なら始める。見てから始めるまでの間に番が変わっていたら始めない。
function start(id, options = {}) {
  const now = nowOf(options);
  return change(options, (jobs) => {
    const job = byId(jobs, id);
    if (!job || isRunning(job)) return job ?? null;
    if (!turns(jobs, configOf(options), now).get(id).ok) return null;
    if (isSmall(job, now) && jobs.some((other) => isRunning(other) && holdsVm(other))) job.besideVm = true;
    job.state = 'running';
    job.started = now;
    delete job.note;
    const length = job.usualMs ?? job.expectMs;
    if (length) job.expectEnd = now + length;
    return job;
  });
}

// 列から外す。始まっていた処理なら、code が 0（うまく終わった）のときに長さを覚える。
function leave(id, { code, options = {} } = {}) {
  const now = nowOf(options);
  const job = change(options, (jobs) => take(jobs, (other) => other.id === id));
  if (job?.started !== undefined && code === 0) remember(job, now - job.started, options);
  // VM を使うことは、失敗した回からも覚える。次から、大きい処理に数えられるように。
  else if (job?.started !== undefined && job.vm) remember(job, null, options);
  return job;
}

// 受け持ちのプロセスがその pid の処理を外す（vm-checks の流し手。長さは、うまく終わったか分からないので覚えない）。
function leaveOf(pid, options = {}) {
  return change(options, (jobs) => take(jobs, (other) => other.process === pid));
}

// [[日-]時:]分:秒 を秒にする。days は日の部分（無ければ undefined）、clock は残り。
const clockSeconds = (days, clock) => Number(days ?? 0) * 86400 + clock.split(':').reduce((sum, part) => sum * 60 + Number(part), 0);

// 動いてからの秒数。読めなければ null。
function processAgeSeconds(pid) {
  if (process.platform === 'win32') {
    const text = powershell(`[int]((Get-Date) - (Get-Process -Id ${pid} -ErrorAction Stop).StartTime).TotalSeconds`);
    return text === null || !/^\d+$/.test(text.trim()) ? null : Number(text.trim());
  }
  const match = /^(?:(\d+)-(?=\d+:\d+:))?((?:\d+:)?\d+:\d+)$/.exec((run('ps', ['-o', 'etime=', '-p', String(pid)]) ?? '').trim());
  return match ? clockSeconds(match[1], match[2]) : null;
}

// 受け持ちのプロセスが落ち、その pid をほかのプロセスが使っている処理を外す。残すと、枠が空かないままになる。
// pid のプロセスが、列に並んだ時刻より後に始まっていれば、別のプロセス。
function prune(jobs, options = {}) {
  const now = nowOf(options);
  const gone = jobs.filter((job) => {
    if (job.process === process.pid) return false;
    const age = processAgeSeconds(job.process);
    return age !== null && now - age * 1000 > job.since + 5000;
  });
  if (gone.length > 0) change(options, (current) => gone.forEach(({ id }) => take(current, (job) => job.id === id)));
  return gone.length;
}

function update(id, fields, options = {}) {
  return change(options, (jobs) => {
    const job = byId(jobs, id);
    if (job) Object.assign(job, fields);
    return job ?? null;
  });
}

// 同じ枠で流す、ほかの受け持ちのプロセスを足す。
function share(id, pid, options = {}) {
  return change(options, (jobs) => {
    const job = byId(jobs, id);
    if (job) job.also = [...new Set([...(job.also ?? []), pid])];
  });
}

function top(id, options = {}) {
  return change(options, (jobs) => {
    const job = byId(jobs, id);
    if (!job || isRunning(job)) return null;
    job.rank = Math.max(0, ...jobs.map((other) => other.rank ?? 0)) + 1;
    return job;
  });
}

// この環境が、列に並んで始まった処理の中なら、その処理。
function currentTicket(options = {}) {
  const id = process.env[TICKET];
  const job = id ? byId(read(options), id) : undefined;
  return job && isRunning(job) ? job : null;
}

// --- ふだんの長さ ---
// { "<run か kind>": { runs: [ミリ秒, …（新しい順に RUNS_KEPT 個）], at, vm? } }。失敗した回は、途中で終わって短いので覚えない。
// 失敗が終了コードに出ないコマンド（cargo test | tail など）の短い回も、失敗かもしれないので覚えない。

const hashOf = (value) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);

// 長さを覚える単位。絞ったテストの長さで全体のテストを短いとみなさないよう、場所とコマンドの全体で見分ける（出力の扱いだけの違いは除く）。
// コマンドには秘密の値が入りうるので、ハッシュにして残す。
function runId(repo, root, command) {
  const plain = command
    .replace(/\s*2>&1/g, '')
    .replace(/(?:\s*\|\s*(?:tail|head|tee|grep)\b[^|;&\n]*)+$/, '')
    .replace(/[^\S\n]+/g, ' ')
    .trim();
  const top = repoRoot(root);
  return hashOf([repo, top ? path.relative(top, root) : root, plain]);
}

// 初めてのコマンドの長さを見積もる単位（commands.cjs の kindOf）。ブランチ名や worktree の違うコマンドも、ここで同じ処理になる。
// ADR: これが無いと、ブランチごとに書き方の変わる数秒の push が、毎回、長さの分からない大きい処理になり、big を 1 にしたマシンでは VM が
// 終わるまで待つ（2026-12-27 に、3日で42回、合計18分の push が合計804分待っていた）。
// 見積もりが外れて長引いた処理は、大きい処理として数え直す（isSmall）。
function kindId(parts) {
  if (!parts) return undefined;
  const places = new Map();
  const placeOf = (cwd) => {
    if (!places.has(cwd)) {
      const top = repoRoot(cwd);
      places.set(cwd, [repoName(cwd), top ? path.relative(real(top), real(cwd)) : cwd]);
    }
    return places.get(cwd);
  };
  // push は、どのフォルダーから打っても同じ。
  const plain = parts.map(({ command, cwd }) => (!cwd ? [command] : command === 'git push' ? [command, repoName(cwd)] : [command, ...placeOf(cwd)]));
  return hashOf(['kind', plain]);
}

// git は、symlink をたどり、Windows の短い名前を長くしたパスを返すので、比べる前にそろえる（macOS の /tmp など）。
function real(dir) {
  try {
    return fs.realpathSync.native(dir);
  } catch {
    return dir;
  }
}

const remembered = (run, options) => readJson(historyFile(options))?.[run];

function usual(run, options = {}) {
  const entry = remembered(run, options);
  const runs = Array.isArray(entry?.runs) ? entry.runs : [];
  return { ms: runs.length > 0 ? Math.max(...runs) : null, proven: runs.length >= RUNS_KEPT, vm: Boolean(entry?.vm) };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length === 0 ? null : sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// 分けるよう案内する長さ（SPLIT_MS）を超えそうなら、そう言える根拠の文、超えないか分からなければ null。並ばない処理（describe が null）も null。
// 覚えている長さがあれば、その中央値だけで見る。無ければ --expect で見る。--expect には普段の2倍ほどを書く決まり（SKILL.md）なので、半分を普段の長さとみなす。
function tooLong(fields, expectMinutes, options = {}) {
  if (!fields) return null;
  const usualMs = median(remembered(fields.run, options)?.runs ?? []);
  if (usualMs !== null) return usualMs > SPLIT_MS ? `最近うまく終わった回の中央値が ${mins(usualMs)} 分` : null;
  return (expectMinutes * MINUTE) / 2 > SPLIT_MS ? `--expect が ${expectMinutes} 分（普段の2倍を書く決まりなので、普段は ${Math.round(expectMinutes / 2)} 分ほど）` : null;
}

function remember(job, ms, options = {}) {
  if (!job.run) return;
  if (ms !== null && ms <= SMALL_MS && job.loose) ms = null;
  if (ms === null && !job.vm) return;
  const locks = locksOf(options);
  locks.withMutex(RESOURCE, options, () => {
    const history = readJson(historyFile(options)) ?? {};
    // VM を使うかは、同じコマンドでだけ覚える。種類で覚えると、ほかのコマンドまで VM とみなす。
    for (const id of job.kind && !job.vm ? [job.run, job.kind] : [job.run]) {
      history[id] = { runs: [...(ms === null ? [] : [ms]), ...(history[id]?.runs ?? [])].slice(0, RUNS_KEPT), at: nowOf(options), ...(job.vm ? { vm: true } : {}) };
    }
    const kept = Object.entries(history).sort(([, a], [, b]) => (b.at ?? 0) - (a.at ?? 0)).slice(0, KEYS_KEPT);
    locks.writeAtomic(historyFile(options), JSON.stringify(Object.fromEntries(kept)));
  });
}

// --- 測る ---

function run(file, args, timeout = 3000) {
  const result = spawnSync(file, args, { encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  return result.status === 0 ? result.stdout : null;
}

const powershell = (script, timeout) => run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], timeout);

// 全プロセスの、pid から { parent, group（Windows には無い）, seconds（使った CPU の秒） } への Map。読めなければ null。
function processTable() {
  const windows = 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $([int64](($_.KernelModeTime + $_.UserModeTime) / 10000000))" }';
  const text = process.platform === 'win32' ? powershell(windows, 15000) : run('ps', ['-Ao', 'pid=,ppid=,pgid=,time=']);
  if (text === null) return null;
  const table = new Map();
  for (const line of text.split('\n')) {
    // 時間は、[[日-]時:]分:秒（Windows では秒だけ）
    const match = /^\s*(\d+)\s+(\d+)\s+(?:(\d+)\s+)?(?:(\d+)-)?([\d:.]+)\s*$/.exec(line);
    // Windows の pid 0 は、CPU の空き時間を自分の分として持つ。
    if (!match || match[1] === '0') continue;
    table.set(Number(match[1]), { parent: Number(match[2]), group: match[3] && Number(match[3]), seconds: clockSeconds(match[4], match[5]) });
  }
  return table;
}

function machineCpu() {
  const times = os.cpus().map((cpu) => cpu.times);
  return { cores: times.length, idle: times.reduce((sum, time) => sum + time.idle, 0), all: times.reduce((sum, time) => sum + Object.values(time).reduce((a, b) => a + b, 0), 0) };
}

const sampleCpu = () => ({ at: Date.now(), table: processTable(), machine: machineCpu() });

// before から after までに、プロセスが使った CPU の秒。間に始まったものは、使った分の全部。
const usedSeconds = (pid, before, after) => Math.max(0, after.table.get(pid).seconds - (before.table.get(pid)?.seconds ?? 0));

// before から after までに使った CPU の秒を、コアの数にする。
const toCores = (seconds, before, after) => seconds / ((after.at - before.at) / 1000);

// before から after までに、job の受け持ちのプロセスとその子孫が使った CPU（コアの数）。測れなければ null。
function coresOf(job, before, after) {
  if (!before.table?.has(job.process) || !after.table?.has(job.process)) return null;
  // 起動だけして終わるものを挟むと、親をたどれなくなる。流す処理はプロセスグループを分けてあるので、同じグループのものも子孫とみなす。
  const children = new Map();
  for (const [pid, { parent, group }] of after.table) {
    for (const above of new Set([parent, group])) if (above !== undefined) children.set(above, [...(children.get(above) ?? []), pid]);
  }
  let seconds = 0;
  const seen = new Set();
  for (const left = [job.process, ...(job.also ?? [])]; left.length > 0; ) {
    const pid = left.pop();
    if (seen.has(pid) || !after.table.has(pid)) continue;
    seen.add(pid);
    seconds += usedSeconds(pid, before, after);
    left.push(...(children.get(pid) ?? []));
  }
  return toCores(seconds, before, after);
}

// マシン全体で使った CPU のうち、生きているプロセスの分で説明の付かない分（コアの数）。
function unseenCores(before, after, usedShare) {
  let seconds = 0;
  for (const pid of after.table.keys()) seconds += usedSeconds(pid, before, after);
  return usedShare * after.machine.cores - toCores(seconds, before, after);
}

// 動いている処理のうち、before から after までの間、CPU をほとんど使っていなかったものの id。
function idleJobs(jobs, before, after) {
  const all = after.machine.all - before.machine.all;
  if (!(all > 0) || !before.table || !after.table) return [];
  const free = (after.machine.idle - before.machine.idle) / all;
  if (free < IDLE_MACHINE || unseenCores(before, after, 1 - free) > unseenLimit(after.machine.cores)) return [];
  return jobs
    .filter((job) => isRunning(job) && job.started <= before.at)
    .filter((job) => !holdsTurn(job) && (coresOf(job, before, after) ?? Infinity) < IDLE_CORES)
    .map(({ id }) => id);
}

// 測った結果を列に書く。枠を空けるのは、重ならない2回の間で続けてほとんど使っていなかったもの。また動き出したものは、1回で枠を使うものに戻す。
// ADR: 1回では決めない。長く動いたプロセスが測る直前に終わると、その間に使った CPU はどのプロセスにも残らず、2コアまでなら使っていないように
// 見える（unseenLimit）。2026-12-30 に、release のビルドが終わったところで枠を空け、続く e2e がほかの2つと重なって時間切れになった。
function markIdle(jobs, before, after, options = {}) {
  const idle = new Set(idleJobs(jobs, before, after));
  if (!jobs.some((job) => idle.has(job.id) || job.quietAt !== undefined || job.idleAt !== undefined)) return;
  change(options, (current) => {
    for (const job of current.filter(isRunning)) {
      if (!idle.has(job.id)) {
        delete job.quietAt;
        delete job.idleAt;
        continue;
      }
      // 前の回の終わりから、この回の始まりまで。測る処理が入れ替わると少し空くので、その分は続けて測ったものとみなす。
      const gap = before.at - (job.quietAt ?? -Infinity);
      if (isIdle(job, after.at) || (gap >= 0 && gap <= IDLE_FRESH_MS - IDLE_MS)) job.idleAt = job.quietAt = after.at;
      // 前の回と重なる間を測ったとき（gap が負）は、同じプロセスの終わりを2回見ているかもしれないので、前の回のまま待つ。
      else if (gap >= 0) job.quietAt = after.at;
    }
  });
}

// 処理の場所とホームのあるボリュームの、少ないほうの空き。測れなければ null。HEAVY_QUEUE_DISK_GB はテスト専用。
function diskFreeGB(root) {
  if (process.env.HEAVY_QUEUE_DISK_GB) return Number(process.env.HEAVY_QUEUE_DISK_GB);
  let free = null;
  for (const dir of new Set([os.homedir(), root].filter(Boolean))) {
    try {
      const stats = fs.statfsSync(dir);
      const gb = (Number(stats.bavail) * Number(stats.bsize)) / GB;
      free = free === null ? gb : Math.min(free, gb);
    } catch {
      // 測れない場所は見ない。
    }
  }
  return free;
}

// 枠は空いているのに、始めるのを遅らせる理由。無ければ null。
function holdReason(job, diskGB, config, now) {
  if (isSmall(job, now) || diskGB === null || diskGB >= config.diskFloorGB) return null;
  return `ディスクの空きが ${diskGB.toFixed(1)}GB で、${config.diskFloorGB}GB を切っている`;
}

// --- 並んで待つ ---

// 固まった流し手の VM が枠を使い続けないよう、止めて枠を空ける。空けるかは vm-checks の側が、鍵の見込みの時刻で決める。
function reapVms(options) {
  const file = path.join(__dirname, '..', '..', 'vm-checks', 'scripts', 'vm-lock.cjs');
  if (fs.existsSync(file)) spawnSync(process.execPath, [file, 'reap', '--home', homeOf(options)], { stdio: 'ignore', timeout: 5 * MINUTE, windowsHide: true });
}

const repoName = (root) => {
  const worktree = /[\\/]([^\\/]+)[\\/]\.claude[\\/]worktrees[\\/][^\\/]+/.exec(root ?? '');
  return worktree ? worktree[1] : path.basename(repoRoot(root) ?? root ?? '') || '(場所不明)';
};

// コマンドから、列に載せる中身を作る。並ばなくてよいものは null。vm は VM の名前で、command の代わりに渡す（vm-checks の流し手）。
function describe({ command, root, label, session, name, expectMs, vm }, options = {}) {
  const traits = vm ? { queue: true, vm: true, keys: [`vm ${vm}`] } : classify(command, root, configOf(options).light);
  if (!traits.queue) return null;
  const repo = repoName(root);
  const run = runId(repo, root, vm ? `vm ${vm}` : command);
  const kind = kindId(traits.kind);
  const known = usual(run, options);
  // どちらかの記録に長い回があれば、短い処理とみなさない。種類の長さは、ここでだけ使う（終わりの見込みには、呼ぶ側の --expect のほうが合う）。
  const alike = kind ? usual(kind, options) : null;
  const lengths = [known.ms, alike?.ms ?? null].filter((ms) => ms !== null);
  // 記録がまだ少ない間は、--expect の普段の長さ（tooLong と同じく半分）が短い処理に収まらなければ、大きい処理とみなす。
  // すぐ終わった1回（直す所が無かったビルドなど）の記録だけで、長いビルドを VM の確認に重ねないように（2026-12-30 に実際に起きた）。
  const expectedLong = !known.proven && !alike?.proven && expectMs / 2 > SMALL_MS;
  const what = traits.keys.join(' + ') || command;
  return {
    repo,
    keys: traits.keys,
    run,
    ...(kind ? { kind } : {}),
    ...(vm || exitTells(command, root) ? {} : { loose: true }),
    vm: traits.vm || known.vm,
    ...(traits.outside ? { outside: true } : {}),
    size: lengths.length > 0 && Math.max(...lengths) <= SMALL_MS && !expectedLong ? 'small' : 'big',
    what: what.length > 80 ? `${what.slice(0, 79)}…` : what,
    root,
    ...(known.ms !== null ? { usualMs: known.ms } : {}),
    ...(expectMs ? { expectMs } : {}),
    ...(label ? { label } : {}),
    ...(session ? { session } : {}),
    ...(name ? { name } : {}),
  };
}

// 終わらずに動き続けるものか。見分けられなければ、終わるものとして扱う。
function isResident(command, cwd, options = {}) {
  try {
    return classify(command, cwd, configOf(options).light).resident;
  } catch {
    return false;
  }
}

// 今並んだら待つか。待つならその理由、すぐ始まるなら null。
function wouldWait(fields, options = {}) {
  const now = nowOf(options);
  const mine = { ...fields, id: '', seq: Infinity, state: 'waiting', process: process.pid };
  const config = configOf(options);
  const turn = turns([...read(options), mine], config, now).get('');
  return turn.ok ? holdReason(mine, diskFreeGB(fields.root), config, now) : turn.why;
}

// 列に並び、自分の番が来て始めたら、その処理を返す。並ばなくてよいもの・もう並んだ処理の中では null。
// say は待っている間の知らせの出し先。signal が中断されたら、列から外れて投げる。deadline（Unix ミリ秒）を過ぎたら、外れて undefined を返す。
// ADR: 列を扱えないとき（ファイルを書けない・machine-locks が無い）は、並ばずに始める。列の不具合で、どの作業も止まらないように。
async function takeTurn(input, { say = () => {}, signal, deadline = Infinity, options = {} } = {}) {
  let job;
  try {
    const outer = currentTicket(options);
    if (outer) {
      const mine = input.process ?? process.pid;
      if (outer.process !== mine) share(outer.id, mine, options);
      return null;
    }
    const fields = describe(input, options);
    if (!fields) return null;
    job = join({ ...fields, process: input.process ?? process.pid }, options);
  } catch (error) {
    say(`列を使えないので、並ばずに始める（${error.message}）`);
    return null;
  }
  let shown = '';
  let openSince = null;
  let failures = 0;
  let prunedAt = Date.now();
  let reapedAt = 0;
  let sample = null;
  // 動いている処理の CPU の使い方を測る。先頭で待つものだけが測る。
  const measure = (jobs, mine, now) => {
    const front = jobs.find(isWaiting);
    if (front.id !== mine.id || !jobs.some(isRunning) || (sample !== null && now - sample.at < IDLE_MS)) return;
    const next = (options.sampleCpu ?? sampleCpu)();
    // しばらく測っていなかったときの前の値は使わない。長い間の平均では、最後に動き出したことが見えない。
    if (sample && next.at - sample.at < IDLE_FRESH_MS) markIdle(jobs, sample, next, options);
    sample = next;
  };
  const show = (text) => {
    if (text !== shown) say(text);
    shown = text;
  };
  for (;;) {
    if (signal?.aborted) {
      leave(job.id, { options });
      throw signal.reason;
    }
    if (input.process && !locksOf(options).pidAlive(input.process)) throw new Error('受け持ちのプロセスが、順番を待つ間に終わった');
    // 起動してから落ちると、Node はシェルが無いように読めるエラー（spawn bash ENOENT）を出す。
    if (input.command && !fs.existsSync(input.root)) {
      leave(job.id, { options });
      throw Object.assign(new Error(`作業フォルダーが無い（並ばせた後に消えた）: ${input.root}`), { exitCode: 127 });
    }
    try {
      const now = Date.now();
      let jobs = read(options);
      if (now - prunedAt >= PRUNE_MS) {
        prunedAt = now;
        if (prune(jobs, options) > 0) jobs = read(options);
      }
      const mine = byId(jobs, job.id);
      if (!mine) {
        // 列のファイルが消された・壊れたときは、並び直す。
        rejoin(job, options);
        continue;
      }
      const config = configOf(options);
      const turn = turns(jobs, config, now).get(job.id);
      if (!turn.ok) {
        // ディスクを待っていた印を残すと、空きが戻った後も、枠を取っておかれない。始められない長さ（openSince）は、短い処理に枠を
        // 譲っただけなので、数え続ける。
        if (mine.note) update(job.id, { note: undefined }, options);
        if (now - reapedAt >= REAP_MS && jobs.some((other) => other.vm && isRunning(other))) {
          reapedAt = now;
          reapVms(options);
        }
        measure(jobs, mine, now);
        const ahead = jobs.filter((other) => isWaiting(other) && byOrder(other, mine) < 0).length;
        show(`${turn.why}（実行中 ${jobs.filter(isRunning).length}・自分の前に ${ahead}。列の id: ${job.id}）`);
      } else {
        const reason = holdReason(mine, diskFreeGB(input.root), config, now);
        if (reason) {
          openSince ??= now;
          // 空いた枠でディスクを待つ間も測り続ける。やめると、枠を空けた印が古くなって枠の待ちに戻り、下の知らせが出ない。
          measure(jobs, mine, now);
          show(`枠は空いているが、${reason}ので待っている（列の id: ${job.id}）`);
          if (mine.note !== reason) update(job.id, { note: reason }, options);
          if (now - openSince >= STUCK_MS) await notifyOnce('blocked', `重い処理を ${mins(now - openSince)} 分始められない。${reason}。待っているのは「${mine.label ?? mine.what}」（${mine.repo}）`, options);
        } else {
          const started = start(job.id, options);
          if (started) {
            if (lowers(started)) say('VM の実行中なので、優先度をさらに下げて流す');
            return started;
          }
        }
      }
      failures = 0;
    } catch (error) {
      // 取り合いで一度しくじっただけなら、次の回で見直す。
      failures += 1;
      if (failures >= 10) {
        say(`列を扱えないので、並ばずに始める（${error.message}）`);
        try {
          leave(job.id, { options });
        } catch {
          // 外せなくても、受け持ちのプロセスが終われば外れる。
        }
        return null;
      }
    }
    // 期限は、一度は番を見てから確かめる（待たない指定でも、空いていれば始まるように）。
    if (Date.now() >= deadline) {
      leave(job.id, { options });
      return undefined;
    }
    await sleep(Math.min(POLL_MS + Math.random() * (POLL_MS / 4), Math.max(0, deadline - Date.now())));
  }
}

// --- 知らせる ---

// 相談役（hub）が突き合わせで見る、マシンの通知に残す（restart-sessions skill）。無ければ何もしない。同じ知らせは1時間に1回。
async function notifyOnce(key, text, options = {}) {
  try {
    if (!locksOf(options).claim(RESOURCE, { ...options, session: 'heavy-queue', key, keepMs: 60 * MINUTE }).claimed) return;
    const client = path.join(__dirname, '..', '..', 'restart-sessions', 'scripts', 'lib', 'registry-client.mjs');
    const { callRegistry, localHost } = await import(pathToFileURL(client).href);
    callRegistry('notice', { machine: localHost(), kind: 'heavy-stuck', text, at: new Date().toISOString() });
  } catch {
    // 知らせを残せなくても、処理は続ける。
  }
}

// 動いている処理が見込みを大きく過ぎたら、一度だけ知らせる。止めはしない（持ち主の作業の途中を壊すため）。返すのは見張りを外す関数。
function watchOverrun(job, options = {}) {
  const usualLimit = job.usualMs ? Math.max(3 * job.usualMs, job.usualMs + 15 * MINUTE) : 0;
  const expectLimit = job.expectMs ? job.expectMs + 15 * MINUTE : 0;
  const limit = Math.max(usualLimit, expectLimit) || 90 * MINUTE;
  let timer;
  const idleNow = () => {
    try {
      return read(options).some((other) => other.id === job.id && isIdle(other, Date.now()));
    } catch {
      return false; // 列を読めなくても、流している処理を巻き込まない。
    }
  };
  const check = () => {
    // 枠を空けている間は知らせず、また動き出したときのために見直す。
    if (idleNow()) {
      timer = setTimeout(check, STUCK_MS);
      timer.unref();
      return;
    }
    void notifyOnce(`overrun-${job.id}`, `「${job.label ?? job.what}」（${job.repo}${job.name ? `、${job.name}` : ''}）が ${mins(limit)} 分たっても終わらず、枠を使い続けている。詰まっていないか、持ち主のセッションに聞く`, options);
  };
  timer = setTimeout(check, limit);
  timer.unref();
  return () => clearTimeout(timer);
}

// 重い処理より、ユーザーの操作を先に通す。子はこの優先度を引き継ぐ（Windows の「通常以下」も引き継がれる）。
function yieldToUser(pid = 0) {
  try {
    os.setPriority(pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    // 下げられなくても流す。
  }
}

// macOS だけにある。ほかの OS では、yieldToUser の優先度のまま流す。
const TASKPOLICY = '/usr/sbin/taskpolicy';
const lowers = (job) => Boolean(job?.besideVm) && fs.existsSync(TASKPOLICY);

// 番が来た処理を起動するコマンドと引数。VM の実行中に始めた短い処理は、QoS を utility に抑えて、VM に CPU を譲る。子孫も引き継ぐ。
// ADR: 優先度の値（yieldToUser）だけでは足りない。VM の本体も同じ値まで下がるので、短い処理と CPU を対等に取り合う。
// 2026-12-28 に 8コアの mac で測ると、VM の確認の時間は、抑えたビルドと並べて 1.06〜1.14倍、抑えない処理と重なって 1.5倍だった。
// taskpolicy は自分を置き換えて起動するので、pid・シグナル・終了コードは、直に起動したときと変わらない。
const lowered = (job, file, args) => (lowers(job) ? [TASKPOLICY, ['-c', 'utility', file, ...args]] : [file, args]);

// --- 見せる ---

const hhmm = (ms) => new Date(ms).toTimeString().slice(0, 5);
const mins = (ms) => Math.max(0, Math.round(ms / MINUTE));

function jobText(job) {
  const what = job.label && job.label !== job.what ? `「${job.label}」（${job.what}）` : `「${job.what}」`;
  return `[${job.id}] ${job.name && job.name !== job.repo ? `${job.name}（${job.repo}）` : job.repo}: ${what}`;
}

function statusText(jobs, config, diskGB, now) {
  const running = jobs.filter(isRunning);
  const waiting = jobs.filter(isWaiting);
  const order = turns(jobs, config, now);
  const lines = [
    `${os.hostname()}: 実行中 ${running.length}・順番待ち ${waiting.length}（枠: 合わせて ${SLOTS}、うち VM は 1 まで${config.big < SLOTS ? `・大きい処理は ${config.big} まで` : ''}）・ディスクの空き ${diskGB === null ? '測れない' : `${diskGB.toFixed(0)}GB`}`,
  ];
  if (running.length > 0) lines.push('実行中:');
  for (const job of running) {
    const late = job.expectEnd && job.expectEnd < now;
    const end = !job.expectEnd ? '終わりの見込みは分からない' : late ? `見込みを ${mins(now - job.expectEnd)} 分過ぎた` : `${hhmm(job.expectEnd)} ごろまで`;
    lines.push(`- ${jobText(job)} ${hhmm(job.started)} から ${mins(now - job.started)} 分・${end}${isSmall(job, now) ? '・短い処理' : ''}${isIdle(job, now) ? '・CPU をほとんど使っていないので、枠を空けている' : ''}`);
  }
  if (waiting.length > 0) lines.push('順番待ち（始まる順）:');
  waiting.forEach((job, i) => {
    const why = order.get(job.id).why ?? (job.note ? `枠は空いているが、${job.note}` : 'まもなく始まる');
    lines.push(`${i + 1}. ${jobText(job)} ${mins(now - job.since)} 分待っている・${why}${job.rank ? '・先頭へ動かした' : ''}${isSmall(job, now) ? '・短い処理' : ''}`);
  });
  return lines.join('\n');
}

// --- コマンド ---

function statusCommand(argv) {
  const diskGB = diskFreeGB(process.cwd());
  prune(read());
  const jobs = read();
  process.stdout.write(argv.includes('--json') ? `${JSON.stringify({ host: os.hostname(), config: configOf(), diskGB, jobs })}\n` : `${statusText(jobs, configOf(), diskGB, Date.now())}\n`);
  return 0;
}

function topCommand([id]) {
  const job = id && top(id);
  process.stdout.write(job ? `先頭へ動かした: ${jobText(job)}\n` : `順番待ちの処理に ${id ?? '(id なし)'} は無い\n`);
  return job ? 0 : 1;
}

// シェルを挟まずに起動できるか。Windows で起動できるのは .exe だけで、pnpm などの .cmd はシェルが要る。
function startsDirectly(name) {
  if (process.platform !== 'win32' || /\.exe$/i.test(name)) return true;
  return (process.env.PATH ?? '').split(path.delimiter).some((dir) => dir && fs.existsSync(path.join(dir, `${name}.exe`)));
}

// 止めるときにシェルの子孫まで届くよう、流す処理のプロセスグループを分ける（Windows には無い）。残った子孫が、空いた枠の外で動き続けないように。
const OWN_GROUP = process.platform !== 'win32';

// プロセスグループに知らせを送る（0 なら、いるかを見るだけ）。もう誰もいなければ false。
function signalGroup(pid, name) {
  try {
    return process.kill(-pid, name);
  } catch {
    return false;
  }
}

// 流している処理の子孫まで知らせを送る。Windows では、Ctrl+C とコンソールを閉じた知らせは同じコンソールの子孫にも直に届くので、
// 強制終了だけを受け持つ。シェルだけを先に終わらせると、子孫をたどれなくなる。Ctrl+C を無視する子孫は、シェルが先に終わると残りうる。
function signalTree(pid, name) {
  if (OWN_GROUP) signalGroup(pid, name);
  else if (name === 'SIGKILL') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 5000 });
}

// 止める知らせを受けた側が先に強制終了されても（hc kill は約1秒で強制終了する）、INTERRUPT_GRACE_MS の後に処理の子孫を強制終了する。
// 別のプロセスに任せないと、知らせを無視する処理が、列から外れた後も動き続ける（2026-12-30 に確かめた）。Windows では、hc が端末の子孫をまとめて止める。
function killLater(pid) {
  if (!OWN_GROUP) return;
  const guard = `const [pid, at] = process.argv.slice(1).map(Number); setInterval(() => { try { process.kill(-pid, Date.now() < at ? 0 : 'SIGKILL'); } catch { process.exit(); } }, 100);`;
  // 起動できなくても、受けた側が生きていれば自分で強制終了する。
  spawn(process.execPath, ['-e', guard, String(pid), String(Date.now() + INTERRUPT_GRACE_MS)], { detached: true, stdio: 'ignore' })
    .on('error', () => {})
    .unref();
}

// 止める知らせを送った処理を、INTERRUPT_GRACE_MS の後に子孫まで強制終了する手配をする。返すのはその時刻（drainGroup に渡す）。
function killAfterGrace(pid) {
  killLater(pid);
  setTimeout(() => signalTree(pid, 'SIGKILL'), INTERRUPT_GRACE_MS);
  return Date.now() + INTERRUPT_GRACE_MS;
}

// 止めた処理の子孫が片付くのを待つ。期限を過ぎたら強制終了する。残したまま枠を空けると、枠の外で動き続けるため。
async function drainGroup(pid, killAt) {
  if (!OWN_GROUP) return;
  while (signalGroup(pid, 0) && Date.now() < killAt) await sleep(100);
  signalGroup(pid, 'SIGKILL');
}

// シェルに貼っても1語のままになるよう、単一引用符で包む。
const shellQuote = (word) => `'${word.replace(/'/g, "'\\''")}'`;

async function runCommand(argv) {
  const at = argv.indexOf('--');
  const own = at < 0 ? argv : argv.slice(0, at);
  const command = at < 0 ? [] : argv.slice(at + 1);
  const value = (name) => (own.includes(name) ? own[own.indexOf(name) + 1] : undefined);
  const expect = value('--expect') === undefined ? undefined : Number(value('--expect'));
  if (command.length === 0 || (expect !== undefined && !(expect > 0))) {
    process.stderr.write('使い方: heavy-queue.cjs run [--label <用途>] [--expect <分>] -- <コマンド> [引数...]\n');
    return 2;
  }
  const say = (text) => process.stderr.write(`[heavy-queue] ${text}\n`);
  const abort = new AbortController();
  let child = null;
  let killAt = null;
  let interruptedBy = null;
  for (const name of ['SIGHUP', 'SIGINT', 'SIGTERM']) {
    process.on(name, () => {
      if (child) {
        signalTree(child.pid, name);
        killAt ??= killAfterGrace(child.pid);
        interruptedBy ??= name;
      } else abort.abort(Object.assign(new Error(`${name} を受けた`), { exitCode: signalExit(name) }));
    });
  }
  // 引数に空白があるもの（bash -c の後など）は、引用して1つのコマンドの文に戻す。
  const line = command.length === 1 ? command[0] : command.map((word) => (/^[\w@%+=:,./~-]+$/.test(word) ? word : shellQuote(word))).join(' ');
  // 1つにまとめたコマンドの文と、Windows の .cmd（pnpm など。直には起動できない）は、シェルに渡す。
  const { shellFor } = await import(pathToFileURL(path.join(__dirname, 'shell-choice.mjs')).href);
  const [file, args] = command.length === 1 || !startsDirectly(command[0]) ? shellFor(line, process.platform, process.env, fs.existsSync) : [command[0], command.slice(1)];
  let job;
  try {
    job = await takeTurn({ command: line, root: process.cwd(), label: value('--label'), session: process.env.CLAUDE_CODE_SESSION_ID, expectMs: expect && expect * MINUTE }, { say, signal: abort.signal });
  } catch (error) {
    say(error.message);
    return error.exitCode ?? 1;
  }
  const unwatch = job ? watchOverrun(job) : () => {};
  // 列を扱えなくても、コマンドの終了コードを返す（受け持ちのプロセスが終われば、列からも外れる）。
  const free = (code) => {
    unwatch();
    try {
      if (job) leave(job.id, { code });
    } catch {
      // 上のとおり。
    }
    job = null;
  };
  if (job) yieldToUser();
  const code = await new Promise((resolve) => {
    // グループを分けた処理は端末を読めないので、標準入力が端末のときは渡さない。
    child = spawn(...lowered(job, file, args), { stdio: [process.stdin.isTTY ? 'ignore' : 'inherit', 'inherit', 'inherit'], detached: OWN_GROUP, env: job ? { ...process.env, [TICKET]: job.id } : process.env });
    child.on('error', (error) => {
      say(`起動できない: ${error.message}`);
      resolve(127);
    });
    child.on('exit', (exit, name) => {
      // 止めた回は、後片付けして 0 で終わる処理でも、うまく終わった回にしない（長さを覚えず、呼んだ側にも止めたと返す）。
      const code = interruptedBy && (!exit || exit === STATUS_CONTROL_C_EXIT) ? signalExit(interruptedBy) : (exit ?? signalExit(name));
      if (killAt === null) resolve(code);
      else drainGroup(child.pid, killAt).then(() => resolve(code));
    });
  });
  free(code);
  return code;
}

if (require.main === module) {
  const [command, ...rest] = process.argv.slice(2);
  const commands = { status: statusCommand, top: topCommand, run: runCommand };
  if (!commands[command]) {
    process.stderr.write('status・run・top のどれかを書く\n');
    process.exitCode = 2;
  } else {
    Promise.resolve()
      .then(() => commands[command](rest))
      .then(
        (code) => process.exit(code),
        (error) => {
          process.stderr.write(`${error.message}\n`);
          process.exit(1);
        },
      );
  }
}

module.exports = { INTERRUPT_GRACE_MS, MINUTE, OWN_GROUP, SPLIT_MS, STATUS_CONTROL_C_EXIT, TARGET_MS, TICKET, configOf, currentTicket, describe, drainGroup, holdReason, idleJobs, isResident, join, killAfterGrace, leave, leaveOf, lowered, markIdle, median, prune, read, readJson, repoName, runsRoot, sampleCpu, shellQuote, signalExit, signalTree, start, takeTurn, tooLong, top, turns, update, watchOverrun, wouldWait, yieldToUser };
