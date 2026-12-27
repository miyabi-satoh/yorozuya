#!/usr/bin/env node
// PreToolUse の hook。重い処理 (ビルド・テスト・push など) を、マシンの列 (heavy-queue.cjs) に並ばせる。
// 列に並ばない形で流そうとしたら止めて、並ぶ形を案内する。始めるかは列が決めるので、ここでは測りも判断もしない。
// 何が重いかは commands.cjs（プロジェクトの `.claude/heavy-commands.json` と既定）で決める。
//
// 止めるもの:
// - 列に並ばずに流す重い処理（その場で流す・hc run や herdr pane run で別の端末へ直に送る）
// - ほかのマシンへ、そのマシンの列に並ばせずに送る重い処理（hc run --on・hc exec --on・ssh）
// - 並ぶ形でも、前景で流すと順番待ちの間に Bash の timeout で切れるもの（すぐ始まらないときだけ、run_in_background を求める）
// 止めずに案内だけするもの: 列に並ぶ形で、15分を超えそうな処理（分けられるなら分けて並ばせる）
// ユーザーに確かめるもの: 列の順番を変える `heavy-queue.cjs top`（設定の topFrom のフォルダーのセッションは、ユーザーの言葉を受けて動かすので通す）
//
// 入力や設定が読めないときは、止めずに通す (hook の不具合で作業を止めないため)。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { CONFIG_PATH, commandSegments, hasPrePushHookAt, heavySegments, isPlaceholder, loadConfig, segmentContext } = require('./commands.cjs');
const queue = require('./heavy-queue.cjs');

const QUEUED = new Set(['tab', 'queue']);

// 重い処理が含まれるか（別の端末や列に並ぶ形で流すものも含む）。ship-to-main のマージのスクリプトも使う。
function isHeavy(input, config, prePush, context) {
  const command = input.tool_input?.command;
  return typeof command === 'string' && heavySegments(command, config, prePush, context).length > 0;
}

function output(hookSpecificOutput) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...hookSpecificOutput } }));
}

// 重い処理を流す別の端末の道具。hc を一番先に見る (hc の端末は core を起動した環境の HERDR_ENV=1 を引き継ぐことがある。
// restart-sessions の scripts/lib/mux.mjs と同じ見分け方)。
function tabTool() {
  if (process.env.HC_TERMINAL_ID) return 'hc';
  if (process.env.HERDR_ENV === '1') return 'Herdr';
  return null;
}

const scriptPath = (name, dir = __dirname) => path.join(dir, name).replace(/\\/g, '/');

// 止めた理由の書き出し「重い処理は、」は、止めた数を数える側が見分けるので変えない。
function outsideReason(segments, tool = tabTool(), dir) {
  const remote = segments.find(({ via }) => via === 'remote');
  const scripts = [...new Set(segments.filter(({ outer }) => outer?.script).map(({ outer }) => outer.words.join(' ')))];
  const names = `見つけた重い処理: ${[...new Set(segments.map(({ key }) => key))].join('・')}${scripts.length > 0 ? `（${scripts.join('・')} の中。この使い方では流れないなら、${CONFIG_PATH} の light に書く）` : ''}`;
  if (remote) {
    return [
      '重い処理は、ほかのマシンへ直に送らず、そのマシンの列に並ばせてください。直に送ると、向こうで実行中の処理に重なります。',
      names,
      'そのマシンのセッションに依頼するか、向こうの列を通して流します:',
      `hc run --on <マシン> --cwd <向こうのフォルダー> -- node <向こうのホーム>/.claude/skills/heavy-task/scripts/heavy-queue.cjs run -- '<コマンド>'`,
    ].join('\n');
  }
  if (!tool) {
    return ['重い処理は、マシンの列に並ばせて流してください。番が来たら始まります。', names, `node ${scriptPath('heavy-queue.cjs', dir)} run -- '<コマンド>'`].join('\n');
  }
  return [
    `重い処理は、${tool} の別の${tool === 'hc' ? '端末' : 'タブ'}で、マシンの列に並ばせて流してください。番が来たら始まり、ログと終了コードが残ります。`,
    names,
    `node ${scriptPath('run-in-tab.mjs', dir)} --label <用途> --expect <見込みの分> -- '<コマンド>'`,
    ...(process.platform === 'win32' ? ['タブのコマンドは Windows でも Git Bash で動くので、PowerShell の書き方（Set-Location・$env: など）でなく bash の書き方で渡します。'] : []),
    '待つ間は run_in_background で流し、ほかの作業を進めてください。',
  ].join('\n');
}

