#!/usr/bin/env node
// 同じマシンで同時に動かす VM の数を、machine-locks の鍵（vm-1 … vm-<max>）で決まった数までにする。
// 鍵を持つのは、VM を起動する流し手のスクリプトのプロセス（--pid）。セッションではない。
// 流し手が止めずに落ちた VM と、見込みの時刻（--minutes）を過ぎた VM は、次に鍵を取る流し手が止めてから鍵を外す。
//
// 起動の順番と、ほかの重い処理との重なりは、マシンの重い処理の列（heavy-task skill の heavy-queue.cjs）が決める。acquire は、鍵を取る前に
// 列に並び、番が来るのを待つ（もう列に並んで始まった処理の中なら、その枠で流す）。答えの ticket は、流し手が HEAVY_QUEUE_ID として
// ホストのコマンドに渡す列の番号。heavy-task が隣に無ければ、鍵だけで決める。
//
// 使い方（JSON を1行出す。待っている間の知らせは標準エラーへ）:
//   node vm-lock.cjs acquire --vm <名前> --pid <流し手の pid> --kind qemu|hyperv|tart [--pidfile <qemu・tart run の pidfile>]
//                            [--what <何をするか>] [--minutes <この回の長さ。既定 120>] [--wait <番を待つ分。既定 60>]
//   node vm-lock.cjs release --pid <流し手の pid> [--slot <枠>]
//   node vm-lock.cjs status
//   node vm-lock.cjs holds --pid <流し手の pid>（その流し手が今も鍵を持っているか。見込みを過ぎて刈られていれば false）
//   node vm-lock.cjs reap（持ち主の落ちた鍵と見込みを過ぎた鍵の VM を止め、鍵を外す）
// 共通: --max <数>（無ければ ~/.claude/vm-checks.json の max、それも無ければ 1）・--root <作業フォルダ>・--home <ホーム>（試すとき）
// 終了コード: 0 は答えを出したとき。1 は鍵を扱えなかったとき。2 は引数の誤り。3 は待っても番が来なかったとき。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const locks = require(path.join(__dirname, '..', '..', 'machine-locks', 'scripts', 'locks.cjs'));

const VM_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
// 流し手の pidfile のプロセスが VM を持つもの。
const PIDFILE_KINDS = new Set(['qemu', 'tart']);
const KINDS = new Set([...PIDFILE_KINDS, 'hyperv']);
const POLL_MS = 15 * 1000;
const NOTICE_MS = 60 * 1000;
const PID_STOP_MS = 10 * 1000;

const homeOf = (options) => options.home ?? os.homedir();
const sessionOf = (pid) => `vm-run-${pid}`;
// 番を待つ期限（Unix ミリ秒）。
const deadlineOf = (now, options) => now + (options.wait ?? 60) * 60 * 1000;

// 一度に動かせる VM の数。--max、~/.claude/vm-checks.json の max、1 の順に決める。
function maxSlots(options = {}) {
  if (options.max !== undefined) return options.max;
  try {
    const config = JSON.parse(fs.readFileSync(path.join(homeOf(options), '.claude', 'vm-checks.json'), 'utf8'));
    if (Number.isInteger(config?.max) && config.max > 0) return config.max;
  } catch {
    // 無い・読めない設定は既定にする。
  }
  return 1;
}

// 取ってよい枠は vm-1 … vm-<max>。見る枠は、それに加えて鍵のファイルが残る vm-<番号> のすべて
// （max を下げた後も、前の枠で動く VM を数え、落ちたら止めるため）。
const ownSlots = (options) => Array.from({ length: maxSlots(options) }, (_, i) => `vm-${i + 1}`);

function slotsOf(options) {
  const slots = new Set(ownSlots(options));
  try {
    for (const name of fs.readdirSync(locks.lockDir(options))) {
      const match = /^(vm-\d+)\.json$/.exec(name);
      if (match) slots.add(match[1]);
    }
  } catch {
    // 鍵のフォルダが無ければ、取ってよい枠だけ。
  }
  return [...slots].sort((a, b) => Number(a.slice(3)) - Number(b.slice(3)));
}

