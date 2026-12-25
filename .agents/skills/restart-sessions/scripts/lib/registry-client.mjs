// セッションの一覧（lib/registry.mjs）を、どのマシンからも同じ呼び方で読み書きする。
// 一覧のマシン（config の registry.host）ならその場で DB を開き、ほかのマシンなら `hc exec --on <そのマシン>` で向こうの sessions.mjs を呼ぶ。
// 向こうに届かないとき、書く操作（registry.mjs の SPOOLABLE）は手元のファイルに溜めて、次にこのマシンで呼んだときに順に送る。
// 一覧のマシンが止まっている間に終わったセッションの最終報告を失わないため。読む操作は溜めず、失敗を返す。
//
// 返すのは次のどれか。
// - { result }: 済んだ（result は操作の結果）。
// - { queued: true, reason }: 届かなかったので溜めた。
// - { disabled: true }: config に registry が無い（一覧を使わない環境）。
// - { error }: 失敗した（読む操作で届かない、設定の誤り、向こうの sessions.mjs が断った）。

import { appendFileSync, closeSync, openSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { expandHome, loadConfig } from './config.mjs';
import { decode, execStdout, hc, hcError, hcErrorKind, noMachinesMessage, sleep } from './hc.mjs';
import { applyOp, canonicalHost, openRegistry, SPOOLABLE } from './registry.mjs';

// 一覧のマシンで向こうの sessions.mjs を呼ぶパスの既定（hc exec の作業フォルダーは向こうのホーム）。どのマシンもこの skill を ~/.claude/skills に張っている。
// skill を別の場所に置くときは config の registry.cli で変える。
const REMOTE_CLI = '.claude/skills/restart-sessions/scripts/sessions.mjs';

// config.local.json の registry を読む。無ければ null（一覧を使わない）。
export function registryConfig({ config = loadConfig(), home = os.homedir() } = {}) {
  if (config.error) return { error: config.error };
  const registry = config.config?.registry;
  if (registry === undefined) return null;
  if (!registry || typeof registry.host !== 'string' || !registry.host.trim()) return { error: 'config.local.json の registry.host は空でないマシン名（hc machine ls の host）にすること' };
  const db = typeof registry.db === 'string' && registry.db.trim() ? registry.db : '~/.claude/session-registry.sqlite';
  const cli = typeof registry.cli === 'string' && registry.cli.trim() ? registry.cli : REMOTE_CLI;
  return { host: canonicalHost(registry.host), db: expandHome(db, home), cli };
}

export const localHost = () => canonicalHost(os.hostname());

const nodeFs = { readFileSync, writeFileSync, renameSync };

const spoolPath = (home = os.homedir()) => path.join(home, '.claude', 'session-registry-spool.jsonl');

// ADR: すぐ答えが要る読み取り。溜めたものを送らず、hc の呼び出しごとに QUICK_TIMEOUT_MS で諦める（callRegistry）。
// 呼ぶ側の待ち時間（記録のリポジトリの todo の候補出しは20秒）に、hc machine ls と hc exec の2回で収まるよう決めた。
const QUICK = new Set(['claims']);
const QUICK_TIMEOUT_MS = 8_000;

// 向こうの sessions.mjs が中身を断ったときに stderr に付ける印。
export const REFUSED = 'REFUSED';

// hc で一覧のマシンの sessions.mjs を呼ぶ。向こうが中身を断った（stderr に REFUSED の印）ときだけ { error }、
// ほかの失敗（届かない・時間切れ・一覧のファイルが混んでいる・node を起動できない）は { unreachable }。
// 溜めた書き込みは error のものだけを捨てるので、一時の失敗で最終報告を失わないよう、分からない失敗は unreachable に寄せる。
// timeout は hc の呼び出し1回ごとの時間切れ（無ければ hc.mjs の既定）。
function hcTransport(host, cli = REMOTE_CLI, { timeout } = {}) {
  return (op, args) => {
    const machines = hc(['machine', 'ls'], { timeout })?.machines;
    if (!Array.isArray(machines)) return { unreachable: noMachinesMessage() };
    const machine = machines.find((m) => canonicalHost(m?.host) === host);
    if (!machine) return { unreachable: `一覧のマシン ${host} が hc machine ls に無い` };
    if (machine.state && machine.state !== 'connected') return { unreachable: `一覧のマシン ${machine.name} は ${machine.state}` };
    const rpc = Buffer.from(JSON.stringify({ op, args }), 'utf8').toString('base64');
    const raw = hc(['exec', '--on', machine.name, 'node', cli, '--rpc', rpc], { timeout });
    if (raw === null) return { unreachable: `${machine.name} の sessions.mjs を呼べない（${hcErrorKind() || 'hc'}: ${hcError()}）` };
    const out = execStdout(raw);
    if (out === null) {
      const stderr = decode(raw.stderr);
      if (raw.code === 1 && stderr.includes(`] ${REFUSED}:`)) return { error: `${machine.name} の sessions.mjs が断った（${hcError()}）` };
      return { unreachable: `${machine.name} の sessions.mjs が終わらなかった（${hcError()}）` };
    }
    try {
      return { result: JSON.parse(out) };
    } catch {
      return { error: `${machine.name} の sessions.mjs の出力を JSON として読めない: ${out.trim().slice(0, 200)}` };
    }
  };
}

// 溜めたものを順に送る。届かないものが出たら、そこから後ろを残す。向こうが断ったものは捨てて先へ進む（溜め続けても通らないため）。
// 返すのは { sent, dropped: [理由], left }。
function flushSpool({ file, transport, fs = nodeFs, touch = () => {} }) {
  let lines;
  try {
    lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  } catch {
    return { sent: 0, dropped: [], left: 0 };
  }
  let sent = 0;
  const dropped = [];
  let i = 0;
  for (; i < lines.length; i += 1) {
    let item;
    try {
      item = JSON.parse(lines[i]);
    } catch {
      dropped.push(`読めない行: ${lines[i].slice(0, 80)}`);
      continue;
    }
    touch();
    const outcome = transport(item.op, item.args);
    if (outcome.unreachable) break;
    if (outcome.error) dropped.push(`${item.op}: ${outcome.error}`);
    else sent += 1;
  }
  const rest = lines.slice(i);
  if (sent || dropped.length) {
    // 送っている間に足された行（鍵を待ちきれずに鍵なしで足したもの）を落とさないよう、読み直して後ろに付ける。
    try {
      rest.push(...fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(lines.length));
    } catch {
      // 読めなければ、最初に読んだ分だけで書き直す。
    }
    // 途中で落ちても溜めたものが半端に消えないよう、別のファイルに書いてから置き換える。
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, rest.length ? `${rest.join('\n')}\n` : '');
    fs.renameSync(tmp, file);
  }
  return { sent, dropped, left: rest.length };
}

