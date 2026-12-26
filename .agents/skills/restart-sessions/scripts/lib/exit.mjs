// 自分の仕事が済んだセッションが、自分の端末を閉じて終わるための部品（exit-self-hc.mjs が使う）。
import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import { unknownFlag } from './cli.mjs';
import { expandHome } from './config.mjs';

// 引数は `[--allow-background] [--to-user] [--] <要約>`（オプションは要約の前に置き、順は問わない）。要約（最終報告の1行）が空なら null。
// 先頭からオプションの続く所だけをオプションとして読み、最初のオプションでない語か `--` から後を要約にする。要約の中の `-p` などの語は断らない。
// 要約の前に知らないオプション（--help など）があれば { unknown: オプション }。要約にして端末を閉じないため（cli.mjs の unknownFlag）。
// 要約の前に `--` が無く、要約の中に知っているオプションがそのままの語であれば { misplaced: オプション }（要約が始まった後の `--` では逃がさない）。
// `要約 --to-user` の --to-user を黙って要約に入れて閉じると、意図した印が付かないまま終わるため。
export function parseExitArgs(args) {
  const flags = new Map([
    ['--allow-background', false],
    ['--to-user', false],
  ]);
  let i = 0;
  let separated = false;
  for (; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--') {
      i += 1;
      separated = true;
      break;
    }
    if (flags.has(arg)) flags.set(arg, true);
    else if (unknownFlag([arg])) return { unknown: arg };
    else break;
  }
  if (!separated) {
    const misplaced = args.slice(i).find((arg) => flags.has(arg));
    if (misplaced) return { misplaced };
  }
  const summary = args
    .slice(i)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  return summary ? { allowBackground: flags.get('--allow-background'), toUser: flags.get('--to-user'), summary } : null;
}

// 相談役（hub）の cwd か。hub は自分で終わらない。シンボリックリンクを解いて比べる。
export function isHubCwd(cwd, home = homedir(), hubCwd = '') {
  if (!cwd) return false;
  const real = (p) => {
    try {
      return realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  const hub = real(expandHome(hubCwd, home) || path.join(home, 'Projects', 'hub'));
  const target = real(cwd);
  return target === hub || target.startsWith(`${hub}${path.sep}`);
}

// 一覧の行が相談役（hub）か。ほかのマシンの行は、そのマシンのファイルを見られず、ホームの場所も違うので、ホームからの相対の文字で比べる。
export function isHubRow(row, { local, home = homedir(), hubCwd = '' }) {
  if (!row?.cwd) return false;
  if (row.machine === local) return isHubCwd(row.cwd, home, hubCwd);
  const fromHome = (p) => p.replaceAll('\\', '/').replace(/^(?:[a-z]:)?\/(?:users|home)\/[^/]+(?=\/|$)/i, '~').replace(/\/+$/, '');
  const setting = hubCwd || '~/Projects/hub';
  const hub = fromHome(setting.startsWith(`${home}${path.sep}`) ? `~/${setting.slice(home.length + 1)}` : setting);
  const target = fromHome(row.cwd);
  return target === hub || target.startsWith(`${hub}/`);
}

// 自分の端末を、自分から切り離したプロセスに閉じさせる。端末を kill すると自分も終わるので、
// 新しいセッション（setsid）・stdio なし・unref の別プロセスに、少し待ってから kill と rm をさせる。
// /exit を送らないので、終了の確認画面が出ない。
// 閉じたことを確かめられなければ（hc が端末をまだ返す・hc が not_found 以外のエラーを返す・読み込みが落ちた）、別プロセスが failure を一覧に記録する
// （failure は { moduleUrl: lib/registry-client.mjs の URL, args: close-failed の引数 }）。先に記録した最終報告だけが残り、
// 端末が生きたままなのに終わったと読まれないようにするため。起動できなければ null（呼び出し側が止まる）。
export function closeSelfDetached(id, hcModuleUrl, { delaySeconds = 2, failure } = {}) {
  const onFail = failure
    ? `try { (await import(${JSON.stringify(failure.moduleUrl)})).callRegistry('close-failed', ${JSON.stringify(failure.args)}); } catch {}`
    : '';
  const code =
    `let closed = false; try { const m = await import(${JSON.stringify(hcModuleUrl)}); m.sleep(${Number(delaySeconds)}); ` +
    `m.closeTerminal(${JSON.stringify(id)}); closed = m.terminalInfo(${JSON.stringify(id)}) === null && m.hcErrorKind() === 'not_found'; } catch {} ` +
    `if (!closed) { ${onFail} }`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: process.env,
  });
  // 起動に失敗すると pid が無く、'error' が後から出る。受けないとこのプロセスが落ちるので、受けて捨てる（失敗は pid で返す）。
  child.on('error', () => {});
  if (!child.pid) return null;
  child.unref();
  return child.pid;
}

