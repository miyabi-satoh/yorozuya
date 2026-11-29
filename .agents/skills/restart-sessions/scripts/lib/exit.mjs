// 自分の仕事が済んだセッションが、自分の端末を閉じて終わるための部品（exit-self-hc.mjs が使う）。
import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import { takeFlag } from './cli.mjs';

// 引数は `[--allow-background] [--unchecked] [--check-only] <要約>`。要約（最終報告の1行）が空なら null。
export function parseExitArgs(args) {
  const { on: allowBackground, rest: afterBackground } = takeFlag(args, '--allow-background');
  const { on: unchecked, rest: afterUnchecked } = takeFlag(afterBackground, '--unchecked');
  const { on: checkOnly, rest } = takeFlag(afterUnchecked, '--check-only');
  const summary = rest
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  return summary ? { allowBackground, unchecked, checkOnly, summary } : null;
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
  const configured = hubCwd === '~' ? home : hubCwd.startsWith('~/') || hubCwd.startsWith('~\\') ? path.join(home, hubCwd.slice(2)) : hubCwd;
  const hub = real(configured || path.join(home, 'Projects', 'hub'));
  const target = real(cwd);
  return target === hub || target.startsWith(`${hub}${path.sep}`);
}

// 終了の記録の1行（TSV）。列: ISO 時刻・端末名・cwd・セッションID・要約・終わる前の確かめの結果。タブと改行は空白にする。
export function exitLogLine({ time = new Date(), name, cwd, sid, summary, check = '' }) {
  const clean = (text) => String(text ?? '').replace(/[\t\r\n]+/g, ' ').trim();
  return `${time.toISOString()}\t${clean(name)}\t${clean(cwd)}\t${clean(sid)}\t${clean(summary)}\t${clean(check)}\n`;
}

