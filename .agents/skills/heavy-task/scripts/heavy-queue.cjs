#!/usr/bin/env node
// マシンに1つの、重い処理の列。並んだ順に、空いた枠の数だけ始める。始めるかは、セッションでなくここの決まりが決める。
//
// 列は ~/.claude/locks/heavy-queue.json の1つのファイルで、常駐するプロセスは無い。並んだ処理を受け持つプロセス
// （run-in-tab.mjs のタブの側・下の run・vm-checks の流し手）が、それぞれ列を見に来て、自分の番なら始める。
// 読み書きの取り合いは machine-locks skill の withMutex で決める。受け持ちのプロセスが落ちたものは、列から外れたとみなす。
//
// 始める決まり:
// - 枠。大きい処理は big 個まで、短い処理（ふだん SMALL_MS より短く終わると分かっているもの）は small 個まで。始めてから終わるまで
//   枠を使うので、始めた直後でまだ負荷に出ていない処理も数える。VM は、そのうち ~/.claude/vm-checks.json の max 個まで。
// - 測った値（メモリ・CPU・ディスク）は、枠が空いているときに、始めるのを遅らせるためだけに使う。値に余裕があっても枠は増えない。
//
// 使い方:
//   node heavy-queue.cjs status [--json]        実行中の処理・順番待ちの処理・マシンの様子
//   node heavy-queue.cjs run [--label <用途>] [--expect <分>] -- <コマンド> [引数...]   （'<コマンドの文>' を1つ渡せばシェルで流す）
//                                               列に並び、番が来たらその場で流す（終了コードはコマンドのもの）
//   node heavy-queue.cjs top <id>               待っている処理を先頭へ移す（ユーザーが急ぐと言ったときだけ）
//
// 設定（無くてよい）: ~/.claude/heavy-queue.json
//   { "big": 1, "small": 1, "memoryFloorMB": 2048, "vmMemoryFloorMB": 4548, "diskFloorGB": 5, "light": ["node x.mjs"], "topFrom": ["~/hub"] }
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
const MB = 1024 ** 2;
const GB = 1000 ** 3;
const MINUTE = 60 * 1000;

const SMALL_MS = 3 * MINUTE;
// HEAVY_QUEUE_POLL_MS・HEAVY_QUEUE_SETTLE_MS はテスト専用。
const POLL_MS = Number(process.env.HEAVY_QUEUE_POLL_MS) || 2000;
// ADR: 測った値で待たせた後は、この間ずっと足りているときに始める（一瞬の値で始めないため）。一度も待たせていなければ、すぐ始める。
const SETTLE_MS = Number(process.env.HEAVY_QUEUE_SETTLE_MS) || 30 * 1000;
// CPU が埋まっていても遅くなるだけなので、列の外の処理が続くときは、この長さで待つのをやめる。
const CPU_WAIT_MS = 10 * MINUTE;
// メモリの下限に届かないまま待つ長さ。ふだんの使い方で下限に届かないマシンで、列が止まったままにならないように。尽きかけていれば、過ぎても始めない。
const MEMORY_WAIT_MS = 30 * MINUTE;
// 列でほかに実行中のものが無いときの、同じ長さ。足りないのは常駐するアプリの分なので、待っても空く見込みが小さい（2026-12-22 に、何も実行していないのに VM の下限に届かないマシンがあった）。
const LONE_MEMORY_WAIT_MS = 5 * MINUTE;
const CPU_IDLE_MIN = 10;
// 始めたばかりの大きい処理は、使うメモリがまだ空きの値に出ていない。この間は、使う見込みを空きから引く。
const SETTLING_JOB_MS = 2 * MINUTE;
const JOB_MB = 2048;
const VM_MB = 4096;
// VM を起動すると減るホストの空き（4 GiB の macOS の VM で、約 2.4 GiB と測った）。
const VM_EXTRA_MB = 2500;
// 枠が空いているのに始められないまま、これだけたったら知らせる。
const STUCK_MS = 15 * MINUTE;
// 見込みを過ぎた VM・流し手の落ちた VM を、待つ側が止めに行く間隔（vm-checks skill）。
const REAP_MS = MINUTE;
// 終わらずに動き続けるもの（開発サーバー）が枠を使う長さ。始めのビルドと起動に足りる長さにする。HEAVY_QUEUE_RESIDENT_MS はテスト専用。
const RESIDENT_HOLD_MS = Number(process.env.HEAVY_QUEUE_RESIDENT_MS) || 3 * MINUTE;
// 止める知らせを無視する処理は、この後で強制終了する。
const INTERRUPT_GRACE_MS = 5000;
// Windows で、Ctrl+C かタブを閉じた知らせで終わった子の終了コード。そのまま返すと 58 に丸められ、普通の失敗に見える。
const STATUS_CONTROL_C_EXIT = 0xc000013a;
// 落ちた処理の pid がほかのプロセスに使い回されていないかを、待つ側が見る間隔。
const PRUNE_MS = 10 * MINUTE;
const RUNS_KEPT = 5;
const KEYS_KEPT = 500;

