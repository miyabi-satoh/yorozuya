#!/usr/bin/env node
// run-in-tab.mjs の記録から、重い処理の所要時間を、リポジトリと処理ごとに集計する。列をふさいだ時間の合計が長い順に出す。
//
//   node heavy-times.cjs [--repo <リポジトリの名前>] [--days <日数>] [--dir <記録の置き場>] [--json]
//
// 記録は一時フォルダーにあり、OS が古いものから消す。どこまで残っているかはマシンで違うので、残っている期間も出す。
// - 合計は、失敗した回と止めた回も含む（その間も列の枠を使うため）。最短・中央値・最長は、うまく終わったと言える回だけ
//   （`just check | tail` のように、失敗が終了コードに出ないコマンドの回は、うまく終わったと言えない）。
// - 1回でいくつかの処理を続けて流した回は、処理ごとの長さが分からないので、まとめて1つの処理として数える。
// - 列に並ばない軽い処理・並んだ処理の中から作ったタブ（外側の回に入っている）・まだ終わっていない回・開発サーバー・順番を待つ間にやめた回は数えない。
// - コマンドの引用の中身は空にして出す（commands.cjs の読み方）。引用の中だけが違う回は、同じ形にまとまる。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { classify, exitTells } = require('./commands.cjs');
const { MINUTE, SPLIT_MS, TARGET_MS, configOf, median, readJson, repoName, runsRoot } = require('./heavy-queue.cjs');

const DEFAULT_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;
// 合計がこれより短い処理は、文の出力では数だけを出す。
const SHOWN_SECONDS = 60;

// 一時フォルダーに置いたスクリプトの場所。使い捨てのものは、名前が同じでも中身が違うので、場所ごとに別の処理として数える。
const TEMP = /[\\/](?:tmp|temp|T)[\\/]/i;
const tempScript = (command) => command.split(' ').filter((word) => !word.startsWith('-')).slice(0, 2).find((word) => TEMP.test(word)) ?? '';

// 続けて流れる同じ種類は「just check ×2」とまとめる。
function nameOf(steps) {
  const counts = new Map();
  for (const { key } of steps) counts.set(key, (counts.get(key) ?? 0) + 1);
  return [...counts].map(([key, n]) => (n > 1 ? `${key} ×${n}` : key)).join(' + ');
}

