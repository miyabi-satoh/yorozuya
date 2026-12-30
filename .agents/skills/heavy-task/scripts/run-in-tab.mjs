#!/usr/bin/env node
// コマンドを hc・Herdr の別の端末（タブ）で流し、出力・終了コード・止まった理由をファイルに残す。
// hc の端末（HC_TERMINAL_ID がある）なら hc の新しい端末、Herdr の中（HERDR_ENV=1）なら Herdr のタブ。
//
//   node run-in-tab.mjs [--label <用途>] [--cwd <場所>] [--dir <置き場>] [--tail <行数>] [--expect <分>] -- '<コマンド>'
//   node run-in-tab.mjs --attach <置き場> [--expect <分>]    待つ側だけが終わったときに、待ち直す
//
// タブの側は、マシンの重い処理の列（heavy-queue.cjs）に並び、番が来たら流す。軽いと分かるコマンド（sleep・gh など）と開発サーバーだけなら並ばない。
//
// --expect は、番が来て始まってから終わるまでの見込み。過ぎても終わらなければ、タブの処理は止めずに、待つ側だけが EXIT_OVERRUN で返る。
// バックグラウンドで待つエージェントは、待つ側が終わったときにしか起きないので、処理が詰まったまま眠り続けないための目覚まし。
// 順番を待っている長さは数えない。
//
// 終わらずに動き続けるもの（開発サーバー。commands.cjs の resident）は、始めのビルドと起動に足りる間（SETTLE_MS）だけ待ち、
// 待つ側はタブを残して 0 で返る。
//
// 待つ側はタブの中の処理と別のプロセスなので、待つ側が打ち切られてもタブの処理は続く。
// 置き場には job.json・output.log・started.json（始まった時刻）・exit.json ができる。開発サーバーでは settled.json（待つ側が返ってよい印）、
// 止める知らせを受けたときは interrupted.json（後片付けの前に強制終了されて exit.json が無いときの、止まった理由）も。
import { execFileSync, spawn } from 'node:child_process';
import { shellFor } from './shell-choice.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { parseArgs } from 'node:util';

const require = createRequire(import.meta.url);
const { fromGitBashPath, tabTool } = require('./commands.cjs');
const queue = require('./heavy-queue.cjs');
const { INTERRUPT_GRACE_MS, readJson } = queue;

// テスト専用。
const POLL_MS = Number(process.env.RUN_IN_TAB_POLL_MS) || 1000;
// シェルの起動が遅い場合より長く、起動に失敗したのに気づくのが遅れすぎない長さ。
const START_TIMEOUT_MS = 30_000;
// exit の後に残った子孫が標準出力を握っていても、待ち続けない。
const OUTPUT_DRAIN_MS = 2000;
const DEFAULT_TAIL_LINES = 40;
const TAIL_BYTES = 256 * 1024;
const PANE_CHECK_MS = 5000;
// タブが閉じると、タブの側はこの間に exit.json を書く。INTERRUPT_GRACE_MS と OUTPUT_DRAIN_MS の和より長くする。
// RUN_IN_TAB_CLOSED_GRACE_MS はテスト専用。
const CLOSED_TAB_GRACE_MS = Number(process.env.RUN_IN_TAB_CLOSED_GRACE_MS) || 10_000;
// 記録の無いまま終わったとき。コマンドの終了コードと区別できるよう、文でも伝える。
const EXIT_NO_RECORD = 125;
// 終わらずに動き続けるものが、始めのビルドと起動を終えたとみなす長さ。RUN_IN_TAB_SETTLE_MS はテスト専用。
const SETTLE_MS = Number(process.env.RUN_IN_TAB_SETTLE_MS) || 3 * queue.MINUTE;
// 見込みを過ぎても終わらないとき。timeout(1) と同じ値で、処理の失敗でなく待つのをやめたことを表す。
const EXIT_OVERRUN = 124;