function readPid(file) {
  try {
    const pid = Number(fs.readFileSync(file, 'utf8').trim());
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

// pidfile の pid が、まだ VM のプロセス（qemu・tart run）として動いているか。pid が使い回されたほかのプロセスを止めないよう、名前まで見る。
function vmRunning(pid, name) {
  if (!locks.pidAlive(pid)) return false;
  if (process.platform === 'linux') {
    try {
      return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(name);
    } catch {
      return false;
    }
  }
  const ps = spawnSync('ps', ['-p', String(pid), '-o', 'comm='], { encoding: 'utf8' });
  return ps.status === 0 && ps.stdout.includes(name);
}

// 送れた（もう無かったときも）ら true。権限が無いなど送れなければ false で、待たずに止められなかったとする。
function signal(pid, name, kind) {
  try {
    process.kill(pid, name);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return true;
    process.stderr.write(`${kind}（pid ${pid}）に ${name} を送れなかった: ${error.message}\n`);
    return false;
  }
}

function waitGone(pid, kind, ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline && vmRunning(pid, kind)) locks.sleepSync(200);
  return !vmRunning(pid, kind);
}

// 鍵に書いた VM を止める。止まった（もともと止まっていた）ら true、止められなかったら false。
function stopVm(meta) {
  // tart run は、そのプロセスが VM を持ち、終わると VM も止まる。
  if (PIDFILE_KINDS.has(meta.kind)) {
    const pid = meta.pidfile ? readPid(meta.pidfile) : undefined;
    if (pid === undefined || !vmRunning(pid, meta.kind)) return true;
    if (!signal(pid, 'SIGTERM', meta.kind)) return false;
    if (waitGone(pid, meta.kind, PID_STOP_MS)) return true;
    if (!signal(pid, 'SIGKILL', meta.kind)) return false;
    return waitGone(pid, meta.kind, 5 * 1000);
  }
  if (meta.kind === 'hyperv') {
    if (process.platform !== 'win32') {
      process.stderr.write(`Hyper-V の VM ${meta.vm} は Windows でないので止められない\n`);
      return false;
    }
    if (!VM_NAME.test(String(meta.vm))) return false;
    // VM の一覧を読めて、その中に無い VM は止まっているものとみなす。一覧を読めない（権限・Hyper-V のサービス）ときと、
    // 止めた後に Off でないときは、止められなかったとする（動いている VM の枠を空けないため）。
    // ADR: qemu と違い、Hyper-V の VM は名前で指すので、pid の使い回しのような取り違えは起きない。
    const find = `try { $all = @(Get-VM -ErrorAction Stop) } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }; $vm = $all | Where-Object Name -eq '${meta.vm}'`;
    // FIX: Windows PowerShell はエラー文を OEM のコードページで書くので、UTF-8 で読めるよう出力の文字コードを決める。
    // 保存した状態（Saved）の VM は、電源を切る操作では Off にならないので、保存した状態を消す。
    // 文字コードの設定は、端末の無いプロセスで失敗しても止める処理に進む。
    const script = `try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}; ${find}; if (-not $vm) { exit 0 }; if ($vm.State -eq 'Saved') { Remove-VMSavedState -VM $vm -ErrorAction SilentlyContinue } else { Stop-VM -VM $vm -TurnOff -Force -ErrorAction SilentlyContinue }; ${find}; if (@($vm | Where-Object State -ne 'Off').Count -eq 0) { exit 0 } else { exit 1 }`;
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 120 * 1000, encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'] });
    if (result.status !== 0) process.stderr.write(`Hyper-V の VM ${meta.vm} を止められなかった（${result.error?.message ?? `終了コード ${result.status}`}）: ${(result.stderr ?? '').trim()}\n`);
    return result.status === 0;
  }
  return true;
}

// 効いていない鍵（持ち主が落ちた・見込みを過ぎた）の VM を止め、鍵を外す。外した鍵の一覧を返す。
// 見込みを過ぎて持ち主が生きているのは、流し手が固まったとみなす（--minutes はその回が終わるはずの長さ）。
// 止める間は、自分が片付け役としてその枠の鍵を持つ。2つの流し手が同じ鍵を同時に片付けて、片方が止めた後に
// 別の流し手が起動した VM を、遅れたもう片方が止めることのないように。止められなければ、片付け役の鍵を
// 残す。その鍵が REAPER_MS で切れるか、このプロセスが終わるまでは VM が動いているものとして数え、その後の回で止め直す。
// 止めるのにかかる長さ（Hyper-V は最大 120 秒、qemu・tart は最大 15 秒）より長くする。
const REAPER_MS = 5 * 60 * 1000;

function reap(options = {}) {
  const now = options.now ?? Date.now();
  const stop = options.stopVm ?? stopVm;
  const reaper = `vm-reap-${process.pid}`;
  const reaped = [];
  for (const slot of slotsOf(options)) {
    const { state, last } = locks.status(slot, { ...options, now });
    if (!locks.isLapsed(state) || last === null) continue;
    const meta = last.meta?.vm !== undefined ? last.meta : undefined;
    // 見た鍵のままのときだけ、止める VM を書いた片付け役の鍵に置き換える（見てから置くまでに入れ替わっていたら、次の回に回す）。
    // 片付け役が止める途中で落ちても、鍵に VM が残るので、次の流し手が止め直す。
    const taken = locks.acquire(slot, { ...options, now, session: reaper, what: `片付け: ${last.what}`, ms: REAPER_MS, processPid: process.pid, expect: { session: last.session, since: last.since, until: last.until }, ...(meta ? { meta } : {}) });
    if (!taken.ok) continue;
    const overran = !last.session.startsWith('vm-reap-') && last.until <= now && Number.isInteger(last.process) && locks.pidAlive(last.process);
    if (meta !== undefined) {
      if (overran) process.stderr.write(`${slot} の ${meta.vm} は見込みの時刻を過ぎたので、固まったものとみなして止める（${last.what}・${last.root}）\n`);
      if (!stop(meta)) {
        process.stderr.write(`${slot} の ${meta.vm} を止められなかった。${REAPER_MS / 60000} 分後に止め直す\n`);
        continue;
      }
    }
    locks.release(slot, { ...options, now, session: reaper });
    reaped.push({ slot, lock: last });
  }
  return reaped;
}

function status(options = {}) {
  const now = options.now ?? Date.now();
  return { max: maxSlots(options), slots: slotsOf(options).map((slot) => ({ slot, ...locks.status(slot, { ...options, now }) })) };
}

// 流し手が今も鍵を持っているか。見込みの時刻を過ぎても、刈られる前なら持っている。
// 刈られた流し手が後片付けで、同じ VM を起動した次の流し手の VM を止めないため。
function holds(options) {
  const session = sessionOf(options.pid);
  return { holds: status(options).slots.some((s) => (s.lock ?? s.last)?.session === session) };
}

// 空いた枠に鍵を置く。同じ VM が生きた鍵の下で動いていれば、空くまで待つ。
// ADR: max が 2 以上だと、同じ VM の流し手が2つ同時にここを抜け、別の枠を取りうる。私たちのマシンでは max が 1 で、
// 流し手も動いている VM を起動しないので、閉じる手順は足さない。
function acquire(options) {
  const { vm, pid, kind } = options;
  const clock = options.clock ?? Date.now;
  const sleep = options.sleep ?? locks.sleepSync;
  const pollMs = options.pollMs ?? POLL_MS;
  const ms = (options.minutes ?? 120) * 60 * 1000;
  const deadline = deadlineOf(clock(), options);
  // runner は、片付け役が鍵を引き継いだ後も、列の枠を空ける相手が分かるように残す。
  const meta = { vm, kind, runner: pid };
  if (options.pidfile !== undefined) meta.pidfile = path.resolve(options.pidfile);
  if (options.ticket !== undefined) meta.ticket = options.ticket;
  if (process.env.CLAUDE_CODE_SESSION_ID) meta.claudeSession = process.env.CLAUDE_CODE_SESSION_ID;
  const reaped = [];
  let noticed = -Infinity;
  for (;;) {
    const now = clock();
    reaped.push(...reap({ ...options, now }));
    const slots = status({ ...options, now }).slots;
    const held = slots.filter((s) => s.state === 'held').map((s) => ({ slot: s.slot, ...s.lock }));
    const take = (slot) => {
      const result = locks.acquire(slot, { ...options, now, session: sessionOf(pid), what: options.what ?? `VM ${vm}`, ms, processPid: pid, meta });
      return result.ok ? { ok: true, slot, lock: result.lock, reaped } : undefined;
    };
    // 同じ流し手が取り直したときは、自分の鍵を延ばす。
    const own = held.find((lock) => lock.session === sessionOf(pid));
    if (own !== undefined && own.meta?.vm !== undefined && own.meta.vm !== vm) throw new Error(`この流し手（pid ${pid}）は ${own.slot} で ${own.meta?.vm} の鍵を持っている。外してから別の VM の鍵を取る`);
    if (own !== undefined) {
      const taken = take(own.slot);
      if (taken) return taken;
    }
    const allowed = new Set(ownSlots(options));
    if (held.length < allowed.size && !held.some((lock) => lock.meta?.vm === vm)) {
      for (const { slot, state } of slots) {
        if (state !== 'free' || !allowed.has(slot)) continue;
        const taken = take(slot);
        if (taken) return taken;
      }
    }
    if (now >= deadline) return { ok: false, heldBy: held, reaped };
    if (now - noticed >= NOTICE_MS) {
      noticed = now;
      const list = held.map((lock) => `${lock.slot}: ${lock.what}・${lock.root}・残り ${Math.max(0, Math.ceil((lock.until - now) / 60000))} 分`).join('、');
      process.stderr.write(`VM の枠が空くのを待っています（${list || '枠を取り合っています'}）\n`);
    }
    sleep(Math.min(pollMs, Math.max(0, deadline - now)));
  }
}

function release(options) {
  const session = sessionOf(options.pid);
  const candidates = options.slot !== undefined ? [options.slot] : slotsOf(options);
  for (const slot of candidates) {
    const { released } = locks.release(slot, { ...options, session });
    if (released !== null) return { released, slot };
  }
  return { released: null, slot: null };
}

// 隣に heavy-task skill があれば、その列。
function loadQueue() {
  const file = path.join(__dirname, '..', '..', 'heavy-task', 'scripts', 'heavy-queue.cjs');
  return fs.existsSync(file) ? require(file) : null;
}

// 列から外す。外せなくても、流し手が終われば列からも外れるので、知らせるだけにする。
function tryLeaving(leave) {
  try {
    leave();
  } catch (error) {
    process.stderr.write(`重い処理の列から外せなかった: ${error.message}\n`);
  }
}

// 止めた VM の流し手に、列の枠を空けさせる。もう並んだ処理の中で起動した VM なら、その処理は続いているので、VM を使う印だけを外す。
function freeTurns(queue, reaped, at) {
  for (const { lock } of reaped) {
    tryLeaving(() => {
      const own = queue.leaveOf(lock.meta?.runner ?? lock.process, at);
      if (!own && lock.meta?.ticket) queue.update(lock.meta.ticket, { vm: false }, at);
    });
  }
}

// もう並んだ処理の中で VM を起動することを、列に書く。書けなくても起動は続ける。
function markStarted(queue, id, at) {
  try {
    queue.update(id, { vm: true, vmStopped: false }, at);
  } catch (error) {
    process.stderr.write(`VM を起動することを重い処理の列に書けなかった: ${error.message}\n`);
  }
}

// 列に並んでから鍵を取る。流し手（bash・PowerShell）が落ちれば、列からも外れる。
async function acquireInTurn(options) {
  const queue = loadQueue();
  if (!queue) return acquire(options);
  const at = { home: options.home };
  const deadline = deadlineOf(Date.now(), options);
  let outer = null;
  try {
    outer = queue.currentTicket(at);
    // VM を使う処理だと、列がまだ知らないことがある。鍵を待つ間は VM が無いので、止めた後と同じ印にし、待つだけなら枠を空けさせる。
    if (outer && !outer.vm) queue.update(outer.id, { vm: true, vmStopped: true }, at);
  } catch {
    // 列を扱えなければ、下の takeTurn も並ばずに返り、鍵だけで決める。
  }
  let ticket = outer?.id;
  if (!outer) {
    const say = (text) => process.stderr.write(`${text}\n`);
    const job = await queue.takeTurn({ vm: options.vm, root: options.root, label: options.what, session: process.env.CLAUDE_CODE_SESSION_ID, process: options.pid }, { say, deadline, options: at });
    if (job === undefined) return { ok: false, heldBy: [], reaped: [] };
    ticket = job?.id;
    if (job) queue.yieldToUser(options.pid);
  }
  let result;
  try {
    result = acquire({ ...options, ticket, wait: Math.max(0, (deadline - Date.now()) / 60000) });
    freeTurns(queue, result.reaped, at);
    if (outer && result.ok) markStarted(queue, outer.id, at);
  } finally {
    if (!result?.ok && !outer) freeTurns(queue, [{ lock: { process: options.pid } }], at);
  }
  return { ...result, ...(ticket ? { ticket } : {}) };
}

function reapInTurn(options) {
  const reaped = reap(options);
  const queue = loadQueue();
  if (queue) freeTurns(queue, reaped, { home: options.home });
  return { reaped };
}

function releaseInTurn(options) {
  const result = release(options);
  // 列を扱えなくても、鍵は外れている。もう並んだ処理の中で起動した VM なら、その処理は残し、VM を止めたことだけを書く。
  tryLeaving(() => {
    const queue = loadQueue();
    const at = { home: options.home };
    if (!queue || queue.leaveOf(options.pid, at) || result.released === null) return;
    const outer = queue.currentTicket(at);
    if (outer) queue.update(outer.id, { vmStopped: true }, at);
  });
  return result;
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = {};
  const positive = (name, text) => {
    const n = Number(text);
    if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} は正の整数で書く`);
    return n;
  };
  for (let i = 0; i < rest.length; i++) {
    const name = rest[i];
    const value = () => {
      const next = rest[++i];
      if (next === undefined) throw new Error(`${name} に値が要る`);
      return next;
    };
    if (name === '--vm') options.vm = value();
    else if (name === '--pid') options.pid = positive(name, value());
    else if (name === '--kind') options.kind = value();
    else if (name === '--pidfile') options.pidfile = value();
    else if (name === '--what') options.what = value();
    else if (name === '--minutes') options.minutes = positive(name, value());
    else if (name === '--wait') {
      options.wait = Number(value());
      if (!(Number.isFinite(options.wait) && options.wait >= 0)) throw new Error('--wait は 0 以上の数で書く');
    } else if (name === '--slot') options.slot = value();
    else if (name === '--max') options.max = positive(name, value());
    else if (name === '--root') options.root = value();
    else if (name === '--home') options.home = value();
    else throw new Error(`知らない引数: ${name}`);
  }
  if (!['acquire', 'release', 'status', 'reap', 'holds'].includes(command)) throw new Error('acquire・release・status・reap・holds のどれかを書く');
  options.root ??= process.cwd();
  if (command === 'acquire') {
    if (!VM_NAME.test(options.vm ?? '')) throw new Error('--vm に VM の名前（英数字と . _ -）を書く');
    if (options.pid === undefined) throw new Error('--pid に流し手の pid を書く');
    if (!KINDS.has(options.kind)) throw new Error('--kind は qemu・hyperv・tart のどれか');
    if (PIDFILE_KINDS.has(options.kind) && !options.pidfile) throw new Error(`--kind ${options.kind} には --pidfile が要る`);
    // 流し手の pid は、Node から見えるその OS の pid（pwsh の $PID・bash の $$）。Git Bash の $$ は Windows の pid と違い、
    // 渡すとすぐに落ちたものとみなされて、動いている VM を止められるので、生きていない pid は断る。
    if (!locks.pidAlive(options.pid)) throw new Error(`--pid ${options.pid} のプロセスが無い（Windows では pwsh の $PID を渡す）`);
  }
  if ((command === 'release' || command === 'holds') && options.pid === undefined) throw new Error('--pid に流し手の pid を書く');
  if (options.slot !== undefined && !/^vm-\d+$/.test(options.slot)) throw new Error('--slot は vm-<番号>');
  return { command, options };
}

async function main(argv) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 2;
  }
  const { command, options } = parsed;
  try {
    const result = await { reap: reapInTurn, acquire: acquireInTurn, release: releaseInTurn, status, holds }[command](options);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return command === 'acquire' && !result.ok ? 3 : 0;
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 1;
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => (process.exitCode = code));
} else {
  module.exports = { acquire, release, status, reap, holds, maxSlots };
}
