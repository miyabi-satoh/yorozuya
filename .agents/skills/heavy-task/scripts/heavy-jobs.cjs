// 同じマシンで実行中の重い処理の一覧と、重い処理を始めるかをセッションが判断するための材料。
// hook（guard-heavy-commands.cjs）が、始めると決まった処理を先に一覧へ載せ、run-in-tab.mjs のタブの側が、処理の終わるまで載せておく。
// 一覧は ~/.claude/locks/heavy-jobs.json の1つのファイルで、読み書きの取り合いは machine-locks skill の取り合いのファイルで決める。
// ADR: 一覧に数の上限は持たない。重ねるかは、一覧と資源の様子を見たセッションが判断する（2026-12-22 のユーザーの決定）。
// 機械が止めるのは、メモリが尽きかけているときだけ（memoryOf の critical）。
//
// 一覧の1件:
//   { id, session, terminal, name, root, what, command, tab, since, until, pid?, process?, adopted?, label?, expectEnd? }
//   - 始めるところ（hook が載せ、まだ処理が始まっていない）は、持ち主の Claude Code（pid）と until で生死を見る。
//   - 始まった処理（タブの側が引き取った。adopted）は、タブの側のプロセス（process）が生きているかで見る。until は上限。

const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const RESOURCE = 'heavy-jobs';
const GIB = 1024 ** 3;

// 一覧を見て重い処理を始めるまでのあいだに、ほかのセッションが同じ一覧を見て始めるのを防ぐため、始めると決めた時点で載せる。
// タブで流すものは、タブの側が引き取るまでの間（ふつうは数秒）。引き取られないまま切れたら、始まらなかったとみなす。
const RESERVE_TAB_MS = 5 * 60 * 1000;
// タブの側が引き取った処理の上限。生死はプロセスで見るので、pid の使い回しで残り続けないためだけの長さ。
const ADOPTED_CAP_MS = 24 * 60 * 60 * 1000;
// タブへ渡すと決めてから、待つ側が予約を見つけるまで（ふつうは1秒ほど）より十分に長く。
const STALE_TAB_MS = 30 * 1000;

// 鍵の土台（machine-locks skill）。同じリポジトリの隣の skill にある。無ければ一覧を使わない。
function loadLocks() {
  try {
    return require(path.join(__dirname, '..', '..', 'machine-locks', 'scripts', 'locks.cjs'));
  } catch {
    return null;
  }
}

function jobsFile(locks, options) {
  return locks.lockPath(RESOURCE, options);
}

function readAll(locks, options) {
  try {
    const value = JSON.parse(fs.readFileSync(jobsFile(locks, options), 'utf8'));
    return Array.isArray(value) ? value.filter((job) => job && typeof job.id === 'string' && typeof job.session === 'string' && typeof job.until === 'number') : [];
  } catch {
    return [];
  }
}

function alive(locks, job, options, now) {
  if (Number.isInteger(job.process)) return now < job.until && locks.pidAlive(job.process);
  if (now >= job.until) return false;
  // 持ち主の Claude Code が落ちたと分かれば外す。分からなければ until まで載せる。
  return locks.holderAlive({ session: job.session, pid: job.pid }, options) !== false;
}

// 生きている処理を、始めた順に返す。
function list(options = {}) {
  const locks = options.locks ?? loadLocks();
  if (!locks) return null;
  const now = options.now ?? Date.now();
  return readAll(locks, options)
    .filter((job) => alive(locks, job, options, now))
    .sort((a, b) => a.since - b.since);
}

// 一覧を書き換える。生きていないものは書くときに落とす。
function change(locks, options, fn) {
  const now = options.now ?? Date.now();
  return locks.withMutex(RESOURCE, options, () => {
    const jobs = readAll(locks, options).filter((job) => alive(locks, job, options, now));
    const result = fn(jobs, now);
    fs.mkdirSync(path.dirname(jobsFile(locks, options)), { recursive: true });
    locks.writeAtomic(jobsFile(locks, options), JSON.stringify(result.jobs));
    return result.value;
  });
}