// 鍵の土台（machine-locks skill）。同じリポジトリの隣の skill にある。
function loadLocks() {
  return require(path.join(__dirname, '..', '..', 'machine-locks', 'scripts', 'locks.cjs'));
}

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

// ADR: 大きい処理の枠は、メモリが 12 GiB より少ないマシンで 1、ほかで 2 を既定にする。VM・e2e・全体のビルドはどれも 2〜4 GiB を使い、
// 8 GiB のマシンでは2つ重ねるとスワップで詰まり、16 GiB のマシンでは2つまで重ねると待ちがほとんど出ない（2026-12-22 に、3台の記録で見積もった）。
// 始める前に要るメモリの空きの既定は、総メモリの4分の1（2 GiB 以上）。16 GiB のマシンで、空きが 4 GiB ほどのときに VM と全体のビルドが
// 重なり、空きが 0.6 GiB まで減った（2026-12-22 に実際に起きた）。VM には、起動すると減る分を足す。
function configOf(options = {}) {
  const raw = readJson(path.join(homeOf(options), '.claude', 'heavy-queue.json')) ?? {};
  const vm = readJson(path.join(homeOf(options), '.claude', 'vm-checks.json'))?.max;
  const memoryFloorMB = atLeast(raw.memoryFloorMB, 0, Math.max(2048, Math.round(os.totalmem() / MB / 4)));
  return {
    big: atLeast(raw.big, 1, os.totalmem() < 12 * 1024 * MB ? 1 : 2),
    small: atLeast(raw.small, 0, 1),
    vm: atLeast(vm, 1, 1),
    memoryFloorMB,
    vmMemoryFloorMB: atLeast(raw.vmMemoryFloorMB, 0, memoryFloorMB + VM_EXTRA_MB),
    diskFloorGB: atLeast(raw.diskFloorGB, 0, 5),
    light: Array.isArray(raw.light) ? raw.light : [],
    topFrom: Array.isArray(raw.topFrom) ? raw.topFrom.filter((dir) => typeof dir === 'string') : [],
  };
}

// --- 列 ---
// 1件: { id, seq, rank?, state: waiting|running, process, size, vm, keys, run, loose?, repo, what, label, root, session, name, since, started?, expectEnd?, note? }

const isJob = (job) => job && typeof job.id === 'string' && Number.isInteger(job.process) && typeof job.seq === 'number';

function read(options = {}) {
  const jobs = readQueue(queueFile(options))?.jobs;
  const locks = locksOf(options);
  return (Array.isArray(jobs) ? jobs : []).filter((job) => isJob(job) && locks.pidAlive(job.process)).sort(byOrder);
}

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

// 短い処理として数えるか。短いはずの処理が長引いたら、大きい処理として数え直す。VM は短くてもメモリを大きく取るので、大きい処理に数える。
const isSmall = (job, now) => job.size === 'small' && !job.vm && !(job.state === 'running' && now - job.started > SMALL_MS);