// 自分の端末を、自分から切り離したプロセスに閉じさせる。端末を kill すると自分も終わるので、
// 新しいセッション（setsid）・stdio なし・unref の別プロセスに、少し待ってから kill と rm をさせる。
// /exit を送らないので、終了の確認画面が出ない。
// 閉じたことを確かめられなければ（hc が端末をまだ返す・hc が not_found 以外のエラーを返す・読み込みが落ちた）、別プロセスが failure（記録のファイルと1行）を追記する。
// 先に書いた「終わった」の行だけが残り、端末が生きたままなのに終わったと読まれないようにするため。起動できなければ null（呼び出し側が止まる）。
export function closeSelfDetached(id, hcModuleUrl, { delaySeconds = 2, failure } = {}) {
  const onFail = failure ? `(await import('node:fs')).appendFileSync(${JSON.stringify(failure.path)}, ${JSON.stringify(failure.line)});` : '';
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

// 会話ログ（JSONL の行）から、SendMessage の呼び出しを順に読む。tool_use の id ごとに宛先・結果・手番を持つ。
// last は最後の呼び出しの id、laterTurn はそれより後の手番の応答が会話ログにあるか。
function sendMessageUses(lines) {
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
  return { uses, last, laterTurn };
}

// 1回の SendMessage が届かなかったか。'missing'（結果が無い）・'failed'（エラー・success:false）・'queued'、届いた（形が読めないときも含む）なら null。
// 止まる側にだけ倒す: 結果の形が読めないときは届いたものとして扱い、はっきり読めた失敗と未着だけを返す。
function deliveryFailure({ result, isError }) {
  if (result === undefined) return { kind: 'missing' };
  let parsed = null;
  try {
    parsed = JSON.parse(result);
  } catch {
    // JSON でない結果は形が読めないので通す。エラーと印の付いたものだけは失敗として扱う。
  }
  if (isError || parsed?.success === false) return { kind: 'failed', detail: parsed?.message ?? result };
  // 結果の文面は送った題と宛名を含むので、それらの語に当たらないよう、届け方を言う句で見る（2.1.332 で実測した文面）。
  if (/offline right now|delivery is queued/i.test(String(parsed?.message ?? ''))) return { kind: 'queued' };
  return null;
}

// 会話ログ（JSONL の行）の最後の SendMessage が、終わってよい形で済んでいるか。済んでいれば null、だめなら理由。
// 報告を SendMessage で返して終わるセッションが、送れなかったことを読まずに終わらないようにする（exit-self.md「ほかのセッションへ報告を返すとき」）。
// 届いていない（送り直せない）と分かって終わるときは、要約に「返信は未達」と書けば通す。前の失敗で終われなくならないため。
// 同じ手番（同じ message.id の応答）に並べて結果がまだ無いときは通さない。結果を読まずに終わるのを止めるのが、この確かめの目的のため。
// 前の手番の SendMessage に結果が残っていない（手番を打ち切ったなど）ときは、送れたか分からないので「返信は未達」で通す。
export function sendMessageProblem(lines, summary = '') {
  const { uses, last, laterTurn } = sendMessageUses(lines);
  if (!last) return null;
  const use = uses.get(last);
  const { to } = use;
  if (use.result === undefined && !laterTurn) {
    return `最後の SendMessage（宛先 ${to}）の結果がまだ会話ログに無い。同じ手番に並べず、結果を読んでから次の手番で呼び直す`;
  }
  if (summary.includes('返信は未達')) return null;
  const failure = deliveryFailure(use);
  if (!failure) return null;
  const tail = '返すはずだった本文を hub に送って取り次ぎを頼み、';
  if (failure.kind === 'missing') {
    return `最後の SendMessage（宛先 ${to}）の結果が会話ログに残っていない。送れたか分からないので、送り直すか、${tail}要約の \`残り:\` に「${to} への返信は未達 → hub」と書いて呼び直す`;
  }
  if (failure.kind === 'failed') {
    const brief = String(failure.detail ?? '').replace(/\s+/g, ' ').slice(0, 200);
    return `最後の SendMessage（宛先 ${to}）が届いていない（${brief}）。結果の文面が言う形で送り直してから呼び直す。送り直せないなら、${tail}要約の \`残り:\` に「${to} への返信は未達（<理由>） → hub」と書いて呼び直す`;
  }
  return `最後の SendMessage（宛先 ${to}）は相手がオフラインで queued のまま。${tail}要約の \`残り:\` に「${to} への返信は未達のおそれ（queued） → hub」と書いて呼び直す`;
}

// 要約の `残り:` の件を返す。`残り:` が無ければ null。
// 自由な文から件を読み取ろうとすると、件がまとまって1つの `→` で全部が通る穴が残るので、書式を締めて止まる側に倒す:
// バッククォートの中（コマンド・語の引用）を伏せ、最初の `残り:` から後を `；`・`;`・`。`・` - ` で件に割る。
// バッククォートの数が奇数なら、対を取り違えて本文を伏せないよう、何も伏せない。
// 数が偶数なのに対を取り違えた書き方（語の引用と見分けが付かない）は拾わない。
function remainderItems(summary) {
  const balanced = (summary.match(/`/g) ?? []).length % 2 === 0;
  const text = balanced ? summary.replace(/`[^`]*`/g, 'CODE') : summary;
  const head = /残り\s*[:：]/.exec(text);
  if (!head) return null;
  return text
    .slice(head.index + head[0].length)
    .split(/[;；。]|\s-\s/)
    .map((item) => item.trim())
    .filter(Boolean);
}

const OWNED = /\S\s+→\s+([\p{L}\p{N}]\S*)$/u;
// hub の名前の形（`hub`・`hub-55`・`hub-55/mac`・`mac/hub-55`）。引き受け手の語と SendMessage の宛先の両方をこれで見る。
const HUB_NAME = /(?:^|\/)hub(?:-|\/|$)/i;

// 要約の `残り:` の各件に、引き受け手（`→ <引き受け手>`）が書いてあるか。書いてあれば null、無い件があれば理由。
// 済んでいない手順を、引き受け手の無いまま残して終わらないようにする（exit-self.md「終わる条件」「要約」）。
// どの件も「 → <空白を含まない1語>」で終わっていなければ止める。
// 受け持つのは、書式どおりに書いて引き受け手を書き忘れた件まで。書くのはセッション自身で、件の中身（引き受け手が誰か・
// `、` でつないだ別の件が紛れていないか）は文面から決められないので、終わる条件（exit-self.md）を守るセッションに任せる。
export function remainderProblem(summary = '') {
  const items = remainderItems(summary);
  if (!items) return null;
  if (items.length === 0) return '要約の `残り:` に件が無い。残りが無ければ `残り:` ごと消して呼び直す';
  const missing = items.filter((item) => !OWNED.test(item));
  if (missing.length === 0) return null;
  const brief = (item) => (item.length > 80 ? `${item.slice(0, 80)}…` : item);
  return (
    `要約の \`残り:\` に、「→ <引き受け手>」で終わらない件がある（${missing.map((item) => `「${brief(item)}」`).join('・')}）。` +
    '引き受け手の無い件は、ほかのセッションに渡す・hub に起動を頼む・todo にする・ユーザーにやるかを聞く、のどれかにしてから、' +
    '1件ずつ `<何が済んでいないか> → <引き受け手>`（矢印は `→` で前後に空白を置く。引き受け手は空白の無い1語）の形で、件の間を `；` で区切って書き、呼び直す。' +
    '件の中に `。` や前後に空白のある `-` を入れない。コマンドや `;`・`残り:` の語はバッククォートで囲む（todo にした・やらないと決めた件は書かない）'
  );
}

// `→ hub` の件があるのに、会話ログに hub へ届いた SendMessage が無いか。無ければ理由、あるか `→ hub` の件が無ければ null。
// hub は終了ログを読まれるまで手を打てないので、`→ hub` の件は終わる前に hub へ送る（exit-self.md「要約」）。
// 宛先は ListAgents の名前（`hub-55/mac` など。マシン名が前に付く形も見る）で、hub の名前の形で見分ける。
// 結果がまだ無い・届かなかった呼び出しは数えない（止まる側に倒す）。hub へのどの呼び出しでも足り、`→ hub` の件を運んだかまでは見ない。
// hub に送れないときは、exit-self.md のとおりユーザーに聞いて引き受け手を書き直すので、ここに逃げ道は置かない。
export function hubNoticeProblem(lines, summary = '') {
  const items = remainderItems(summary) ?? [];
  // 引き受け手の語と宛先の後ろに付いた記号（`hub）` など）は外して見る。
  const isHub = (name) => HUB_NAME.test(String(name ?? '').replace(/[^\p{L}\p{N}]+$/u, ''));
  const hubItems = items.filter((item) => isHub(OWNED.exec(item)?.[1]));
  if (hubItems.length === 0) return null;
  const { uses } = sendMessageUses(lines);
  const toHub = [...uses.values()].filter((use) => isHub(use.to));
  if (toHub.some((use) => !deliveryFailure(use))) return null;
  const brief = (item) => (item.length > 80 ? `${item.slice(0, 80)}…` : item);
  return (
    `要約の \`残り:\` に \`→ hub\` の件がある（${hubItems.map((item) => `「${brief(item)}」`).join('・')}）のに、会話ログに hub へ届いた SendMessage が無い。` +
    'その件を hub（ListAgents に出る名前）へ SendMessage で送り、結果を読んでから次の手番で呼び直す（届かなかった返信は本文も添える）。' +
    'hub が一覧にいない・送れないなら、その件を AskUserQuestion でユーザーに聞いて決め、要約を書き直す'
  );
}

// --unchecked の了承に使う選択肢の名前。exit-self.md と SKIP の文面も、この名前で聞くよう書く。
export const UNCHECKED_LABEL = '確かめずに閉じる';

// since（ISO 時刻）より後に出した AskUserQuestion で、ユーザーが label の選択肢を選んだか。
// --unchecked（確かめ役が答えなかったときに、確かめずに閉じる）を、ユーザーが了承したときに限るため。
// 答えの文面は `"<問い>"="<選んだ選択肢>"` の形（2.1.332 で実測）。断られた・取り消された結果（is_error）と、ほかの問いの答えは数えない。
export function askedSince(lines, since, label = UNCHECKED_LABEL) {
  // 選択肢の名前の完全一致（推奨の印が付いてもよい）。前方一致だと「確かめずに閉じるのは待つ」も通る。
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const chose = (text) => new RegExp(`="${escaped}(?: \\(Recommended\\))?"`).test(text);
  const from = Date.parse(since);
  if (!Number.isFinite(from)) return false;
  const asked = new Set();
  for (const line of lines) {
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (record?.isSidechain) continue;
    const content = record?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (record.type === 'assistant' && block?.type === 'tool_use' && block.name === 'AskUserQuestion' && Date.parse(record.timestamp ?? '') > from) asked.add(block.id);
      else if (record.type === 'user' && block?.type === 'tool_result' && asked.has(block.tool_use_id) && block.is_error !== true && chose(toolResultText(block.content))) return true;
    }
  }
  return false;
}

function toolResultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('');
  return '';
}