const herdr = (...args) => execFileSync('herdr', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
// hc の失敗は stderr に {"error":{"kind"}} で出る。kind を載せて投げる（restart-sessions の scripts/lib/hc.mjs と同じ読み方。変えるときは両方を直す）。
// core が応えないときに待つ側が止まり続けないよう、15秒で打ち切る（ふだんは1回が数十ミリ秒）。
// 中身の要らない kill・rm・send・keys は、終了コードが 0 なら出力が JSON でなくても成功とみなす。中身の要る run・get・read は、読めなければ投げる。
// CLAUDE*・HERDR_* は外して呼ぶ。core が動いていなければ hc がその場で core を起動し、core はその環境をどの端末にも引き継ぐため
// （claude の中から起動すると、そこで起動した claude が会話の記録を書かない。restart-sessions の scripts/lib/hc.mjs の hcEnv と同じ）。
const hcEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CLAUDE|HERDR_)/.test(key)));
function hc(...args) {
  let out;
  try {
    out = execFileSync('hc', [args[0], '--json', ...args.slice(1)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000, env: hcEnv() });
  } catch (error) {
    let kind;
    try {
      kind = JSON.parse(String(error.stderr ?? '')).error?.kind;
    } catch {
      // JSON でなければ kind は無い。
    }
    throw Object.assign(new Error(`hc ${args[0]}: ${String(error.stderr || error.message).trim()}`), { kind });
  }
  try {
    return JSON.parse(out) ?? {};
  } catch {
    if (['kill', 'rm', 'send', 'keys'].includes(args[0])) return {};
    throw new Error(`hc ${args[0]}: 出力を JSON として読めない: ${String(out).trim().slice(0, 200)}`);
  }
}
const jobFile = (dir) => path.join(dir, 'job.json');
const logFile = (dir) => path.join(dir, 'output.log');
const exitFile = (dir) => path.join(dir, 'exit.json');
const startedFile = (dir) => path.join(dir, 'started.json');
const settledFile = (dir) => path.join(dir, 'settled.json');
const interruptedFile = (dir) => path.join(dir, 'interrupted.json');

