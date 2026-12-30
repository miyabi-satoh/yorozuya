#!/usr/bin/env node
// セッションの一覧（lib/registry.mjs）を読み書きする唯一の入口。
// usage: sessions.mjs <操作> ['<引数の JSON>']
//        sessions.mjs --rpc <base64 の {op, args}>   （ほかのマシンの lib/registry-client.mjs が hc exec で呼ぶ形）
// 操作は lib/registry.mjs の OPS と parent・hub。引数を間違えると、名前を並べて止まる。
// 人が見るのは `list`（全部の行）と `list '{"open":true}'`（終わっていない行）くらいで、ほかはスクリプトが呼ぶ。
// `parent` だけはこのマシンで組み立てる: 呼び出し元の端末の行から親を引き、親の今の端末の名前（ListAgents に出る形）と生死を返す。
// 仕事を終えた子が、最終報告を返す宛名を引くのに使う（exit-self.md「親へ結果を返す」）。
//   {"kind":"user"}（親はユーザー。SendMessage は送らない）
//   {"kind":"unknown"}（自分が一覧に無い。依頼文に宛名があればそこへ返す）
//   {"kind":"session","name":"my-mac-local-quiet-comet","live":true,"title":…,"sid":…}（name は SendMessage の宛名。live が false で unreachable が無ければ、親は終わっている）
//   {"kind":"session","name":"","live":false,"unreachable":true,…}（親の行は開いているが、親のマシンがつながっていないか、端末を読めない。生死は分からない）
// `hub` も同じ形で、親をたどった先頭が相談役（hub）のとき、その宛名を返す。ページを見て答えてもらう問いを送る先を引くのに使う（sessions.md「ページを見て答える問いを hub に送る」）。
//   {"kind":"none"}（たどった先が hub でない。自分が hub のときも）。ほかは parent と同じ。
// `claim <12桁>`・`release <12桁>`・`claims` は、着手の印を付ける・外す・並べる（sessions.md「着手のマーク」）。呼び出し元の端末から自分の行を引いて渡す。
// 結果は JSON を標準出力に1行で出す。失敗は SKIP で終了コード 1。届かずに溜めた書き込みは {"queued":true} で終了コード 0。
//
// --rpc は一覧のマシンでだけ受ける（ほかのマシンで受けると、溜める・送るがその先でまた起きて輪になる）。

import { reporter, unknownFlag } from './lib/cli.mjs';
import { loadHubCwd } from './lib/config.mjs';
import { isHubRow } from './lib/exit.mjs';
import { addressOf, claudeVerdict, machineMap, peerName, refOf, selfWho } from './lib/fleet.mjs';
import { hcErrorKind, noMachinesMessage, selfId, terminalInfo } from './lib/hc.mjs';
import { callRegistryLogged, localHost, REFUSED, registryConfig, stopUnlessUsable } from './lib/registry-client.mjs';
import { applyOp, canonicalHost, isOpenRow, OP_NAMES, openRegistry, RefusedError } from './lib/registry.mjs';

const { log, skip } = reporter('sessions');

// 標準出力に書き終えてから終わる。書いた直後に process.exit を呼ぶと、標準出力がパイプのとき（hc exec の下など）、
// macOS の Node は書き込みを非同期で行うので、パイプが一度に受ける 64 KiB を超えた分を捨てて終わる（2026-12-21 に list で起きた）。
// 書き終わりのコールバックで終わり、それまでは先へ進ませない（top-level await で止める）。
const finish = async (text, code = 0) => {
  // 終わり方は書き込みのコールバックで決める（失敗もここに来る）。'error' の聞き手は、捕まえない例外にしないためだけに置く。
  // 読む側が先に閉じた（EPIPE）ときは終了コードを変えない。ほかの失敗は理由を書き終えてから 1 で終わる。
  process.stdout.on('error', () => {});
  process.stdout.write(text, (error) => {
    if (!error || error.code === 'EPIPE') process.exit(code);
    process.stderr.write(`[sessions] 標準出力に書けない: ${error.message}\n`, () => process.exit(1));
  });
  await new Promise(() => {});
};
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
  let out;
  try {
    out = `${JSON.stringify(applyOp(db, request?.op, request?.args ?? {}))}\n`;
  } catch (error) {
    if (error instanceof RefusedError) refuse(`${request?.op}: ${error.message}`);
    tempfail(`${request?.op} が失敗した: ${error.message}`);
  } finally {
    db.close();
  }
  await finish(out);
}

