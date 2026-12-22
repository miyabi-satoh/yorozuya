# machine-locks

同じマシンで動く複数のエージェントのセッションが、キーボードとマウスや VM を取り合って互いの作業を壊さないよう、資源ごとに1つの鍵をマシンに置く土台。[input-takeover](../input-takeover/README.md)（キーボード・マウス・フォーカス）と [vm-checks](../vm-checks/README.md)（同時に動かす VM。枠ごとに `vm-1`… の鍵）が使う。[heavy-task](../heavy-task/README.md) は、重い処理の列（`heavy-queue.json`）を同じフォルダーに置き、読み書きの順番と、プロセスが生きているかの見方をここから借りる。

## 読む前に

- **この skill だけでは、何も止まらない。** 鍵を見て操作を止めるのは、資源ごとの方針を持つ skill の mod と hook。鍵を置くかどうか・承認を取るか・何を止めるかも、そちらで決める
- **input-takeover と heavy-task は、この skill を隣のフォルダーから読む。** 3つとも同じ clone への symlink で置く。コピーするなら、3つを同じ親のフォルダーに並べる
- **持ち主が落ちたかを見るのは、Claude Code のセッションと、`--pid` で持ち主にしたプロセスだけ。** Claude Code の内部のファイル（`~/.claude/sessions/<pid>.json`）からセッションのプロセスを引く。公開された API ではないので、バージョンによって読めなくなりうる。読めなければ、見込みの時刻だけで外れる
- **実物で通したのは macOS（Claude Code 2.1.332・Node.js）だけ。** 取り合いはファイルを排他で作成できるか（`O_EXCL`）で決めるので、Windows・Linux でも同じに動くはずだが、試していない

## できること

- 資源ごとに鍵を1つ置く（`~/.claude/locks/<資源>.json`）。持ち主・作業フォルダ・何をするか・始めた時刻・見込みの時刻を持つ
- 同時に置きに来ても、置けるのは1つだけ（ファイルを扱う間は、排他で作成する取り合いのファイルで順番を決める）
- 見込みの時刻を過ぎた鍵と、持ち主の Claude Code（`--pid` の鍵ではそのプロセス）が落ちた鍵は、外れたものとみなす
- 鍵に、資源ごとの方針が使う値（`--meta`）を持たせる
- 同じ作業フォルダのセッションの鍵を、立ち上がり直す前の自分の鍵として引き継ぐ（資源ごとに選ぶ）

## 使い方

`.agents/skills/machine-locks/` を、input-takeover・heavy-task と同じように symlink で置く。Claude Code では、mod と hook が呼ぶので、自分で呼ぶことはない。ほかのエージェントは、方針の skill の手順のとおりに `node scripts/locks.cjs` を呼ぶ（`SKILL.md`）。

## 内容

| | |
| --- | --- |
| `SKILL.md` | 鍵の扱い方 |
| `scripts/locks.cjs` | 鍵を置く・延ばす・外す・見る（ライブラリとコマンド） |
| `scripts/locks.test.cjs` | そのテスト（`node --test scripts/locks.test.cjs`） |