// タブの中で動く側。出力はタブの画面とログの両方へ出す。
async function runner(dir) {
  const job = readJson(jobFile(dir));
  if (!job) {
    console.error(`job.json を読めません: ${dir}`);
    process.exit(2);
  }
  const log = fs.openSync(logFile(dir), 'a');
  const queuedAt = new Date();
  let startedAt = null;
  // タブが閉じると画面へ書けなくなる。そこで落ちると止まった理由を残せない。
  process.stdout.on('error', () => {});
  process.stderr.on('error', () => {});
  const write = (stream, chunk) => {
    stream.write(chunk);
    try {
      fs.writeSync(log, chunk);
    } catch {
      // ログを書けなくても、処理と exit.json は止めない。
    }
  };
  write(process.stdout, `[run-in-tab] ${queuedAt.toISOString()} 受け付け\n[run-in-tab] cwd: ${job.cwd}\n`);
  let child = null;
  let interruptedBy = null;
  let killAt = null;
  const turn = new AbortController();
  for (const name of ['SIGHUP', 'SIGINT', 'SIGTERM']) {
    process.on(name, () => {
      if (child) queue.signalTree(child.pid, name);
      // 続けて届いても、最初の理由を残し、強制終了の時刻を延ばさない。
      if (interruptedBy) return;
      interruptedBy = name;
      killAt = Date.now() + INTERRUPT_GRACE_MS;
      const error = child ? undefined : '順番を待っている間に止められた';
      if (child) queue.killLater(child.pid);
      // hc kill は約1秒で強制終了するので、後片付けの前に理由を残す。
      try {
        writeAtomic(interruptedFile(dir), JSON.stringify(resultOf({ code: queue.signalExit(name), signal: null, error })));
      } catch {
        // 残せなくても、止める手順は進める。
      }
      if (child) setTimeout(() => queue.signalTree(child.pid, 'SIGKILL'), INTERRUPT_GRACE_MS);
      else turn.abort(new Error(error));
    });
  }

  const resultOf = ({ code, signal, error }) => {
    const endedAt = new Date();
    // 始まる前に止まったら、全部が待った長さ。
    const begun = startedAt ?? endedAt;
    return {
      code,
      signal,
      interruptedBy,
      error,
      startedAt: begun.toISOString(),
      endedAt: endedAt.toISOString(),
      seconds: Math.round((endedAt - begun) / 1000),
      waitedSeconds: Math.round((begun - queuedAt) / 1000),
    };
  };

  let finished = false;
  let place = null;
  let unwatch = () => {};
  let settling = null;
  const finish = async (code, signal, error) => {
    if (finished) return;
    finished = true;
    clearTimeout(settling);
    if (killAt !== null && child) await queue.drainGroup(child.pid, killAt);
    // Windows でタブが閉じると、SIGHUP は子が終わった後に届き、exit.json を書くのに間に合わない。Ctrl+C では SIGINT が先に届く。
    if (code === queue.STATUS_CONTROL_C_EXIT) interruptedBy ??= 'SIGHUP';
    const result = resultOf({ code, signal, error });
    write(process.stdout, `[run-in-tab] ${result.endedAt} 終了 ${describe(result)}\n`);
    unwatch();
    // 止めた回は、後片付けして 0 で終わる処理でも、長さを覚えない。
    leaveQueue(place, interruptedBy ? undefined : code);
    // 途中まで書いた exit.json を待つ側が読まないよう、rename で置く。
    writeAtomic(exitFile(dir), JSON.stringify(result));
    process.exit(exitCode(result));
  };

  // 列に並ぶ。もう並んだ処理の中から作られたタブ（job.ticket）は、その処理の枠で流す。
  if (job.ticket) process.env[queue.TICKET] = job.ticket;
  try {
    place = await queue.takeTurn(
      { command: job.command, root: job.cwd, label: job.purpose, session: job.session, name: job.owner, expectMs: job.expect ? job.expect * queue.MINUTE : undefined },
      { say: (text) => write(process.stdout, `[run-in-tab] ${text}\n`), signal: turn.signal },
    );
  } catch (error) {
    finish(interruptedBy ? queue.signalExit(interruptedBy) : (error.exitCode ?? 1), null, error.message);
    return;
  }
  startedAt = new Date();
  writeAtomic(startedFile(dir), JSON.stringify({ startedAt: startedAt.toISOString() }));
  write(process.stdout, `[run-in-tab] ${startedAt.toISOString()} 開始\n`);
  if (place) {
    process.env[queue.TICKET] = place.id;
    queue.yieldToUser();
    unwatch = queue.watchOverrun(place);
  }
  // 並んだ処理の中から作ったタブや、列を使えないときも、待つ側は返す。
  if (queue.isResident(job.command, job.cwd)) {
    settling = setTimeout(() => {
      unwatch();
      leaveQueue(place);
      place = null;
      writeAtomic(settledFile(dir), '{}');
    }, SETTLE_MS);
  }
  // Windows では、呼び出し元の環境で見つけた Git Bash（job.bash）を先に使う。runner はタブ（hc の core・Herdr のペイン）の環境で動き、
  // 呼び出し元の CLAUDE_CODE_GIT_BASH_PATH や PATH を継がないため。
  const env = job.bash ? { ...process.env, CLAUDE_CODE_GIT_BASH_PATH: job.bash } : process.env;
  const [shell, args] = shellFor(job.command, process.platform, env, fs.existsSync);
  write(process.stdout, `[run-in-tab] shell: ${shell}\n[run-in-tab] $ ${job.command}\n`);
  // 入力を待つコマンドが誰にも気づかれず止まり続けないよう、標準入力は渡さない。
  child = spawn(...queue.lowered(place, shell, args), { cwd: job.cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: queue.OWN_GROUP });
  child.stdout.on('data', (chunk) => write(process.stdout, chunk));
  child.stderr.on('data', (chunk) => write(process.stderr, chunk));

  child.on('error', (error) => finish(127, null, error.message));
  child.on('exit', (code, signal) => {
    clearTimeout(settling);
    setTimeout(() => finish(code, signal), OUTPUT_DRAIN_MS);
  });
  child.on('close', (code, signal) => finish(code, signal));
}

// 枠を空ける。列を扱えなくても、処理の結果は残す（受け持ちのプロセスが終われば、列からも外れる）。
function leaveQueue(place, code) {
  try {
    if (place) queue.leave(place.id, { code });
  } catch {
    // 上のとおり。
  }
}