// 行の今の端末の claude の生死（claudeVerdict）と、動いていれば SendMessage の宛名（ListAgents に出る形）を返す。
function agentName(row, map) {
  const address = addressOf(row, map);
  const info = address ? terminalInfo(address) : null;
  const verdict = address ? claudeVerdict(info, hcErrorKind()) : 'unsure';
  return { verdict, name: verdict === 'live' ? peerName(info, { local: row.machine === map.local }) : '' };
}

// 引数の JSON を読む。読めなければ SKIP する（after は、そのとき変わっていないことを伝える後ろの文）。
function readArgs(text, after = '') {
  try {
    return JSON.parse(text);
  } catch (error) {
    return skip(`引数の JSON を読めない（${error.message}）${after}`);
  }
}

const [op, json] = argv;
const USAGE = `usage: sessions.mjs <操作> ['<引数の JSON>']。操作は ${['parent', 'hub', ...OP_NAMES].join('・')}（使い方は sessions.md）`;
if (!op) skip(USAGE);
if (unknownFlag([op])) skip(`知らない引数 ${op}。${USAGE}`);
if (!['parent', 'hub', ...OP_NAMES].includes(op)) skip(`知らない操作 ${op}。${USAGE}`);
if (op === 'claim' || op === 'release') {
  // 着手の印。終了コードは 0（付けた・外した・外す印が無い）、2（ほかの行が持っている）、1（SKIP: 印は変わっていない）。
  const unchanged = op === 'claim' ? '着手の印は付けていない' : '着手の印は外していない';
  const map = machineMap();
  let args;
  if (json === undefined || !json.startsWith('{')) {
    if (!/^\d{12}$/.test(json ?? '')) skip(`usage: sessions.mjs ${op} <todo の12桁の番号> | '<引数の JSON>'。${unchanged}`);
    if (!map) skip(`${noMachinesMessage()}。${unchanged}`);
    const me = selfWho(map);
    if (!me) skip(`呼び出し元が hc の claude の端末でない（HC_TERMINAL_ID の端末を引けない）。${unchanged}`);
    args = { todo: json, ...refOf(me), name: me.name, cwd: me.cwd };
  } else {
    args = readArgs(json, `。${unchanged}`);
    // machine は、ほかのマシンなら hc の名前（`linux`）でも受け、一覧の形（canonicalHost）に直す。知らないマシンは断る。
    // 一覧に無いマシンで呼ぶと、どの端末にも当たらない行を足し、その行が印を持ち続けるため。
    // hc machine ls にこのマシンは載らないので、このマシンは一覧の形でだけ受ける。
    if (args && Object.hasOwn(args, 'machine') && args.machine !== '') {
      if (typeof args.machine !== 'string') skip(`machine はマシンの名前の文字列にすること（${JSON.stringify(args.machine)}）。${unchanged}`);
      const machine = map?.byName.get(args.machine) ?? canonicalHost(args.machine);
      const local = map?.local ?? localHost();
      if (machine !== local && !map) skip(`${noMachinesMessage()}ので、ほかのマシン（${args.machine}）を確かめられない。${unchanged}`);
      if (machine !== local && !map.byHost.has(machine)) skip(`知らないマシン（${args.machine}）。machine はこのマシンなら ${local}、ほかのマシンなら hc machine ls の name か host。${unchanged}`);
      args.machine = machine;
    }
  }
  const outcome = callRegistryLogged(log, op, args);
  stopUnlessUsable(skip, outcome, { disabled: unchanged, failed: (reason) => `${reason}。${unchanged}` });
  if (outcome.queued) skip(`一覧のマシンに届かない。${unchanged}`);
  const result = outcome.result;
  if (result.holder && map) {
    const { name } = agentName(result.holder, map);
    if (name) result.holder.address = name;
  }
  await finish(`${JSON.stringify(result)}\n`, result.holder ? 2 : 0);
}
if (op === 'claims') {
  // 効いている着手の印。呼び出し元を引ければ、各項目に mine が付く。一覧のマシンに届かなければ、待たずに SKIP。
  // 呼び出し元は hc を叩かず、HC_TERMINAL_ID の端末で引く（一覧は終わっていない行の端末から先に引くので、セッションIDは要らない）。
  // hc で端末とセッションIDを調べると、その分だけ呼ぶ側の待ち時間（lib/registry-client.mjs の QUICK）を超えうるため。
  const terminal = selfId();
  const outcome = callRegistryLogged(log, 'claims', terminal ? { machine: localHost(), terminal } : {});
  stopUnlessUsable(skip, outcome, { disabled: '着手の印を読めない' });
  await finish(`${JSON.stringify(outcome.result)}\n`);
}
// 行のセッションの宛名と生死を、parent・hub の結果の形で返す。
function sessionResult(row, map) {
  const base = { title: row.title, sid: row.sid, machine: row.machine };
  // 行が開いていて、そのマシンがつながっていない（眠っているなど）: 端末を読めないので生死は分からない。
  // 終わったと答えると子は送らずに終わり、起きた親は届かない結果を待ち続ける。SendMessage はつながったときに届くので、送らせる。
  // 端末を一時読めない（マシンの応答が遅いなど）ときも同じ。
  if (!isOpenRow(row)) return { kind: 'session', name: '', live: false, ...base };
  const away = row.machine !== map.local && !map.connected.has(row.machine);
  const { verdict, name } = away ? { verdict: 'unsure', name: '' } : agentName(row, map);
  if (verdict === 'unsure') return { kind: 'session', name: '', live: false, unreachable: true, ...base };
  return { kind: 'session', name, live: verdict === 'live', ...base };
}