// 同じ処理を1回の中で繰り返すもの。1回ずつの長さが分からないので、繰り返さない回と混ぜない。
const LOOP = /(?:^|[\s;&|(])(?:for|while|until)\s[\s\S]*?\bdo\s[\s\S]*\bdone\b/;

// 始まって終わった回を { repo, name, place, command, ok, seconds, startedAt } で返す。place は、一時フォルダーのスクリプトの場所。ok は、うまく終わったと言えるか。
// repo を渡すと、そのリポジトリの回だけ。コマンドの見分けは git や just を呼んで遅いので、場所にもコマンドにも名前が出ない回は見分ける前に除く。
function readRuns(dir, { since = 0, repo, light = configOf().light } = {}) {
  const runs = [];
  const seen = new Map();
  const look = (command, cwd) => {
    const id = JSON.stringify([command, cwd]);
    if (!seen.has(id)) seen.set(id, classify(command, cwd, light));
    return seen.get(id);
  };
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  for (const name of names) {
    const job = readJson(path.join(dir, name, 'job.json'));
    if (typeof job?.command !== 'string' || typeof job.cwd !== 'string' || job.ticket) continue;
    if (repo && !`${job.cwd}\n${job.command}`.includes(repo)) continue;
    // 順番を待つ間にやめた回の exit.json には、待っていた長さが seconds に入る。queued の無い、列に並ぶ前の版の記録には started.json が無い。
    if (job.queued && !fs.existsSync(path.join(dir, name, 'started.json'))) continue;
    // 開発サーバーは、枠を返した後も、タブを閉じるまでの長さが seconds に入る。
    if (fs.existsSync(path.join(dir, name, 'settled.json'))) continue;
    const exit = readJson(path.join(dir, name, 'exit.json'));
    const startedAt = Date.parse(exit?.startedAt);
    if (!Number.isFinite(startedAt) || !Number.isFinite(exit.seconds) || startedAt < since) continue;
    const { queue, steps } = look(job.command, job.cwd);
    if (!queue || steps.length === 0) continue;
    const at = repoName(steps[0].cwd ?? job.cwd);
    if (repo && at !== repo) continue;
    runs.push({
      repo: at,
      name: `${nameOf(steps)}${LOOP.test(job.command) ? '（繰り返し）' : ''}`,
      place: steps.map(({ command }) => tempScript(command)).join(' '),
      command: steps.map(({ command }) => command).join(' && '),
      ok: exit.code === 0 && !exit.interruptedBy && exitTells(job.command, job.cwd),
      seconds: exit.seconds,
      startedAt,
    });
  }
  return runs;
}

function groupBy(items, keyOf) {
  const groups = new Map();
  for (const item of items) {
    const key = keyOf(item);
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  return [...groups.values()];
}

function measure(runs) {
  const passed = runs.filter(({ ok }) => ok).map(({ seconds }) => seconds);
  return {
    totalSeconds: runs.reduce((sum, { seconds }) => sum + seconds, 0),
    count: runs.length,
    failed: runs.length - passed.length,
    minSeconds: passed.length > 0 ? Math.min(...passed) : null,
    medianSeconds: median(passed),
    maxSeconds: passed.length > 0 ? Math.max(...passed) : null,
  };
}

const byTotal = (a, b) => b.totalSeconds - a.totalSeconds;

function summarize(runs) {
  return groupBy(runs, ({ repo, name, place }) => JSON.stringify([repo, name, place]))
    .map((group) => ({
      repo: group[0].repo,
      name: group[0].name,
      ...measure(group),
      variants: groupBy(group, ({ command }) => command)
        .map((same) => ({ command: same[0].command, ...measure(same) }))
        .sort(byTotal),
    }))
    .sort(byTotal);
}

const minutes = (seconds) => (seconds === null ? '-' : (seconds / 60).toFixed(1));
const day = (ms) => {
  const at = new Date(ms);
  return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`;
};
const cut = (text) => (text.length > 160 ? `${text.slice(0, 159)}…` : text);
const countText = ({ count, failed }) => `${count}回${failed > 0 ? `（うち成功と言えない回 ${failed}）` : ''}`;
// 1件の長さの目安（SKILL.md）を、中央値が超えていれば示す。
const overText = (seconds) => {
  const over = [SPLIT_MS, TARGET_MS].find((ms) => seconds * 1000 > ms);
  return over ? `（${over / MINUTE}分超）` : '';
};
const lengthText = ({ minSeconds, medianSeconds, maxSeconds }) => `${minutes(minSeconds)} / ${minutes(medianSeconds)} / ${minutes(maxSeconds)}分${overText(medianSeconds)}`;

function text(runs, rows) {
  if (runs.length === 0) return `${os.hostname()}: 終わった重い処理の記録がない`;
  const starts = runs.map(({ startedAt }) => startedAt);
  const lines = [
    `${os.hostname()}: ${day(Math.min(...starts))} から ${day(Math.max(...starts))} までに始まった ${runs.length} 回`,
    '合計 | 回数 | 最短 / 中央値 / 最長 | 処理',
  ];
  const shown = rows.filter(({ totalSeconds }) => totalSeconds >= SHOWN_SECONDS);
  for (const row of shown) {
    lines.push(`${minutes(row.totalSeconds)}分 | ${countText(row)} | ${lengthText(row)} | ${row.repo}: ${cut(row.name)}`);
    if (row.variants.length === 1 && row.variants[0].command === row.name) continue;
    for (const variant of row.variants) lines.push(`    ${minutes(variant.totalSeconds)}分 | ${countText(variant)} | ${lengthText(variant)} | ${cut(variant.command)}`);
  }
  if (rows.length > shown.length) lines.push(`ほかに、合計が ${SHOWN_SECONDS / 60} 分に満たない処理が ${rows.length - shown.length} 種類`);
  return lines.join('\n');
}

function main(argv) {
  const { values } = parseArgs({ args: argv, options: { repo: { type: 'string' }, days: { type: 'string' }, dir: { type: 'string' }, json: { type: 'boolean' } } });
  const days = values.days === undefined ? DEFAULT_DAYS : Number(values.days);
  if (!(days > 0)) throw new Error(`--days は0より大きい数で書く: ${values.days}`);
  const runs = readRuns(values.dir ?? runsRoot(), { since: Date.now() - days * DAY_MS, repo: values.repo });
  const rows = summarize(runs);
  process.stdout.write(values.json ? `${JSON.stringify({ host: os.hostname(), rows })}\n` : `${text(runs, rows)}\n`);
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = { readRuns, summarize };