function describe({ code, signal, interruptedBy, error, seconds, waitedSeconds }) {
  const parts = [signal ? `signal=${signal}` : `exit=${code}`];
  if (interruptedBy) parts.push(`タブの側が ${interruptedBy} を受けた`);
  if (error) parts.push(`始まらなかった: ${error}`);
  parts.push(`${seconds}秒`);
  if (waitedSeconds >= 5) parts.push(`その前に ${waitedSeconds}秒 順番を待った`);
  return parts.join(' ');
}

function exitCode({ code, signal, interruptedBy }) {
  // 止めた回を、後片付けして 0 で終わる処理でも、成功と見せない。
  if (code === queue.STATUS_CONTROL_C_EXIT || (interruptedBy && code === 0)) return queue.signalExit(interruptedBy);
  return code ?? queue.signalExit(signal);
}

function tailOf(file, lines) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return '(ログがありません)';
  }
  const { size } = fs.fstatSync(fd);
  const length = Math.min(size, TAIL_BYTES);
  const buffer = Buffer.alloc(length);
  fs.readSync(fd, buffer, 0, length, size - length);
  fs.closeSync(fd);
  return buffer.toString('utf8').trimEnd().split('\n').slice(-lines).join('\n');
}

function printLogTail(dir, lines) {
  console.log(`--- ログの末尾 ${lines} 行 ---\n${tailOf(logFile(dir), lines)}\n---`);
}

// job.hc があれば hc の端末、無ければ Herdr のペインとタブ。待ち直し（--attach）でも、始めた側の道具で見る。
function paneIsGone(job) {
  if (job.hc) {
    try {
      // hc の端末のプログラムは runner そのものなので、終わった（finished）なら、もう exit.json は書かれない。
      return hc('get', job.hc).state !== 'live';
    } catch (error) {
      // core に一時的につながらないだけなら、消えたとみなさない。
      return error.kind === 'not_found';
    }
  }
  try {
    herdr('pane', 'get', job.pane);
    return false;
  } catch (error) {
    // サーバーに一時的につながらないだけなら、消えたとみなさない。
    return String(error.stdout).includes('pane_not_found') || String(error.stderr).includes('pane_not_found');
  }
}

function closeTab(job) {
  try {
    if (job.hc) {
      // rm は終わった端末しか外せない（生きていれば kind live で断る）ので、先に kill する。kill は終わるまで待って返す（実測）が、
      // kill が失敗しても（既に外された・一時的につながらない）rm は試し、まだ生きていれば少し待つ。
      try {
        hc('kill', job.hc);
      } catch {
        // 下の rm で片付く場合がある。
      }
      for (let i = 0; i < 10; i += 1) {
        try {
          if (hc('get', job.hc).state !== 'live') break;
        } catch {
          break;
        }
        sleepSync(1000);
      }
      hc('rm', job.hc);
    } else herdr('tab', 'close', job.tab);
  } catch {
    // 既に閉じられていてもよい。
  }
}

function readTabScreen(job) {
  if (job.hc) return hc('read', job.hc).text.split('\n').slice(-20).join('\n');
  return herdr('pane', 'read', job.pane, '--lines', '20');
}

// 案内に載せる、タブの指し方。
const tabId = (job) => job.hc ?? job.tab;
const screenCommand = (job) => (job.hc ? `hc read ${job.hc}` : `herdr pane read ${job.pane} --lines 20`);