if (op === 'parent' || op === 'hub') {
  const map = machineMap();
  if (!map) skip(noMachinesMessage());
  const me = selfWho(map);
  if (!me) skip('自分の端末で claude が動いていない（HC_TERMINAL_ID の端末を引けない）');
  const outcome = callRegistryLogged(log, 'whoami', refOf(me));
  stopUnlessUsable(skip, outcome, {
    disabled: op === 'hub' ? '一覧から相談役（hub）を引けない。問いはこのペインで聞く' : '一覧から親を引けない。依頼文に書かれた宛名に返す',
    failed: (reason) =>
      op === 'hub'
        ? `一覧から相談役（hub）を引けない（${reason}）。問いはこのペインで聞く`
        : `一覧から親を引けない（${reason}）。依頼文に書かれた宛名に返すか、無ければ要約の 残り: に「返信は未達」と書く`,
  });
  // 自分の行が無い、または launch.mjs で起動した（task のラベルがある）のに題が無い: 起動の記録がまだ届いておらず（溜めたまま）、
  // 突き合わせが親をユーザーとして足しただけかもしれない。親がユーザーとは限らない。
  const self = outcome.result?.self;
  if (!self || (self.parent == null && !self.title && me.info.labels?.task)) {
    await finish('{"kind":"unknown"}\n');
  }
  if (op === 'hub') {
    const { root } = outcome.result;
    const { hubCwd, error } = loadHubCwd();
    if (error) skip(`相談役（hub）の場所が分からない（${error}）。問いはこのペインで聞く`);
    // root が無いのは、一覧のマシンの sessions.mjs が古いとき。
    const underHub = root && root.id !== self.id && isHubRow(root, { local: map.local, hubCwd });
    await finish(`${JSON.stringify(underHub ? sessionResult(root, map) : { kind: 'none' })}\n`);
  }
  const parent = outcome.result.parent;
  await finish(`${JSON.stringify(parent ? sessionResult(parent, map) : { kind: 'user' })}\n`);
}
const outcome = callRegistryLogged(log, op, json ? readArgs(json) : {});
stopUnlessUsable(skip, outcome);
if (outcome.queued) {
  log(`一覧のマシンに届かないので手元に溜めた（${outcome.reason}）。次にこのマシンで呼んだときに送る`);
  await finish('{"queued":true}\n');
}
process.stdout.write(`${JSON.stringify(outcome.result)}\n`);