// 溜めたファイルを読む・送る・書き直す・足す間は、同じマシンのほかのセッションと入れ替わらないよう、鍵のファイル（O_EXCL で作る）で1つに絞る。
// 絞らないと、同じ操作を二重に送ったり、書き直しの間に足した行を消したりする。
// 持ち主は、溜めたものを1件送るごとに鍵の時刻を新しくする（fn に渡す touch）。鍵は、持ち主の pid が生きていないか、
// LOCK_STALE_MS のあいだ新しくならなければ外す（落ちた持ち主の pid がほかのプロセスに使い回されても、鍵が残り続けないため）。
// 待っても取れなければ（ほかのセッションが溜めたものを長く送っている）、鍵なしで fn を流す（足した行を失うおそれより、止まり続けるほうを避ける）。
const LOCK_STALE_MS = 5 * 60_000;
function ownerAlive(text, ageMs) {
  if (ageMs > LOCK_STALE_MS) return false;
  const pid = Number.parseInt(String(text).trim(), 10);
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}
export function withLock(file, fn, { waitMs = 60_000 } = {}) {
  const lock = `${file}.lock`;
  const started = Date.now();
  let held = false;
  while (!held) {
    try {
      const fd = openSync(lock, 'wx');
      writeFileSync(fd, String(process.pid));
      closeSync(fd);
      held = true;
    } catch (error) {
      // FIX: Windows では、取り合いの最中に作ると、EEXIST でなく EPERM が返ることがある（machine-locks の locks.cjs で 2026-12-21 に実際に起きた）。
      // 待てば作れるので、鍵なしで進まずに待ち直す。
      if (error.code !== 'EEXIST' && !(process.platform === 'win32' && error.code === 'EPERM')) break;
      try {
        if (!ownerAlive(readFileSync(lock, 'utf8'), Date.now() - statSync(lock).mtimeMs)) unlinkSync(lock);
      } catch {
        // 外した・ほかが外したなら、次の回で作り直す。
      }
      if (Date.now() - started > waitMs) break;
      sleep(0.2);
    }
  }
  const touch = () => {
    if (!held) return;
    try {
      const at = new Date();
      utimesSync(lock, at, at);
    } catch {
      // 外されていれば、次に鍵を取る側に任せる。
    }
  };
  try {
    return fn(held, touch);
  } finally {
    if (held) {
      try {
        unlinkSync(lock);
      } catch {
        // 消えていれば何もしない。
      }
    }
  }
}