// 案内に載せるパス。Windows の `C:\Users\…` を引用せずに Git Bash へ貼ると \ が落ちるので、/ で区切って単一引用符で包む。
function pastable(value) {
  const text = process.platform === 'win32' ? value.replace(/\\/g, '/') : value;
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

function overrunReport(dir, job, minutes, tailLines) {
  let grown = '';
  try {
    const seconds = Math.round((Date.now() - fs.statSync(logFile(dir)).mtimeMs) / 1000);
    grown = `ログが最後に増えたのは ${seconds} 秒前。\n`;
  } catch {
    // ログがまだ無くても、見込みを過ぎたことは伝える。
  }
  printLogTail(dir, tailLines);
  console.log(
    `見込みの ${minutes} 分を過ぎても終わっていません。タブは動いたままです（${job.label}、${tabId(job)}）。\n${grown}` +
      `ログ: ${logFile(dir)}\n画面: ${screenCommand(job)}\n進んでいるかを確かめ、待ち直すなら --attach ${pastable(dir)} --expect <分>、止めるならタブを閉じる。`,
  );
  return EXIT_OVERRUN;
}

async function waitFor(dir, tailLines, expectMinutes) {
  const job = readJson(jobFile(dir));
  if (!job) {
    console.error(`job.json を読めません: ${dir}`);
    return 2;
  }
  const waitStarted = Date.now();
  // 見込みは始まってから数える。列に並ぶ前の版が作った置き場には started.json が無いので、待ち始めから数える。
  const deadline = () => {
    if (expectMinutes === undefined) return Infinity;
    const startedAt = Date.parse(readJson(startedFile(dir))?.startedAt);
    if (!Number.isFinite(startedAt)) return job.queued ? Infinity : waitStarted + expectMinutes * queue.MINUTE;
    return Math.max(waitStarted, startedAt) + expectMinutes * queue.MINUTE;
  };
  let paneCheckedAt = 0;
  let paneGoneAt = null;
  for (;;) {
    // 終わりの記録を読む前に時刻を見る。読んだ後に見ると、その間に終わった処理まで、見込み超えや記録なしにしてしまう。
    const overdue = Date.now() >= deadline();
    const closedForLong = paneGoneAt !== null && Date.now() - paneGoneAt >= CLOSED_TAB_GRACE_MS;
    const result = readJson(exitFile(dir));
    if (result) {
      printLogTail(dir, tailLines);
      console.log(`${describe(result)}\nログ: ${logFile(dir)}`);
      closeTab(job);
      return exitCode(result);
    }
    if (fs.existsSync(settledFile(dir))) {
      printLogTail(dir, tailLines);
      console.log(`動き続けています。タブは残しています（${job.label}、${tabId(job)}）。使い終わったら閉じてください。\nログ: ${logFile(dir)}`);
      return 0;
    }
    if (paneGoneAt === null && Date.now() - paneCheckedAt >= PANE_CHECK_MS) {
      paneCheckedAt = Date.now();
      // 答えが返った時刻から数える。hc・herdr の答えが遅いと、聞く前の時刻からでは、記録を読み直さないうちに猶予が過ぎる。
      if (paneIsGone(job)) paneGoneAt = Date.now();
    }
    if (closedForLong) {
      printLogTail(dir, tailLines);
      const interrupted = readJson(interruptedFile(dir));
      if (interrupted) {
        console.log(`${describe(interrupted)}（後片付けの前にタブが強制終了された）\nログ: ${logFile(dir)}`);
        return exitCode(interrupted);
      }
      console.log(`終わりを記録しないままタブが閉じられました。\nログ: ${logFile(dir)}`);
      return EXIT_NO_RECORD;
    }
    if (!fs.existsSync(logFile(dir)) && Date.now() - waitStarted > START_TIMEOUT_MS) {
      let screen = '';
      try {
        screen = readTabScreen(job);
      } catch {
        // 画面を読めなくても、始まらなかったことは伝える。
      }
      console.log(`タブの中で処理が始まりませんでした。タブは残しています（${tabId(job)}）。\n${screen}`);
      return EXIT_NO_RECORD;
    }
    if (overdue) return overrunReport(dir, job, expectMinutes, tailLines);
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

function readArgs(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: Object.fromEntries(['label', 'cwd', 'dir', 'tail', 'attach', 'runner', 'expect'].map((name) => [name, { type: 'string' }])),
  });
  const tail = Number(values.tail ?? DEFAULT_TAIL_LINES);
  if (!Number.isInteger(tail) || tail < 1) throw new Error(`--tail は1以上の整数で書く: ${values.tail}`);
  const expect = values.expect === undefined ? undefined : Number(values.expect);
  if (expect !== undefined && !(expect > 0)) throw new Error(`--expect は0より大きい分で書く: ${values.expect}`);
  // 分けて渡すと、呼ぶ側のシェルで引用が外れ、タブのシェルで別のコマンドになる。
  if (positionals.length > 1) throw new Error("コマンドは引用で1つにまとめて渡す: -- '<コマンド>'");
  return { ...values, tail, expect, command: positionals[0] };
}

function defaultDir(label) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
  const name = label.replace(/[^\p{L}\p{N}_-]+/gu, '-').slice(0, 40);
  const root = queue.runsRoot();
  fs.mkdirSync(root, { recursive: true });
  return fs.mkdtempSync(path.join(root, `${stamp}-${name}-`));
}