// 待っている処理のうち、枠が空いていて始めてよいものを決める。返すのは id から { ok, why } への Map。
// 前の処理が、枠はあるのに測った値で待っていても、その枠は後ろの処理に渡さない（追い越され続けて始まらなくなるため）。
// VM の数だけで待っている処理は、枠を使わないので、後ろの処理が先に始まってよい。
function turns(jobs, config, now) {
  const running = jobs.filter((job) => job.state === 'running');
  const waiting = jobs.filter((job) => job.state !== 'running');
  let small = running.filter((job) => isSmall(job, now)).length;
  let big = running.length - small;
  let vms = running.filter((job) => job.vm).length;
  const bigWaits = waiting.some((job) => !isSmall(job, now));
  const result = new Map();
  for (const job of waiting) {
    const full = big + small >= config.big + config.small;
    let why = null;
    if (isSmall(job, now)) {
      // 大きい処理が待っていなければ、短い処理は空いている枠をどれも使ってよい。
      if (full || (small >= config.small && bigWaits)) why = '短い処理の枠が空くのを待っている';
      else small += 1;
    } else if (job.vm && vms >= config.vm) why = 'ほかの VM が終わるのを待っている';
    else if (full || big >= config.big) why = '大きい処理の枠が空くのを待っている';
    else {
      big += 1;
      if (job.vm) vms += 1;
    }
    result.set(job.id, { ok: why === null, why });
  }
  return result;
}

function join(fields, options = {}) {
  const now = nowOf(options);
  return change(options, (jobs) => {
    let id;
    do id = crypto.randomBytes(3).toString('hex').slice(0, 4);
    while (jobs.some((job) => job.id === id));
    const job = { ...fields, id, seq: Math.max(now, ...jobs.map((other) => other.seq + 1)), state: 'waiting', since: now };
    jobs.push(job);
    return job;
  });
}

// 列のファイルが消されたときに、同じ番号と順番で並び直す。
function rejoin(job, options = {}) {
  change(options, (jobs) => {
    if (!jobs.some((other) => other.id === job.id)) jobs.push(job);
  });
}

// 自分の番なら始める。見てから始めるまでの間に番が変わっていたら始めない。hold は、始めるのを遅らせる理由を返す関数
// （2つの処理が同じ空きを見て、同時に始めないよう、ほかの処理が始めた後の列で見直す）。
function start(id, options = {}, hold = () => null) {
  const now = nowOf(options);
  return change(options, (jobs) => {
    const job = jobs.find((other) => other.id === id);
    if (!job || job.state === 'running') return job ?? null;
    if (!turns(jobs, configOf(options), now).get(id).ok || hold(job, jobs)) return null;
    job.state = 'running';
    job.started = now;
    delete job.note;
    const length = job.usualMs ?? job.expectMs;
    if (length) job.expectEnd = now + length;
    return job;
  });
}

// 列から外す。started と code を渡すと（終わった処理）、うまく終わったときの長さを覚える。
function leave(id, { code, options = {} } = {}) {
  const now = nowOf(options);
  const job = change(options, (jobs) => {
    const at = jobs.findIndex((other) => other.id === id);
    return at < 0 ? null : jobs.splice(at, 1)[0];
  });
  if (job?.started !== undefined && code === 0) remember(job, now - job.started, options);
  // VM を使うことは、失敗した回からも覚える。次から、始める前に VM の数とメモリを見られるように。
  else if (job?.started !== undefined && job.vm) remember(job, null, options);
  return job;
}

// 受け持ちのプロセスがその pid の処理を外す（vm-checks の流し手。長さは、うまく終わったか分からないので覚えない）。
function leaveOf(pid, options = {}) {
  return change(options, (jobs) => {
    const at = jobs.findIndex((other) => other.process === pid);
    return at < 0 ? null : jobs.splice(at, 1)[0];
  });
}

// 動いてからの秒数。読めなければ null。
function processAgeSeconds(pid) {
  if (process.platform === 'win32') {
    const text = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `[int]((Get-Date) - (Get-Process -Id ${pid} -ErrorAction Stop).StartTime).TotalSeconds`]);
    return text === null || !/^\d+$/.test(text.trim()) ? null : Number(text.trim());
  }
  // [[日-]時:]分:秒
  const match = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec((run('ps', ['-o', 'etime=', '-p', String(pid)]) ?? '').trim());
  return match ? (Number(match[1] ?? 0) * 24 + Number(match[2] ?? 0)) * 3600 + Number(match[3]) * 60 + Number(match[4]) : null;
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
  if (gone.length > 0) change(options, (current) => gone.forEach(({ id }) => {
    const at = current.findIndex((job) => job.id === id);
    if (at >= 0) current.splice(at, 1);
  }));
  return gone.length;
}

function update(id, fields, options = {}) {
  return change(options, (jobs) => {
    const job = jobs.find((other) => other.id === id);
    if (job) Object.assign(job, fields);
    return job ?? null;
  });
}