const waitReason = (why) =>
  ['重い処理は、今は順番待ちになるので、run_in_background: true を付けて流してください（前景では、待つ間に Bash の timeout で切れます）。', `今の列: ${why}`, '列は番が来たら自動で始め、終わると結果が届きます。それまで、ほかの作業を進めてください。'].join('\n');

const splitAdvice = (why) =>
  `この処理は、1件の長さの目安（15分）を超えそうです（${why}）。後ろに並んだ処理は、その間ずっと待ちます。15分以内の単位に分けられるなら、分けて並ばせ直し、次の単位は前の単位が終わってから並ばせてください（1つのコマンドで続けて流すのは、分けたことになりません）。まだ分けられない処理は、このまま流してかまいません。`;

const expandHome = (dir) => path.resolve(dir.replace(/^~(?=[\\/]|$)/, os.homedir()));

function movesQueue(command, cwd) {
  // パスを引用していると語が空になるので、元の文も見る。
  const quoted = /heavy-queue\.cjs["']\s+top\b/.test(command);
  return commandSegments(command, { cwd }).some(({ words }) => words[1] !== undefined && words.some((word, i) => words[i + 1] === 'top' && (/(^|[\\/])heavy-queue\.cjs$/.test(word) || (quoted && isPlaceholder(word)))));
}

// 決めたこと（hook の出力）を返す。止めないなら null。
async function decide(input, projectDir) {
  const command = input.tool_input?.command;
  if (typeof command !== 'string') return null;
  let config;
  try {
    config = loadConfig(projectDir);
  } catch (error) {
    return { additionalContext: `${CONFIG_PATH} を読めないため、重い処理の見張りが効いていません: ${error.message}` };
  }
  const cwd = input.cwd || projectDir;
  if (movesQueue(command, cwd) && !queue.configOf().topFrom.some((dir) => expandHome(dir) === path.resolve(cwd))) {
    return { permissionDecision: 'ask', permissionDecisionReason: '重い処理の列の順番を変えて、待っている処理を先頭へ移そうとしています。急ぐと言った処理なら許可してください。' };
  }
  const heavy = heavySegments(command, config, (dir) => hasPrePushHookAt(cwd, dir), segmentContext(cwd, config));
  const outside = heavy.filter(({ via }) => !QUEUED.has(via));
  if (outside.length > 0) return { permissionDecision: 'deny', permissionDecisionReason: outsideReason(outside) };
  let long = null;
  for (const { sent, via } of commandSegments(command, { cwd })) {
    // 別の端末やほかのマシンの中で並ぶものは、ここでは待たず、長さも分からない。
    const fields = sent && !via && queue.describe({ command: sent.command, root: sent.cwd ?? cwd });
    if (!fields) continue;
    const why = !input.tool_input.run_in_background && queue.wouldWait(fields);
    if (why) return { permissionDecision: 'deny', permissionDecisionReason: waitReason(why) };
    long ??= queue.tooLong(fields, sent.expectMinutes);
  }
  return long && { additionalContext: splitAdvice(long) };
}

async function main() {
  let input;
  try {
    input = JSON.parse(fs.readFileSync(0, 'utf8'));
  } catch {
    return;
  }
  const projectDir = process.env.CLAUDE_PROJECT_DIR || input.cwd;
  if (!projectDir) return;
  const result = await decide(input, projectDir);
  if (result) output(result);
}

if (require.main === module) {
  // hook の不具合で作業を止めない。
  main().catch(() => {});
} else {
  module.exports = { decide, hasPrePushHookAt, isHeavy, loadConfig, outsideReason };
}