// タブ名の頭に付ける、どのセッションが作ったかの名前。hc の画面でユーザーに見えるのは端末の title（`<名前>/<マシン>`）なので、その名前を使う。
// FIX: ~/.claude/sessions/<pid>.json の name は、版によって title と関係のない `<ホスト名>-<語>-<語>` になる（2.1.352 で確認した）。
// title を読めないとき（Herdr など）は、name が前の形（`<リポジトリ>-XX`）なら使い、違えばリポジトリの名前にする。
function ownerName(cwd) {
  if (tabTool() === 'hc') {
    try {
      const self = hc('get', process.env.HC_TERMINAL_ID);
      // 状態を知らせない claude は、status が無く、title の名前の前に印が付く（restart-sessions の lib/hc.mjs の unmarked）。
      const [, mark, title] = /^([◐◑✳] )?(.*)$/s.exec(self.title ?? '');
      const name = (mark || self.status?.app === 'claude-code') && /^([^/\s]+)\/[^/\s]+$/.exec(title)?.[1];
      if (name) return name;
    } catch {
      // 名前を引けなくても、処理は流す。
    }
  }
  const registry = readJson(path.join(os.homedir(), '.claude', 'sessions', `${process.env.CLAUDE_PID}.json`));
  if (/-[0-9a-f]{2}$/.test(registry?.name)) return registry.name;
  try {
    // worktree でも元の clone の名前になるよう、共有の .git から引く。
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return path.basename(path.dirname(common));
  } catch {
    return path.basename(cwd);
  }
}

// 呼び出し元の環境で見つかる Git Bash（Windows だけ）。見つからなければ undefined で、runner はタブの環境で選び直す。
function callerBash() {
  if (process.platform !== 'win32') return undefined;
  const [shell] = shellFor('', process.platform, process.env, fs.existsSync);
  return shell === 'pwsh' ? undefined : shell;
}

// 列に並んで始まった処理の中から呼ばれたら、その処理の id。
function parentTicket() {
  try {
    return queue.currentTicket()?.id;
  } catch {
    return undefined;
  }
}

function start({ command, label, cwd, dir, expect }) {
  const name = label ?? command.trim().split(/\s+/).slice(0, 2).join(' ');
  const jobDir = dir ? path.resolve(fromGitBashPath(dir)) : defaultDir(name);
  fs.mkdirSync(jobDir, { recursive: true });
  // 前の回の exit.json を、今の回の結果として読まないため。
  if (fs.existsSync(jobFile(jobDir))) throw new Error(`前の回の結果がある置き場です: ${jobDir}`);
  const jobCwd = path.resolve(fromGitBashPath(cwd) ?? process.cwd());
  const owner = ownerName(jobCwd);
  const tabName = `${owner}: ${name}`;
  const bash = callerBash();
  const queueFields = { queued: true, session: process.env.CLAUDE_CODE_SESSION_ID, owner, purpose: name, expect, ticket: parentTicket() };
  const runCommand = `node "${fileURLToPath(import.meta.url)}" --runner "${jobDir}"`;
  if (tabTool() === 'hc') return startInHc(jobDir, { command, cwd: jobCwd, label: tabName, bash, ...queueFields });
  const workspace = process.env.HERDR_WORKSPACE_ID ? ['--workspace', process.env.HERDR_WORKSPACE_ID] : [];
  const created = JSON.parse(herdr('tab', 'create', ...workspace, '--cwd', jobCwd, '--label', tabName, '--no-focus')).result;
  const job = { command, cwd: jobCwd, label: tabName, bash, ...queueFields, pane: created.root_pane.pane_id, tab: created.tab.tab_id };
  writeJob(jobDir, job);
  // 待つ側が打ち切られても待ち直せるよう、始めにここへ出す。
  console.log(`タブ: ${tabName}（${job.tab}）\n置き場: ${jobDir}`);
  // herdr は引数を空白でつなぐので、空白を含むパスは引用したまま1つの文字列で渡す。
  try {
    herdr('pane', 'run', job.pane, runCommand);
  } catch (error) {
    closeTab(job);
    fs.rmSync(jobFile(jobDir));
    throw error;
  }
  return jobDir;
}