function top(id, options = {}) {
  return change(options, (jobs) => {
    const job = jobs.find((other) => other.id === id && other.state !== 'running');
    if (!job) return null;
    job.rank = Math.max(0, ...jobs.map((other) => other.rank ?? 0)) + 1;
    return job;
  });
}

// この環境が、列に並んで始まった処理の中なら、その処理。
function currentTicket(options = {}) {
  const id = process.env[TICKET];
  return id ? (read(options).find((job) => job.id === id && job.state === 'running') ?? null) : null;
}

// --- ふだんの長さ ---
// { "<run>": { runs: [ミリ秒, …（新しい順に RUNS_KEPT 個）], at, vm? } }。失敗した回は、途中で終わって短いので覚えない。
// 失敗が終了コードに出ないコマンド（cargo test | tail など）の短い回も、失敗かもしれないので覚えない。

// 長さを覚える単位。絞ったテストの長さで全体のテストを短いとみなさないよう、場所とコマンドの全体で見分ける（出力の扱いだけの違いは除く）。
// コマンドには秘密の値が入りうるので、ハッシュにして残す。
function runId(repo, root, command) {
  const plain = command
    .replace(/\s*2>&1/g, '')
    .replace(/(?:\s*\|\s*(?:tail|head|tee|grep)\b[^|;&\n]*)+$/, '')
    .replace(/[^\S\n]+/g, ' ')
    .trim();
  const top = repoRoot(root);
  return crypto.createHash('sha256').update(JSON.stringify([repo, top ? path.relative(top, root) : root, plain])).digest('hex').slice(0, 16);
}

function usual(run, options = {}) {
  const entry = readJson(historyFile(options))?.[run];
  return { ms: Array.isArray(entry?.runs) && entry.runs.length > 0 ? Math.max(...entry.runs) : null, vm: Boolean(entry?.vm) };
}

function remember(job, ms, options = {}) {
  if (!job.run) return;
  if (ms !== null && ms <= SMALL_MS && job.loose) ms = null;
  if (ms === null && !job.vm) return;
  const locks = locksOf(options);
  locks.withMutex(RESOURCE, options, () => {
    const history = readJson(historyFile(options)) ?? {};
    history[job.run] = { runs: [...(ms === null ? [] : [ms]), ...(history[job.run]?.runs ?? [])].slice(0, RUNS_KEPT), at: nowOf(options), ...(job.vm ? { vm: true } : {}) };
    const kept = Object.entries(history).sort(([, a], [, b]) => (b.at ?? 0) - (a.at ?? 0)).slice(0, KEYS_KEPT);
    locks.writeAtomic(historyFile(options), JSON.stringify(Object.fromEntries(kept)));
  });
}

// --- 測る ---

function cpuTotals() {
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    idle += cpu.times.idle;
    for (const time of Object.values(cpu.times)) total += time;
  }
  return { idle, total };
}

async function cpuIdlePercent() {
  const before = cpuTotals();
  await sleep(1000);
  const after = cpuTotals();
  const total = after.total - before.total;
  return total > 0 ? ((after.idle - before.idle) / total) * 100 : null;
}

function run(file, args) {
  const result = spawnSync(file, args, { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] });
  return result.status === 0 ? result.stdout : null;
}

// メモリの空き。available は使える量の見積もり（macOS は memory_pressure の free percentage から、Linux は MemAvailable、Windows は使えるページ）。
// critical は尽きかけているか。Claude Code がバックグラウンドの処理を打ち切り始める線に合わせる（macOS は OS の判定が危険（4）、
// ほかは空きが 10% 未満かつ 4 GiB 未満）。
function memory() {
  const totalMB = os.totalmem() / MB;
  if (process.platform === 'darwin') {
    const percent = Number(/free percentage:\s*(\d+)%/.exec(run('/usr/bin/memory_pressure', ['-Q']) ?? '')?.[1]);
    const level = Number(run('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level']));
    return { totalMB, availableMB: Number.isFinite(percent) ? (totalMB * percent) / 100 : null, critical: level === 4 };
  }
  let availableMB = os.freemem() / MB;
  if (process.platform === 'linux') {
    try {
      const kb = Number(/^MemAvailable:\s+(\d+)/m.exec(fs.readFileSync('/proc/meminfo', 'utf8'))?.[1]);
      if (Number.isFinite(kb)) availableMB = kb / 1024;
    } catch {
      // 読めなければ os.freemem に任せる。
    }
  }
  return { totalMB, availableMB, critical: availableMB < totalMB * 0.1 && availableMB < 4096 };
}

