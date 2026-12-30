// Herdr の CLI を叩く。失敗は null で返し、判断は呼び出し側に残す。

import { spawnSync } from 'node:child_process';

let lastError = '';

export function herdrError() {
  return lastError.trim();
}

export function herdr(args) {
  // windowsHide の理由は hc.mjs の hc() と同じ。
  const result = spawnSync('herdr', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  if (result.error) {
    lastError = String(result.error.message ?? result.error);
    return null;
  }
  if (result.status !== 0) {
    lastError = result.stderr ?? '';
    return null;
  }
  lastError = '';
  return result.stdout;
}

export function herdrJson(args) {
  const out = herdr(args);
  if (out === null) return null;
  try {
    return JSON.parse(out);
  } catch {
    // ここで黙って null を返すと、herdr() が成功時に空にした lastError がそのまま残り、
    // 呼び出し側の「（理由）」が空括弧になる。読めなかったこと自体を理由にする。
    lastError = `herdr の出力を JSON として読めない: ${out.trim().slice(0, 200)}`;
    return null;
  }
}

// 直近のエラーの code。Herdr は失敗時に {"error":{"code":...}} を stderr に出す。
// stderr 全文への部分一致で判定すると、message に紛れた語を拾って誤判定する。
export function herdrErrorCode() {
  try {
    return JSON.parse(lastError)?.error?.code ?? '';
  } catch {
    return '';
  }
}

// agent prompt がこれらを返したときは、入力を送る前に弾かれている。
// agent_blocked と agent_not_ready は Herdr の文書に「入力を送る前に弾く」とある。
// agent_not_found と empty_agent_prompt は実測した。server_not_running は、サーバーが
// 動いていないなら何も届いていない。
// ここに無いコードは「送られたかもしれない」側として扱う（呼び出し側で FAIL にする）。
export const SEND_REFUSED = new Set([
  'agent_blocked',
  'agent_not_ready',
  'agent_not_found',
  'empty_agent_prompt',
  'pane_not_found',
  'server_not_running',
]);

// 入力欄に打ち込む。`/exit` や `@<資料>` など、スラッシュコマンドや特殊な参照記法を
// 確実に効かせるにはこの経路が要る（クロスセッションのメッセージは普通のテキストとして届く）。
// 承認・質問ダイアログで止まっている相手は Herdr が agent_blocked で弾く（入力は送られない）。
export function prompt(target, text) {
  return herdr(['agent', 'prompt', target, text]) !== null;
}

// 入力欄の書きかけが、送った依頼の文そのもの（送信されずに残ったもの）か。折り返しの改行と字下げで空白が変わるので、
// 空白を除いて全体が一致するかで見る。一部の一致で通すと、ほかの書きかけまで Enter で送ってしまう。
// 一致しなければ Enter を送らずに止まる（ユーザーが画面を見て押す）ので、厳しく倒す。サジェスト（薄字）は inputDraft の時点で落ちている。
export function draftIsRequest(draft, text) {
  const squash = (value) => value.replace(/\s+/g, '');
  const seen = squash(draft ?? '');
  return seen.length > 0 && seen === squash(text);
}

// 依頼を送り、相手が受け取って動き出したかまで確かめる。Enter だけが落ちて、依頼が入力欄に残ることがある（原因は分かっていない）。
// 送った後の状態は agent prompt の --wait で見る。別に agent wait を呼ぶと、送る前からの working（起動の処理など）でも通ってしまうため。
// 返すのは次のどれか。
// - { result: 'started' }: 送った後に working か blocked になった。blocked は、送る前に止まっていれば Herdr が
//   agent_blocked で弾くので、受け取った後の新セッション自身の問いや許可の画面。
// - { result: 'resent' }: 動き出さず、入力欄に依頼の文だけが残っていたので、Enter を1回送り直して動き出した。
// - { result: 'refused', detail }: 送る前に弾かれた（SEND_REFUSED）。入力欄には何も入っていない。
// - { result: 'unknown', detail }: 送られたかもしれないが、動き出したのを確かめられない。
export function submitAndConfirm(pane, text, timeoutMs = 30000) {
  const until = ['--until', 'working', '--until', 'blocked', '--timeout', String(timeoutMs)];
  // --wait は送る前から続いているターンの終わりでも通る（Herdr の help）。起動の処理が動いている間に送らないよう、
  // 入力を待つ状態になるのを先に待つ。取れなくても送りはする（送らないと資料が渡らない）。
  herdr(['agent', 'wait', pane, '--until', 'idle', '--until', 'done', '--timeout', '10000']);
  if (herdr(['agent', 'prompt', pane, text, '--wait', ...until]) !== null) return { result: 'started' };
  const code = herdrErrorCode();
  if (SEND_REFUSED.has(code)) return { result: 'refused', detail: herdrError() };
  if (code !== 'agent_prompt_stalled' && code !== 'timeout') return { result: 'unknown', detail: herdrError() };
  const draft = inputDraft(pane);
  if (!draftIsRequest(draft, text)) {
    const detail =
      draft === null ? '動き出さず、入力欄も読めない' : draft === '' ? '動き出さず、入力欄は空' : `動き出さず、入力欄に依頼と違う文がある: ${draft.slice(-80)}`;
    return { result: 'unknown', detail };
  }
  if (herdr(['agent', 'send-keys', pane, 'Enter']) === null) return { result: 'unknown', detail: `Enter を送れない（${herdrError()}）` };
  // Enter の直前は入力欄で待っていた（動いていない）ので、ここで別に待っても、送る前からの working を拾うことは無い。
  if (herdr(['agent', 'wait', pane, ...until]) !== null) return { result: 'resent' };
  return { result: 'unknown', detail: `入力欄に残った依頼へ Enter を送り直しても動き出さない（${herdrError()}）` };
}

// 前景のプロセスグループがシェルに戻っていれば、そのペインの claude は終了している。
// どちらのフィールドも schema 上は省略も null もありうる（required は pane_id だけ）。
// 欠けたまま比べると undefined === undefined で「戻った」ことになってしまうので、
// 両方が整数のときだけ判定する。claude が走っている最中に起動へ進むと、取り返しがつかない。
export function shellIsBack(pane) {
  const info = herdrJson(['pane', 'process-info', '--pane', pane])?.result?.process_info;
  if (!info) return false;
  const group = info.foreground_process_group_id;
  const shell = info.shell_pid;
  if (!Number.isInteger(group) || !Number.isInteger(shell)) return false;
  return group === shell;
}

// 呼び出し元自身のペイン（pane current の結果そのまま）。取得できなければ undefined。
// $HERDR_PANE_ID はペイン移動前の ID のまま残ることがあるので、使わずに現在の ID を引き直す。
export function currentPane() {
  return herdrJson(['pane', 'current', '--current'])?.result?.pane;
}

// agent get の結果そのまま。種別・名前・セッションIDをまとめて照合したいときに使う。
// 取得できなければ null。
export function agentInfo(target) {
  return herdrJson(['agent', 'get', target])?.result?.agent ?? null;
}

export function agentStatus(pane) {
  return agentInfo(pane)?.agent_status ?? '';
}

// 画面を読む。ステータスラインの空白はノーブレークスペースで来ることがある（実測）。
// 画面で見たとおり普通の空白で書いたパターンが当たるよう、揃えてから返す。
export function readScreen(pane) {
  const screen = herdr(['pane', 'read', pane, '--source', 'visible']);
  if (screen === null) return null;
  return screen.replace(/\u00a0/g, ' ');
}

// 入力欄の書きかけを返す。無ければ ''、読めなければ null。
// /exit や /clear を打ち込む前に見る。書きかけの末尾につながって、書きかけごと送信されるため
// （2026-09-25 に実際に起きた）。
// 薄字（SGR 2）はサジェストなので数えない。そのため ANSI 付きで読み、薄字の間の文字を落とす。
// 枠は ANSI を外した行で探す。上枠は下枠から上へ見て最初の「行頭が ─ の行」（セッション名が右端に載る）。
export function inputDraft(pane) {
  const raw = herdr(['pane', 'read', pane, '--source', 'visible', '--format', 'ansi']);
  return raw === null ? null : draftFromScreen(raw);
}

// 端末の制御列（CSI・OSC）。
const ANSI = /\x1b\[[0-9;:?<=>]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g;

// inputDraft の読み取りの本体。ANSI 付きの画面を受け取る。
export function draftFromScreen(raw) {
  const lines = raw.replace(/\r/g, '').split('\n');
  const plain = lines.map((line) => line.replace(ANSI, ''));
  const bottom = bottomBorder(plain);
  if (bottom < 0) return null;
  let top = bottom - 1;
  while (top >= 0 && !plain[top].startsWith('─')) top -= 1;
  if (top < 0) return null;
  // コロン区切りの SGR は薄字の入り切りを読み違えうるので、読めない扱いにする（Herdr の出力では見ていない）。
  if (lines.slice(top + 1, bottom).some((line) => /\x1b\[[0-9;]*:[0-9;:]*m/.test(line))) return null;
  const text = lines
    .slice(top + 1, bottom)
    .map((line) => {
      let dim = false;
      let kept = '';
      // 制御列はまとめて切り出す。コロン区切りの SGR・`?` 付きの CSI・OSC も切り出さないと、後ろの文字ごと落として書きかけを見逃す。
      for (const part of line.split(new RegExp(`(${ANSI.source})`))) {
        const sgr = part.match(/^\x1b\[([0-9;]*)m$/);
        if (sgr) {
          // 色の指定（38・48・58 に続く 5;n か 2;r;g;b）の中の数は、薄字や解除の指定ではないので読み飛ばす。
          // 空の引数は 0（解除）として扱う。
          const codes = sgr[1].split(';').map((code) => (code === '' ? 0 : Number(code)));
          for (let i = 0; i < codes.length; i += 1) {
            const code = codes[i];
            if (code === 38 || code === 48 || code === 58) {
              i += codes[i + 1] === 5 ? 2 : codes[i + 1] === 2 ? 4 : 1;
            } else if (code === 2) dim = true;
            else if (code === 0 || code === 22) dim = false;
          }
        } else if (!part.startsWith('\x1b') && !dim) {
          kept += part;
        }
      }
      return kept;
    })
    .join('\n');
  return text.replace(/^\s*❯/, '').trim();
}

// 入力欄の下枠: 下から見て最初の「行頭から ─ だけの行」。見つからなければ -1。
// 行頭を見るのは、会話に映った別ペインの画面（herdr pane read の出力）の枠を拾わないため。
// ツールの出力は字下げして表示されるので、その中の枠は行頭から始まらない。
function bottomBorder(lines) {
  let index = lines.length - 1;
  while (index >= 0 && !/^─+\s*$/.test(lines[index])) index -= 1;
  return index;
}

// バックグラウンドのエージェントを走らせている間は、ステータスラインの下に一覧が並ぶ（2.1.274 で実測と同梱コード）。
// 行頭は `❯ ` か空白2つ、入れ子なら `├ `・`└ ` が続き、丸印は `⏺`（macOS 以外は `●`）か `◯`。
// 例: `  ⏺ main`、`  ◯ general-purpose …`、`❯ ◯ …`、`    └ ◯ …`。
// ステータスラインの行（`  Model: … | Ctx Used: … | …`）やモードラインはこのパターンに当たらない。
const AGENT_LIST_LINE = /^(?:❯|\s)\s*(?:[├└]\s)?[⏺●◯]\s/;

// モードライン（`⏵⏵ auto mode on · 1 monitor · ← for agents`・`⏵⏵ auto mode on · 3 background tasks · ↓ to manage` の形）から
// バックグラウンドのシェル・Monitor・サブエージェントの数を読む。自己申告（「バックグラウンド処理はありません」）が
// 実際のハーネスの追跡と食い違うことがある（2026-09-11 に別プロジェクトで起きた事故と同種）ため、
// /exit の前にここで機械的に照合する。
// 入力欄の下枠より下を、エージェント一覧の行を除いてすべて見る。一覧はモードラインの下に並ぶので、
// 末尾の数行だけを見ると押し出される。モードの名前（auto・accept edits など）には頼らない。
// 見つからなければ null（バックグラウンド無し、または読めなかった。呼び出し側は SKIP にしない）。
// 実測: 2026-09-23・2026-09-24 に「1 monitor」「1 shell」「2 shells」を確認。
// 2.1.353 から、バックグラウンドの処理をまとめて「3 background tasks」の形で出す（2026-12-21 に Windows で確認）。
// 名詞の形に頼らず、` · ` で区切った欄のうち数で始まるものを数える（語が増えても、狭い端末で末尾が切れても当たる）。
// 数え過ぎは止まる側、見落としは裏の処理を失う側なので、広めに当てる。
export function backgroundWorkHint(pane) {
  return backgroundHintFromScreen(readScreen(pane));
}

// backgroundWorkHint の読み取りの本体。画面の文字を受け取る（hc.mjs も使う）。
export function backgroundHintFromScreen(screen) {
  if (screen === null) return null;
  const lines = screen.split('\n');
  const bottom = bottomBorder(lines);
  if (bottom < 0) return null;
  for (const line of lines.slice(bottom + 1)) {
    if (AGENT_LIST_LINE.test(line) || !line.includes(' · ')) continue;
    const total = line.split(' · ').reduce((sum, field) => sum + Number(field.trim().match(/^(\d+)\s+\S/)?.[1] ?? 0), 0);
    if (total > 0) return line.trim();
  }
  return null;
}

// 名前が空いていれば ''、握られていればそのペインID、一覧が取れなければ null。
// 呼び出し側は null を「空き」と混ぜないこと。混ぜると一過性のエラーで待ちを打ち切る。
export function paneHoldingName(name) {
  const agents = herdrJson(['agent', 'list'])?.result?.agents;
  // 形が変わって配列でなければ、.find() が例外を投げて後片付けの途中で落ちる。取得失敗と同じ扱いにする。
  if (!Array.isArray(agents)) return null;
  return agents.find((agent) => agent.name === name)?.pane_id ?? '';
}

// 旧のペインの claude の --model・--effort は引き継げない。herdr pane get/current の出力に前景の argv が無く（実測）、
// 起動の引数を知る手段が無いため。hc 版（lib/hc.mjs の claudeFlagsOf）だけが引き継ぐ。
export function startAgent(name, pane) {
  return herdr(['agent', 'start', name, '--kind', 'claude', '--pane', pane, '--timeout', '60000']) !== null;
}

// Herdr のエージェント名の規則。後戻りできない操作の前に確かめる。
export const NAME_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
export const badNameMessage = (name) => `Herdr の名前の規則（先頭は小文字・英数と _ - のみ・32字以内）に合わない: ${name || '（空）'}`;

const slot = new Int32Array(new SharedArrayBuffer(4));
export function sleep(seconds) {
  Atomics.wait(slot, 0, 0, seconds * 1000);
}

// 名前が空くまで待つ。Herdr は閉じたペインの名前をすぐ外すとは限らない。
// 空いたら true。取得できない回は「空き」と見なさず待ち続ける。
export function waitForNameRelease(name, seconds) {
  for (let i = 0; i < seconds; i += 1) {
    if (paneHoldingName(name) === '') return true;
    sleep(1);
  }
  return paneHoldingName(name) === '';
}