// 一覧の設定を引く。一覧を使えないときは、呼び出し側がそのまま返すもの（disabled・error）を stop に入れる。
function configFor(deps) {
  const config = deps.config !== undefined ? deps.config : registryConfig();
  if (config === null) return { stop: { disabled: true } };
  if (config.error) return { stop: { error: config.error } };
  return { config };
}

// 一覧への操作を1つ流す。deps はテストで差し替える。
export function callRegistry(op, args = {}, deps = {}) {
  const { config, stop } = configFor(deps);
  if (stop) return stop;
  const here = deps.localHost ?? localHost();
  if (here === config.host) {
    try {
      const db = (deps.openDb ?? openRegistry)(config.db);
      try {
        return { result: applyOp(db, op, args) };
      } finally {
        db.close?.();
      }
    } catch (error) {
      return { error: `一覧（${config.db}）への ${op} が失敗した: ${error.message}` };
    }
  }
  if (QUICK.has(op)) {
    // 溜めたものを送らず、鍵も待たない。送る・待つのに時間がかかると、待ち時間を決めて呼ぶ側（記録のリポジトリの todo の候補出し）が先に諦めるため。
    const outcome = (deps.transport ?? hcTransport(config.host, config.cli, { timeout: QUICK_TIMEOUT_MS }))(op, args);
    if (outcome.unreachable) return { error: `一覧のマシンに届かない（${outcome.unreachable}）` };
    return outcome.error ? { error: outcome.error } : { result: outcome.result };
  }
  const transport = deps.transport ?? hcTransport(config.host, config.cli);
  const file = deps.spool ?? spoolPath();
  const append = deps.append ?? appendFileSync;
  return withLock(file, (held, touch) => remoteCall({ op, args, transport, file, append, fs: deps.fs, held, touch }));
}

// callRegistry を流し、溜めたものを送ったときの知らせ（notes）を log に出す。
export function callRegistryLogged(log, op, args) {
  const outcome = callRegistry(op, args);
  for (const note of outcome.notes ?? []) log(note);
  return outcome;
}

// 一覧を使えなかった・操作が失敗した結果なら、skip で止まる。disabled は一覧の設定が無いときに続ける文、failed は失敗の理由から作る文。
export function stopUnlessUsable(skip, outcome, { disabled = '一覧を使わない', failed = (reason) => reason } = {}) {
  if (outcome.disabled) skip(`config.local.json に registry が無いので、${disabled}`);
  if (outcome.error) skip(failed(outcome.error));
}

// 溜めたものだけを送る（新しい操作は足さない）。一覧をめったに呼ばないもの（ディスクの空きの見張り）が、溜めた知らせを次の呼び出しまで抱えないため。
// 返すのは callRegistry と同じ disabled・error か、flushSpool の結果。一覧のマシン・溜めたものが無いときは何もしない。鍵を取れなければ busy（ほかが送っている）。
export function flushPending(deps = {}) {
  const { config, stop } = configFor(deps);
  if (stop) return stop;
  const none = { sent: 0, dropped: [], left: 0 };
  if ((deps.localHost ?? localHost()) === config.host) return none;
  const file = deps.spool ?? spoolPath();
  const fs = deps.fs ?? nodeFs;
  try {
    if (!fs.readFileSync(file, 'utf8').trim()) return none;
  } catch {
    return none;
  }
  const transport = deps.transport ?? hcTransport(config.host, config.cli);
  return withLock(file, (held, touch) => (held ? flushSpool({ file, transport, fs, touch }) : { ...none, busy: true }));
}

// 鍵を取れなかったときは、溜めたものを送らない（持ち主が送っている）。書く操作は後ろに足し、持ち主が書き直しの前に読み直して拾う。
function remoteCall({ op, args, transport, file, append, fs, held, touch }) {
  const flushed = held ? flushSpool({ file, transport, fs, touch }) : { sent: 0, dropped: [], left: SPOOLABLE.has(op) ? 1 : 0 };
  const lockNote = held ? [] : ['溜めたファイルの鍵を取れなかった（ほかのセッションが送っている）ので、送らずに進めた'];
  const notes = [...lockNote, ...flushed.dropped.map((reason) => `溜めていた操作を向こうが断ったので捨てた（${reason}）`)];
  // 溜めたものが残っているうちは、順が入れ替わらないよう、書く操作も後ろに積む。
  const outcome = flushed.left > 0 ? { unreachable: '先に溜めた操作がまだ届いていない' } : transport(op, args);
  if (outcome.unreachable) {
    if (!SPOOLABLE.has(op)) return { error: `一覧のマシンに届かない（${outcome.unreachable}）`, notes };
    append(file, `${JSON.stringify({ at: new Date().toISOString(), op, args })}\n`);
    return { queued: true, reason: outcome.unreachable, notes };
  }
  if (outcome.error) return { error: outcome.error, notes };
  return { result: outcome.result, notes };
}