// 処理の場所とホームのあるボリュームの、少ないほうの空き。
function diskFreeGB(root) {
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

// HEAVY_QUEUE_MEASURE (テスト専用。下の形の JSON) があれば、測らずにその値を使う。
async function measure(root) {
  if (process.env.HEAVY_QUEUE_MEASURE) return JSON.parse(process.env.HEAVY_QUEUE_MEASURE);
  return { idle: await cpuIdlePercent(), ...memory(), diskGB: diskFreeGB(root) };
}

// 枠は空いているのに、測った値で始めるのを遅らせる理由。無ければ null。waited は枠が空いてから待った長さ。
function holdReason(job, jobs, measured, config, now, waited) {
  if (measured.critical) return 'メモリが尽きかけている';
  if (isSmall(job, now)) return null;
  if (measured.diskGB !== null && measured.diskGB < config.diskFloorGB) return `ディスクの空きが ${measured.diskGB.toFixed(1)}GB で、${config.diskFloorGB}GB を切っている`;
  const settling = jobs.filter((other) => other.state === 'running' && !isSmall(other, now) && now - other.started < SETTLING_JOB_MS);
  const promisedMB = settling.reduce((sum, other) => sum + (other.vm ? VM_MB : JOB_MB), 0);
  const floorMB = job.vm ? config.vmMemoryFloorMB : config.memoryFloorMB;
  const memoryWaitMs = jobs.some((other) => other.state === 'running') ? MEMORY_WAIT_MS : LONE_MEMORY_WAIT_MS;
  if (measured.availableMB !== null && measured.availableMB - promisedMB < floorMB && waited < memoryWaitMs) {
    const promised = promisedMB > 0 ? `（始めたばかりの処理が使う見込みの ${gib(promisedMB)} を引く前）` : '';
    return `メモリの空きが ${gib(measured.availableMB)}${promised} で、${gib(floorMB)} に足りない`;
  }
  if (measured.idle !== null && measured.idle < CPU_IDLE_MIN && waited < CPU_WAIT_MS) return `CPU の空きが ${measured.idle.toFixed(0)}% しかない`;
  return null;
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
  const kind = vm ? { queue: true, vm: true, keys: [`vm ${vm}`] } : classify(command, root, configOf(options).light);
  if (!kind.queue) return null;
  const repo = repoName(root);
  const run = runId(repo, root, vm ? `vm ${vm}` : command);
  const known = usual(run, options);
  const what = kind.keys.join(' + ') || command;
  return {
    repo,
    keys: kind.keys,
    run,
    ...(vm || exitTells(command, root) ? {} : { loose: true }),
    vm: kind.vm || known.vm,
    size: known.ms !== null && known.ms <= SMALL_MS ? 'small' : 'big',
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
async function wouldWait(fields, options = {}) {
  const now = nowOf(options);
  const jobs = read(options);
  const mine = { ...fields, id: '', seq: Infinity, state: 'waiting', process: process.pid };
  const config = configOf(options);
  const turn = turns([...jobs, mine], config, now).get('');
  return turn.ok ? holdReason(mine, jobs, await measure(fields.root), config, now, 0) : turn.why;
}

// 列に並び、自分の番が来て始めたら、その処理を返す。並ばなくてよいもの・もう並んだ処理の中では null。
// say は待っている間の知らせの出し先。signal が中断されたら、列から外れて投げる。deadline（Unix ミリ秒）を過ぎたら、外れて undefined を返す。
// ADR: 列を扱えないとき（ファイルを書けない・machine-locks が無い）は、並ばずに始める。列の不具合で、どの作業も止まらないように。
async function takeTurn(input, { say = () => {}, signal, deadline = Infinity, options = {} } = {}) {
  let job;
  try {
    if (currentTicket(options)) return null;
    const fields = describe(input, options);
    if (!fields) return null;
    job = join({ ...fields, process: input.process ?? process.pid }, options);
  } catch (error) {
    say(`列を使えないので、並ばずに始める（${error.message}）`);
    return null;
  }
  let shown = '';
  let openSince = null;
  let held = false;
  let clearSince = null;
  let failures = 0;
  let prunedAt = Date.now();
  let reapedAt = 0;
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
    try {
      const now = Date.now();
      let jobs = read(options);
      if (now - prunedAt >= PRUNE_MS) {
        prunedAt = now;
        if (prune(jobs, options) > 0) jobs = read(options);
      }
      const mine = jobs.find((other) => other.id === job.id);
      if (!mine) {
        // 列のファイルが消された・壊れたときは、並び直す。
        rejoin(job, options);
        continue;
      }
      const config = configOf(options);
      const turn = turns(jobs, config, now).get(job.id);
      if (!turn.ok) {
        [openSince, clearSince, held] = [null, null, false];
        if (now - reapedAt >= REAP_MS && jobs.some((other) => other.vm && other.state === 'running')) {
          reapedAt = now;
          reapVms(options);
        }
        const ahead = jobs.filter((other) => other.state !== 'running' && byOrder(other, mine) < 0).length;
        show(`${turn.why}（実行中 ${jobs.filter((other) => other.state === 'running').length}・自分の前に ${ahead}。列の id: ${job.id}）`);
      } else {
        openSince ??= now;
        const measured = await measure(input.root);
        const hold = (self, others) => holdReason(self, others, measured, config, Date.now(), now - openSince);
        const reason = hold(mine, jobs);
        if (reason) {
          [held, clearSince] = [true, null];
          show(`枠は空いているが、${reason}ので待っている（列の id: ${job.id}）`);
          if (mine.note !== reason) update(job.id, { note: reason }, options);
          if (now - openSince >= STUCK_MS) await notifyOnce('blocked', `重い処理を ${Math.round((now - openSince) / MINUTE)} 分始められない。${reason}。待っているのは「${mine.label ?? mine.what}」（${mine.repo}）`, options);
        } else {
          clearSince ??= now;
          // 測っている間に止められていたら、始めずに先頭の確かめに戻る。
          if (!signal?.aborted && (!held || now - clearSince >= SETTLE_MS)) {
            const started = start(job.id, options, hold);
            if (started) return started;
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
    await sleep(Math.min(POLL_MS + Math.random() * 500, Math.max(0, deadline - Date.now())));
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
  const timer = setTimeout(() => {
    void notifyOnce(`overrun-${job.id}`, `「${job.label ?? job.what}」（${job.repo}${job.name ? `、${job.name}` : ''}）が ${Math.round(limit / MINUTE)} 分たっても終わらず、枠を使い続けている。詰まっていないか、持ち主のセッションに聞く`, options);
  }, limit);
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

// --- 見せる ---

const gib = (mb) => `${(mb / 1024).toFixed(1)} GiB`;
const hhmm = (ms) => new Date(ms).toTimeString().slice(0, 5);
const mins = (ms) => Math.max(0, Math.round(ms / MINUTE));

function jobText(job) {
  const what = job.label && job.label !== job.what ? `「${job.label}」（${job.what}）` : `「${job.what}」`;
  return `[${job.id}] ${job.name && job.name !== job.repo ? `${job.name}（${job.repo}）` : job.repo}: ${what}`;
}

function statusText(jobs, config, measured, now) {
  const running = jobs.filter((job) => job.state === 'running');
  const waiting = jobs.filter((job) => job.state !== 'running');
  const order = turns(jobs, config, now);
  const memoryText = measured.availableMB === null ? '測れない' : `${gib(measured.availableMB)} / ${gib(measured.totalMB)}`;
  const lines = [
    `${os.hostname()}: 実行中 ${running.length}・順番待ち ${waiting.length}（枠: 大きい処理 ${config.big}・短い処理 ${config.small}）`,
    `CPU の空き ${measured.idle === null ? '測れない' : `${measured.idle.toFixed(0)}%`}・メモリの空き ${memoryText}${measured.critical ? '（尽きかけている）' : ''}・ディスクの空き ${measured.diskGB === null ? '測れない' : `${measured.diskGB.toFixed(0)}GB`}`,
  ];
  if (running.length > 0) lines.push('実行中:');
  for (const job of running) {
    const late = job.expectEnd && job.expectEnd < now;
    const end = !job.expectEnd ? '終わりの見込みは分からない' : late ? `見込みを ${mins(now - job.expectEnd)} 分過ぎた` : `${hhmm(job.expectEnd)} ごろまで`;
    lines.push(`- ${jobText(job)} ${hhmm(job.started)} から ${mins(now - job.started)} 分・${end}${isSmall(job, now) ? '・短い処理' : ''}`);
  }
  if (waiting.length > 0) lines.push('順番待ち（始まる順）:');
  waiting.forEach((job, i) => {
    const why = order.get(job.id).why ?? (job.note ? `枠は空いているが、${job.note}` : 'まもなく始まる');
    lines.push(`${i + 1}. ${jobText(job)} ${mins(now - job.since)} 分待っている・${why}${job.rank ? '・先頭へ動かした' : ''}${job.size === 'small' ? '・短い処理' : ''}`);
  });
  return lines.join('\n');
}

// --- コマンド ---

async function statusCommand(argv) {
  const measured = await measure(process.cwd());
  prune(read());
  const jobs = read();
  process.stdout.write(argv.includes('--json') ? `${JSON.stringify({ host: os.hostname(), config: configOf(), measured, jobs })}\n` : `${statusText(jobs, configOf(), measured, Date.now())}\n`);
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

// 流している処理の子孫まで知らせを送る。Windows では、Ctrl+C とコンソールを閉じた知らせは同じコンソールの子孫にも直に届くので、
// 強制終了だけを受け持つ。シェルだけを先に終わらせると、子孫をたどれなくなる。Ctrl+C を無視する子孫は、シェルが先に終わると残りうる。
function signalTree(pid, name) {
  try {
    if (OWN_GROUP) process.kill(-pid, name);
    else if (name === 'SIGKILL') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 5000 });
  } catch {
    // 既に終わっていてもよい。
  }
}

// 止めた処理の子孫が片付くのを待つ。期限を過ぎたら強制終了する。残したまま枠を空けると、枠の外で動き続けるため。
async function drainGroup(pid, killAt) {
  if (!OWN_GROUP) return;
  const send = (name) => {
    try {
      return process.kill(-pid, name);
    } catch {
      return false; // もう誰もいない。
    }
  };
  while (send(0) && Date.now() < killAt) await sleep(100);
  send('SIGKILL');
}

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
        if (killAt === null) setTimeout(() => signalTree(child.pid, 'SIGKILL'), INTERRUPT_GRACE_MS);
        killAt ??= Date.now() + INTERRUPT_GRACE_MS;
        interruptedBy ??= name;
      } else abort.abort(Object.assign(new Error(`${name} を受けた`), { exitCode: 128 + os.constants.signals[name] }));
    });
  }
  // 引数に空白があるもの（bash -c の後など）は、引用して1つのコマンドの文に戻す。
  const line = command.length === 1 ? command[0] : command.map((word) => (/^[\w@%+=:,./~-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`)).join(' ');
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
  if (job && isResident(line, process.cwd())) setTimeout(() => free(), RESIDENT_HOLD_MS).unref();
  const code = await new Promise((resolve) => {
    // グループを分けた処理は端末を読めないので、標準入力が端末のときは渡さない。
    child = spawn(file, args, { stdio: [process.stdin.isTTY ? 'ignore' : 'inherit', 'inherit', 'inherit'], detached: OWN_GROUP, env: job ? { ...process.env, [TICKET]: job.id } : process.env });
    child.on('error', (error) => {
      say(`起動できない: ${error.message}`);
      resolve(127);
    });
    child.on('exit', (exit, name) => {
      // 止めた回は、後片付けして 0 で終わる処理でも、うまく終わった回にしない（長さを覚えず、呼んだ側にも止めたと返す）。
      const code = interruptedBy && (!exit || exit === STATUS_CONTROL_C_EXIT) ? 128 + os.constants.signals[interruptedBy] : (exit ?? 128 + (os.constants.signals[name] ?? 0));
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

module.exports = { MINUTE, OWN_GROUP, RESIDENT_HOLD_MS, SMALL_MS, STATUS_CONTROL_C_EXIT, TICKET, configOf, currentTicket, describe, drainGroup, holdReason, isResident, join, leave, leaveOf, prune, read, remember, signalTree, start, statusText, takeTurn, top, turns, update, usual, watchOverrun, wouldWait, yieldToUser };