const newId = (taken) => {
  for (;;) {
    const id = crypto.randomBytes(3).toString('hex').slice(0, 4);
    if (!taken.has(id)) return id;
  }
};

const sameSession = (job, session) => job.session === session || job.session.startsWith(`${session}:`);

// 始めると決めた処理を載せる。mode:
//   quiet: ほかに実行中の重い処理が無いときだけ載せる（資源は呼ぶ側が測って、空いていると決めた）。
//   seen:  seen（セッションが判断のときに見た id）に無い処理が増えていなければ載せる。終わったものは減っていてよい。
//   force: いつでも載せる（ユーザーが強行を認めたとき）。
// 載せなかったときは { ok: false, jobs }。載せたら { ok: true, job, jobs }（jobs は自分の前に動いていたもの）。
// 同じセッションの前景で流した処理は、新しい処理を出した時点で終わっているので外す。同じセッションのタブの予約のうち、
// 待つ側が見つけないまま STALE_TAB_MS を過ぎたものも、始まらなかったので外す（それより新しいものは、並べて出した処理の予約なので残す）。
function admit(options) {
  const locks = options.locks ?? loadLocks();
  if (!locks) return null;
  return change(locks, options, (current, now) => {
    const stale = (job) => job.foreground || (job.tab && !job.claimed && now - job.since > STALE_TAB_MS);
    const jobs = current.filter((job) => !(job.session === options.session && !job.adopted && stale(job)));
    const added = options.seen ? jobs.filter((job) => !options.seen.includes(job.id)) : jobs;
    const ok = options.mode === 'force' || (options.mode === 'seen' ? added.length === 0 : jobs.length === 0);
    if (!ok) return { jobs: current, value: { ok: false, jobs, added } };
    const job = {
      id: newId(new Set(current.map((j) => j.id))),
      session: options.session,
      ...(options.terminal ? { terminal: options.terminal } : {}),
      ...(options.name ? { name: options.name } : {}),
      root: options.root,
      what: options.what,
      ...(options.command ? { command: options.command } : {}),
      tab: Boolean(options.tab),
      ...(options.foreground ? { foreground: true } : {}),
      since: now,
      until: now + options.ms,
    };
    const pid = locks.claudePidOf(options.session.split(':')[0], options);
    if (pid !== undefined) job.pid = pid;
    return { jobs: [...jobs, job], value: { ok: true, job, jobs } };
  });
}

// run-in-tab.mjs の待つ側が、自分のセッションの予約を探して延ばす。id を渡せばその予約、無ければ同じコマンドの予約、
// それも無ければ最後の予約（引用の書き方で、hook の読んだコマンドと形が違うことがあるため）。見つからなければ null。
function claimTab(options) {
  const locks = options.locks ?? loadLocks();
  if (!locks || !options.session) return null;
  return change(locks, options, (jobs, now) => {
    const mine = jobs.filter((job) => !job.adopted && (options.id ? job.id === options.id : job.tab && !job.claimed && sameSession(job, options.session)));
    const job = mine.find((j) => j.command === options.command) ?? mine.at(-1);
    if (!job) return { jobs, value: null };
    job.until = now + RESERVE_TAB_MS;
    job.claimed = true;
    return { jobs, value: job.id };
  });
}

// タブの側（runner）が処理を始めたときに引き取る。予約が切れていれば、渡された中身で載せ直す（処理は始まっているので）。
function adopt(id, fields, options = {}) {
  const locks = options.locks ?? loadLocks();
  if (!locks) return null;
  return change(locks, options, (jobs, now) => {
    let job = jobs.find((j) => j.id === id);
    if (!job) {
      job = { id, session: fields.session ?? 'unknown', root: fields.root ?? '', what: fields.what ?? '(重い処理)', tab: true, since: now };
      jobs.push(job);
    }
    Object.assign(job, {
      adopted: true,
      process: fields.process,
      until: now + ADOPTED_CAP_MS,
      ...(fields.label ? { label: fields.label } : {}),
      expectEnd: fields.expectMs ? now + fields.expectMs : null,
    });
    delete job.pid;
    return { jobs, value: job };
  });
}