// hc の新しい端末で、runner を端末のプログラムとして流す（シェルを挟まないので、引用もシェルの履歴も絡まない）。
// - 名前は hc の規則（a-z 0-9 - _ を32字まで）に合わせたタブ名。生きた端末の間で一意なので、使われていれば -2, -3 … を付ける。
// - --outlive-parent: 呼び出し元の端末の子にはなるが、呼び出し元（claude）が終わっても止めない。Herdr のタブと同じく、立て直しの間も処理を続けるため。
// - --no-notify: 終わりの知らせを呼び出し元の入力に打ち込ませない。終わりは待つ側（waitFor）が読んで返す。
// タブ名そのものはラベル run_in_tab に残す（名前にすると日本語などが落ちるため）。
const HC_NAME_TRIES = 20;

function hcName(label) {
  const slug =
    label
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/-{2,}/g, '-')
      .replace(/^-+|-+$/g, '') || 'run-in-tab';
  return (n) => (n === 1 ? slug.slice(0, 32) : `${slug.slice(0, 32 - String(n).length - 1).replace(/-+$/, '')}-${n}`).replace(/-+$/, '');
}

// runner がもう job.json を読んでいる間に書き直すことがある。
function writeJob(jobDir, job) {
  writeAtomic(jobFile(jobDir), JSON.stringify(job, null, 2));
}

// 別のファイルに書いてから置き換える。読む側が、書きかけの中身を読まないように。
function writeAtomic(file, text) {
  fs.writeFileSync(`${file}.tmp`, text);
  fs.renameSync(`${file}.tmp`, file);
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function startInHc(jobDir, base) {
  const nameOf = hcName(base.label);
  // runner は始まるとすぐ job.json を読むので、端末を作る前に書いておく。address と名前は作った後に書き足す。
  writeJob(jobDir, base);
  const argv = [process.execPath, fileURLToPath(import.meta.url), '--runner', jobDir];
  let created;
  try {
    for (let n = 1; !created; n += 1) {
      try {
        created = hc('run', '--bg', '--outlive-parent', '--no-notify', '--cwd', base.cwd, '--name', nameOf(n), '--label', `run_in_tab=${base.label}`, '--', ...argv);
      } catch (error) {
        if (error.kind !== 'name_taken' || n >= HC_NAME_TRIES) throw error;
      }
    }
    // address が無いまま進むと、後の処理が Herdr の側に倒れ、作った端末が閉じられずに残る。
    if (!created?.address) throw new Error(`hc run の出力に address が無い（hc の出力の形が変わった可能性）。「${nameOf(1)}」の端末が残っていれば閉じること`);
  } catch (error) {
    // 同じ置き場で流し直せるよう、始まらなかった回の job.json を残さない（Herdr の側と同じ）。
    fs.rmSync(jobFile(jobDir), { force: true });
    throw error;
  }
  const job = { ...base, hc: created.address, name: created.name ?? '' };
  writeJob(jobDir, job);
  console.log(`タブ: ${base.label}（hc の端末 ${job.hc}${job.name ? `、${job.name}` : ''}）\n置き場: ${jobDir}`);
  return jobDir;
}

async function main() {
  let options;
  try {
    options = readArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    return 2;
  }
  if (options.runner) {
    await runner(options.runner);
    return null;
  }
  if (!tabTool()) {
    console.error('hc の端末でも Herdr の中でもないので、タブで流せません（HC_TERMINAL_ID が無く、HERDR_ENV=1 でもない）。');
    return 2;
  }
  if (options.attach) return waitFor(path.resolve(fromGitBashPath(options.attach)), options.tail, options.expect);
  if (!options.command?.trim()) {
    console.error("コマンドがありません: run-in-tab.mjs [--label <用途>] -- '<コマンド>'");
    return 2;
  }
  return waitFor(start(options), options.tail, options.expect);
}

main().then(
  (code) => {
    if (code !== null) process.exit(code);
  },
  (error) => {
    console.error(error.message);
    process.exit(1);
  },
);