// 会話ログ（JSONL の行）の最後の SendMessage が、終わってよい形で済んでいるか。済んでいれば null、だめなら理由。
// 報告を SendMessage で返して終わるセッションが、送れなかったことを読まずに終わらないようにする（exit-self.md「ほかのセッションへ報告を返すとき」）。
// 止まる側にだけ倒す: 結果の形が読めないときは済んだものとして扱い、はっきり読めた失敗と未着だけを理由にする。
// 届いていない（送り直せない）と分かって終わるときは、要約に「返信は未達」と書けば通す。前の失敗で終われなくならないため。
// 同じ手番（同じ message.id の応答）に並べて結果がまだ無いときは通さない。結果を読まずに終わるのを止めるのが、この確かめの目的のため。
// 前の手番の SendMessage に結果が残っていない（手番を打ち切ったなど）ときは、送れたか分からないので「返信は未達」で通す。
export function sendMessageProblem(lines, summary = '') {
  const uses = new Map();
  let last = null;
  let laterTurn = false;
  for (const line of lines) {
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    // 会話の行だけを見る。api-request-blob などの行は同じ tool_use を写して持つ。
    if (record?.type !== 'assistant' && record?.type !== 'user') continue;
    if (record.isSidechain) continue;
    const content = record.message?.content;
    if (!Array.isArray(content)) continue;
    // id の無い行では手番を分けない（同じ手番として扱い、止める側に倒す）。
    const sentIn = last && uses.get(last).messageId;
    if (typeof sentIn === 'string' && record.type === 'assistant' && typeof record.message.id === 'string' && record.message.id !== sentIn) laterTurn = true;
    for (const block of content) {
      if (block?.type === 'tool_use' && block.name === 'SendMessage' && !uses.has(block.id)) {
        last = block.id;
        laterTurn = false;
        uses.set(block.id, { to: block.input?.to, result: undefined, messageId: record.message.id });
      } else if (block?.type === 'tool_result' && uses.has(block.tool_use_id)) {
        Object.assign(uses.get(block.tool_use_id), { result: toolResultText(block.content), isError: block.is_error === true });
      }
    }
  }
  if (!last) return null;
  const { to, result, isError } = uses.get(last);
  if (result === undefined && !laterTurn) {
    return `最後の SendMessage（宛先 ${to}）の結果がまだ会話ログに無い。同じ手番に並べず、結果を読んでから次の手番で呼び直す`;
  }
  if (summary.includes('返信は未達')) return null;
  if (result === undefined) {
    return `最後の SendMessage（宛先 ${to}）の結果が会話ログに残っていない。送れたか分からないので、送り直すか、要約に「返信は未達」と書いて呼び直す`;
  }
  let parsed = null;
  try {
    parsed = JSON.parse(result);
  } catch {
    // JSON でない結果は形が読めないので通す。エラーと印の付いたものだけは失敗として扱う。
  }
  const brief = (text) => String(text ?? '').replace(/\s+/g, ' ').slice(0, 200);
  if (isError || parsed?.success === false) {
    return `最後の SendMessage（宛先 ${to}）が届いていない（${brief(parsed?.message ?? result)}）。結果の文面が言う形で送り直してから呼び直す。送り直せないなら、要約に「返信は未達」と理由を書いて呼び直す`;
  }
  // 結果の文面は送った題と宛名を含むので、それらの語に当たらないよう、届け方を言う句で見る（2.1.332 で実測した文面）。
  if (/offline right now|delivery is queued/i.test(String(parsed?.message ?? ''))) {
    return `最後の SendMessage（宛先 ${to}）は相手がオフラインで queued のまま。要約に「返信は未達のおそれ（queued）」と書いて呼び直す`;
  }
  return null;
}

function toolResultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('');
  return '';
}
