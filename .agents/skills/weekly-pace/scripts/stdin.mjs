// pace.mjs・codex-pace.mjs が共有する、stdin の読み方。
//
// stdin は --stdin を付けたときだけ読む。TTY でないことを読む合図にすると、閉じない stdin を渡されたときに止まる
// （Claude Code の Bash ツールは、ヒアドキュメントを含むコマンドに、閉じないソケットを stdin として渡す）。

import { text } from 'node:stream/consumers';

export async function readStdinIfAsked(args, stdin = process.stdin) {
  if (!args.includes('--stdin')) return null;
  // readFileSync(0) は上流がまだ書いていないパイプで EAGAIN になるので、ストリームで読み切る。
  return text(stdin);
}