function end(id, options = {}) {
  const locks = options.locks ?? loadLocks();
  if (!locks) return null;
  return change(locks, options, (jobs) => ({ jobs: jobs.filter((job) => job.id !== id), value: jobs.some((job) => job.id === id) }));
}

// --- 資源の様子 ---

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

function run(file, args) {
  const result = spawnSync(file, args, { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] });
  return result.status === 0 ? result.stdout : null;
}

// メモリの空き。available は使える量の見積もり（macOS は memory_pressure の free percentage から、Linux は MemAvailable、Windows は使えるページ）。
// level は macOS の OS の判定（kern.memorystatus_vm_pressure_level。1 正常・2 注意・4 危険）で、ほかの OS では null。
// GUARD_HEAVY_MEMORY (テスト専用。JSON の { total, available, level }) があれば、測らずにその値を使う。
function memoryRaw() {
  const fixed = process.env.GUARD_HEAVY_MEMORY;
  if (fixed) {
    try {
      return JSON.parse(fixed);
    } catch {
      // 読めなければ測る。
    }
  }
  const total = os.totalmem();
  if (process.platform === 'darwin') {
    const pct = Number(/free percentage:\s*(\d+)%/.exec(run('/usr/bin/memory_pressure', ['-Q']) ?? '')?.[1]);
    const level = Number(run('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level']));
    return { total, available: Number.isFinite(pct) ? (total * pct) / 100 : null, level: [1, 2, 4].includes(level) ? level : null };
  }
  if (process.platform === 'linux') {
    try {
      const kb = Number(/^MemAvailable:\s+(\d+)/m.exec(fs.readFileSync('/proc/meminfo', 'utf8'))?.[1]);
      if (Number.isFinite(kb)) return { total, available: kb * 1024, level: null };
    } catch {
      // 読めなければ os.freemem に任せる。
    }
  }
  return { total, available: os.freemem(), level: null };
}

// ADR: どう判断しても重ねない線（critical）は、Claude Code がバックグラウンドの処理を打ち切り始める線に合わせる。
// macOS は OS の判定が危険（4）のとき、ほかは空きが 10% 未満かつ 4 GiB 未満のとき（Claude Code の Linux の線。Windows にも同じ線を使う）。
// ここを越えて重ねると、打ち切りかスワップで、実行中の処理まで落ちるか止まるため。
// 判断を求める線（tight）は、重い処理1つ（e2e のワーカーや VM）が使う 2 GiB ほどが空いていないとき（macOS は OS の判定が注意以上のときも）。
const MEMORY_FLOOR = 2 * GIB;
function memoryOf(raw = memoryRaw()) {
  const { total, available, level } = raw;
  const known = Number.isFinite(available) && Number.isFinite(total) && total > 0;
  const critical = level === 4 || (level == null && known && available < total * 0.1 && available < 4 * GIB);
  const tight = critical || (level != null && level >= 2) || (known && available < MEMORY_FLOOR);
  return { total: Number.isFinite(total) ? total : null, available: known ? available : null, level: level ?? null, critical, tight };
}

// 重い処理を、判断を求めずに始めてよい CPU の空き。
const CPU_IDLE_MIN = 10;

async function measure() {
  const idle = await cpuIdlePercent();
  const load = process.platform === 'win32' ? null : os.loadavg();
  return { idle, cpus: os.availableParallelism?.() ?? os.cpus().length, load, memory: memoryOf() };
}

const roomy = (measured) => (measured.idle === null || measured.idle >= CPU_IDLE_MIN) && !measured.memory.tight;

// --- 同じマシンのセッション ---

// hc の端末の一覧から、このマシンの端末を返す。hc の端末の中でなければ null。
// CLAUDE*・HERDR_* は外して呼ぶ（core が動いていなければ hc がその環境で core を起動するため。run-in-tab.mjs の hcEnv と同じ）。
function terminals() {
  if (!process.env.HC_TERMINAL_ID) return null;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CLAUDE|HERDR_)/.test(key)));
  const result = spawnSync('hc', ['ls', '--json'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], env });
  if (result.status !== 0) return null;
  try {
    return (JSON.parse(result.stdout).terminals ?? []).filter((t) => typeof t.address === 'string' && !t.address.includes('/'));
  } catch {
    return null;
  }
}

