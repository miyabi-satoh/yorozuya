#!/usr/bin/env node
// セッションの一覧（lib/registry.mjs）を読み書きする唯一の入口。
// usage: sessions.mjs <操作> ['<引数の JSON>']
//        sessions.mjs --rpc <base64 の {op, args}>   （ほかのマシンの lib/registry-client.mjs が hc exec で呼ぶ形）
// 操作は lib/registry.mjs の OPS（register・exit・close-failed・move・stop・whoami・children・snapshot・notice・apply・list・seen）。
// 人が見るのは `list`（全部の行）と `list '{"open":true}'`（終わっていない行）くらいで、ほかはスクリプトが呼ぶ。
// `parent` だけはこのマシンで組み立てる: 呼び出し元の端末の行から親を引き、親の今の端末の名前（ListAgents に出る形）と生死を返す。
// 仕事を終えた子が、最終報告を返す宛名を引くのに使う（exit-self.md「親へ結果を返す」）。
//   {"kind":"user"}（親はユーザー。SendMessage は送らない）
//   {"kind":"unknown"}（自分が一覧に無い。依頼文に宛名があればそこへ返す）
//   {"kind":"session","name":"hub-23","live":true,"title":…,"sid":…}（name は SendMessage の宛名。live が false なら、親は終わっている）
// 結果は JSON を標準出力に1行で出す。失敗は SKIP で終了コード 1。届かずに溜めた書き込みは {"queued":true} で終了コード 0。
//
// --rpc は一覧のマシンでだけ受ける（ほかのマシンで受けると、溜める・送るがその先でまた起きて輪になる）。

import { reporter } from './lib/cli.mjs';
import { addressOf, machineMap, selfWho } from './lib/fleet.mjs';
import { hcError, isClaude, terminalInfo } from './lib/hc.mjs';
import { callRegistry, localHost, REFUSED, registryConfig } from './lib/registry-client.mjs';
import { applyOp, openRegistry, RefusedError } from './lib/registry.mjs';

const { log, skip } = reporter('sessions');
const argv = process.argv.slice(2);

// --rpc で中身を断るとき（引数の誤り・知らない操作）だけ、REFUSED の印を付けて終了コード 1 で返す。呼んだ側は、この印のあるものだけを
// 溜めた操作から捨てる（lib/registry-client.mjs）。設定・ホスト・一覧のファイルを開けない・混んでいるなど、環境の失敗は印を付けずに 75 で返し、
// 溜めたまま残させる。直れば通るものを捨てて、最終報告を失わないため。
const refuse = (message) => {
  process.stderr.write(`[sessions] ${REFUSED}: ${message}\n`);
  process.exit(1);
};
const tempfail = (message) => {
  process.stderr.write(`[sessions] ${message}\n`);
  process.exit(75);
};

if (argv[0] === '--rpc') {
  const config = registryConfig();
  if (config === null) tempfail('config.local.json に registry が無い');
  if (config.error) tempfail(config.error);
  if (localHost() !== config.host) tempfail(`--rpc は一覧のマシン（${config.host}）でだけ受ける。ここは ${localHost()}`);
  let request;
  try {
    request = JSON.parse(Buffer.from(argv[1] ?? '', 'base64').toString('utf8'));
  } catch (error) {
    refuse(`--rpc の中身を読めない（${error.message}）`);
  }
  let db;
  try {
    db = openRegistry(config.db);
  } catch (error) {
    tempfail(`一覧のファイル（${config.db}）を開けない: ${error.message}`);
  }
  try {
    process.stdout.write(`${JSON.stringify(applyOp(db, request?.op, request?.args ?? {}))}\n`);
  } catch (error) {
    if (error instanceof RefusedError) refuse(`${request?.op}: ${error.message}`);
    tempfail(`${request?.op} が失敗した: ${error.message}`);
  } finally {
    db.close();
  }
  process.exit(0);
}

const [op, json] = argv;
if (op === 'parent') {
  const map = machineMap();
  if (!map) skip(`hc machine ls を読めない（${hcError()}）`);
  const me = selfWho(map);
  if (!me) skip('自分の端末で claude が動いていない（HC_TERMINAL_ID の端末を引けない）');
  const outcome = callRegistry('whoami', { sid: me.sid, machine: me.machine, terminal: me.terminal });
  for (const note of outcome.notes ?? []) log(note);
  if (outcome.disabled) skip('config.local.json に registry が無いので、一覧から親を引けない。依頼文に書かれた宛名に返す');
  if (outcome.error) skip(`一覧から親を引けない（${outcome.error}）。依頼文に書かれた宛名に返すか、無ければ要約の 残り: に「返信は未達」と書く`);
  // 自分の行が無い、または launch.mjs で起動した（task のラベルがある）のに題が無い: 起動の記録がまだ届いておらず（溜めたまま）、
  // 突き合わせが親をユーザーとして足しただけかもしれない。親がユーザーとは限らない。
  const self = outcome.result?.self;
  if (!self || (self.parent == null && !self.title && me.info.labels?.task)) {
    process.stdout.write('{"kind":"unknown"}\n');
    process.exit(0);
  }
  const parent = outcome.result.parent;
  if (!parent) {
    process.stdout.write('{"kind":"user"}\n');
    process.exit(0);
  }
  const address = addressOf(parent, map);
  const info = address ? terminalInfo(address) : null;
  const live = Boolean(info && isClaude(info)) && !parent.ended_at && !parent.vanished_at && !parent.stopped_at;
  // SendMessage の宛名は ListAgents に出る形: 同じマシンのセッションは `/<マシン>` を付けず、ほかのマシンのものは付ける（hc の title は常に付いている）。
  const title = live ? (info.title ?? '') : '';
  const name = parent.machine === me.machine ? title.replace(/\/[^/]+$/, '') : title;
  process.stdout.write(`${JSON.stringify({ kind: 'session', name, live, title: parent.title, sid: parent.sid, machine: parent.machine })}\n`);
  process.exit(0);
}
if (!op) skip("usage: sessions.mjs <操作> ['<引数の JSON>']");
let args = {};
if (json) {
  try {
    args = JSON.parse(json);
  } catch (error) {
    skip(`引数の JSON を読めない（${error.message}）`);
  }
}
const outcome = callRegistry(op, args);
for (const note of outcome.notes ?? []) log(note);
if (outcome.disabled) skip('config.local.json に registry が無いので、一覧を使わない');
if (outcome.error) skip(outcome.error);
if (outcome.queued) {
  log(`一覧のマシンに届かないので手元に溜めた（${outcome.reason}）。次にこのマシンで呼んだときに送る`);
  process.stdout.write('{"queued":true}\n');
  process.exit(0);
}
process.stdout.write(`${JSON.stringify(outcome.result)}\n`);
