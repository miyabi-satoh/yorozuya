// 再起動と自己再起動のスクリプトの引数と、引き継ぎ資料のパスの検証。hc 版と Herdr 版が同じ形なので、ここ1つに置く。

import { statSync } from 'node:fs';
import { isAbsolute } from 'node:path';

import { reporter, takeOnlyFlag } from './cli.mjs';

// restart.mjs の引数。形が違えば SKIP する。targetUsage・nameUsage は使い方に出す、対象と名前の書き方。
export function restartArgs(argv, { targetUsage, nameUsage }) {
  const { skip } = reporter('restart');
  const usage = `usage: restart.mjs [--allow-background] ${targetUsage} ${nameUsage} <資料の絶対パス>`;
  const { on: allowBackground, rest, unknown } = takeOnlyFlag(argv, '--allow-background');
  if (unknown) skip(`知らない引数 ${unknown}。${usage}`);
  const [target, name, handoff] = rest;
  if (!target || !name || !handoff) skip(usage);
  return { allowBackground, target, name, handoff };
}

// restart-self.mjs の引数。形が違えば skip で止まる。
export function selfRestartArgs(argv, skip) {
  const usage = 'usage: restart-self.mjs [--allow-background] <資料の絶対パス> [name]';
  const { on: allowBackground, rest, unknown } = takeOnlyFlag(argv, '--allow-background');
  if (unknown) skip(`知らない引数 ${unknown}。${usage}`);
  const [handoff, nameArg] = rest;
  if (!handoff) skip(usage);
  return { allowBackground, handoff, nameArg };
}

// 問題があればその文を返す。無ければ空文字列。
// whose は「対象のペイン」「新セッション」など、そのパスを解決する側の呼び名。
export function handoffProblem(handoff, whose) {
  // startsWith('/') では Windows の絶対パス（C:\...）を絶対と見なせない。
  // ペインの cwd 側は isAbsolute で見ているので、判定をそちらに揃える。
  if (!isAbsolute(handoff)) {
    return `資料は絶対パスで渡すこと。${whose}の cwd で解決されるため: ${handoff}`;
  }
  // 存在の確認と種類の確認を stat 1回で済ませる。existsSync の後に statSync を呼ぶと、その間に
  // 消されたとき例外で案内なしに落ちる。stat の失敗は「無い」として扱う。
  // ディレクトリや FIFO も存在はするが、@ 参照で読めないまま再起動が進むので、通常のファイルに限る。
  let stat;
  try {
    stat = statSync(handoff);
  } catch {
    return `資料が無い: ${handoff}`;
  }
  if (!stat.isFile()) return `資料が通常のファイルではない: ${handoff}`;
  // @ 参照は空白で切れる。渡す前に分かるので、ここで止める。
  if (handoff.includes(' ')) return `資料のパスに空白が入っている。@ 参照が途中で切れる: ${handoff}`;
  return '';
}
