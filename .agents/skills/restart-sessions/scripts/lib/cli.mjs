// スクリプトの引数と止まり方の決まり。どのスクリプトも同じ形で SKIP・FAIL を出すので、ここ1つに置く。

// 引数から flag を抜き出す。返すのは { on: 付いていたか, rest: flag を除いた残り }。
export function takeFlag(args, flag) {
  return { on: args.includes(flag), rest: args.filter((arg) => arg !== flag) };
}

// 知っているオプション（known）のほかにオプションの形の引数（`-h`・`--help` など、`-` の後に英字）があれば、その最初の1つを返す。無ければ null。
// 呼び出し元は、見つかれば使い方を添えて SKIP する。知らないオプションを要約やパスとして読むと、`--help` で使い方を見ようとしただけの
// セッションが閉じる（2026-12-13・14 に exit-self.mjs で2件起きた）。`-1` や `-` だけの語はオプションと見なさない。
export function unknownFlag(args, known = []) {
  return args.find((arg) => /^--?[A-Za-z]/.test(arg) && !known.includes(arg)) ?? null;
}

// 印を1つだけ取るスクリプトの引数を読む。takeFlag の結果に、知らないオプション（unknownFlag。無ければ null）を unknown として足す。
export function takeOnlyFlag(args, flag) {
  return { ...takeFlag(args, flag), unknown: unknownFlag(args, [flag]) };
}

// `[<prefix>] …` の形で stderr に書く log と、止まる skip・fail を作る。どちらも終了コードは 1 で、接頭辞（SKIP・FAIL）で見分ける。
// before は止まる前に流す片付け（無ければ何もしない）。
export function reporter(prefix, before = () => {}) {
  const write = (message) => process.stderr.write(`[${prefix}] ${message}\n`);
  const stop = (kind) => (message) => {
    before();
    write(`${kind}: ${message}`);
    process.exit(1);
  };
  return { log: write, skip: stop('SKIP'), fail: stop('FAIL') };
}