// --- 材料の文 ---

const STATUS = { working: '作業中', blocked: '入力待ち', idle: '待機', done: '完了' };
const hhmm = (ms) => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};
const gib = (bytes) => `${(bytes / GIB).toFixed(1)} GiB`;
const minutes = (ms) => Math.max(0, Math.round(ms / 60000));

function repoName(root) {
  const worktree = /[\\/]([^\\/]+)[\\/]\.claude[\\/]worktrees[\\/]([^\\/]+)/.exec(root ?? '');
  return worktree ? `${worktree[1]} の worktree ${worktree[2]}` : path.basename(root ?? '') || '(場所不明)';
}

function machineLine(measured) {
  const { idle, cpus, load, memory } = measured;
  const cpu = idle === null ? 'CPU の空きは測れなかった' : `CPU の空き ${idle.toFixed(0)}%`;
  const loadText = load ? `・ロードアベレージ ${load[0].toFixed(1)}（1分）` : '';
  const level = memory.level == null ? '' : `、OS の判定: ${{ 1: '正常', 2: '注意', 4: '危険' }[memory.level]}`;
  const mem = memory.available == null ? 'メモリの空きは測れなかった' : `メモリの空き ${gib(memory.available)} / ${gib(memory.total)}${level}`;
  return `このマシン: ${cpu}（${cpus} 論理 CPU${loadText}）・${mem}`;
}

function jobLine(job, names, self, now) {
  const who = (job.terminal && names.get(job.terminal)) || job.name || repoName(job.root);
  const mine = self && job.session === self ? '（このセッション）' : '';
  const what = job.label && job.label !== job.what ? `「${job.label}」（${job.what}）` : `「${job.what}」`;
  let end;
  if (!job.adopted && job.tab) end = '始めるところ';
  else if (job.expectEnd) end = job.expectEnd > now ? `見込みの終わり ${hhmm(job.expectEnd)}` : `見込みを ${minutes(now - job.expectEnd)} 分過ぎた`;
  else if (job.adopted) end = '見込みの終わりは不明';
  else end = `${hhmm(job.until)} に一覧から外れる`;
  const where = repoName(job.root) === who ? '' : `（${repoName(job.root)}）`;
  return `- ${who}${mine}${where}: ${what} ${hhmm(job.since)} から（${minutes(now - job.since)} 分）・${end}`;
}

// セッションが判断に使う材料。jobs は実行中の重い処理、self は自分のセッション。
function materials({ jobs, measured, terms, self, selfTerminal, now = Date.now() }) {
  const names = new Map((terms ?? []).map((t) => [t.address, t.name]));
  const lines = [machineLine(measured)];
  if (jobs === null) lines.push('実行中の重い処理の一覧は読めなかった（machine-locks skill が隣に無い）。');
  else if (jobs.length === 0) lines.push('実行中の重い処理: なし');
  else lines.push(`実行中の重い処理（${jobs.length}件）:`, ...jobs.map((job) => jobLine(job, names, self, now)));
  if (terms) {
    const busy = new Set((jobs ?? []).map((job) => job.terminal).filter(Boolean));
    const sessions = terms
      .filter((t) => t.agent === 'claude-code')
      .map((t) => `${t.name}${t.address === selfTerminal ? '（自分）' : ''} ${STATUS[t.status] ?? t.status ?? '状態不明'}${busy.has(t.address) ? '（重い処理あり）' : ''}`);
    lines.push(`同じマシンのセッション: ${sessions.join('・') || 'なし'}`);
  }
  return lines.join('\n');
}

module.exports = { RESOURCE, CPU_IDLE_MIN, list, admit, claimTab, adopt, end, measure, memoryOf, roomy, terminals, materials, loadLocks, repoName };
