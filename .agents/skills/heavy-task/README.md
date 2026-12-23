# heavy-task

重い処理（ビルド・テスト・依存の一括インストール・VM の確認・重いフック付きの push など）が、同じマシンで重なってマシン全体が詰まるのを防ぐ。重い処理を、マシンに1つの列に並ばせ、並んだ順に、大きい処理は同時に1つだけ動かす。始めるかを決めるのは列のプログラムで、セッションは並べて結果を待つ。

## 読む前に

- **[machine-locks](../machine-locks/README.md) が隣のフォルダーに必要。** 列のファイルの読み書きの順番に使う。なければ、並ばずに始める
- **何が重いかは、使う側のリポジトリの `.claude/heavy-commands.json` に書く。** このファイルがないリポジトリでは、既定のコマンドだけを見る（「使い方」3）
- **hook は Claude Code 用。** 列と `run-in-tab.mjs` は、ほかのエージェントやスクリプトからも使える
- **見分けられないコマンドは、列を通らずに始まることがある。** そのときも、列は始める前に実際のメモリと CPU を見るので、その上に列の処理が重なることは減る
- **常駐のプロセスはない。** 並んだ処理を受け持つプロセスが、2秒ごとに自分の番を見に来る
- **実物で通したのは、macOS・Linux・Windows 11 の hc の端末（hc 0.1.21）。** 大きい処理が枠の数を超えて重ならない・先頭へ動かした処理が先に始まる・短いと覚えた処理が並んで進む・優先度が下がる・端末を閉じた処理が列から外れることを、3つの OS で確認した。VM は、macOS（Tart）・Linux（QEMU）・Windows（Hyper-V）の実際の VM で、列に並んで起動することを確認した。Herdr は、列を入れる前の `run-in-tab.mjs` を macOS（Herdr 0.9.3）で確認した
- **`run-in-tab.mjs` のタブ名の頭には、タブを作成したセッションの名前を付ける。** hc では、呼び出し元の端末の title（`<名前>/<マシン>`）から読む。title を読めなければ、Claude Code の内部のファイル（`~/.claude/sessions/<pid>.json`）の名前が `<リポジトリ>-XX` の形のときだけそれを使い、ほかはリポジトリの名前を付ける。内部のファイルは公開された API ではないので、バージョンによって読めなくなりうる
- **測れないとき・入力が読めないとき・列を扱えないときは、止めずに通す**

## できること

- `scripts/heavy-queue.cjs`: 列。実行中の処理と順番待ちの処理を見る（`status`）、列に並んでその場で実行する（`run`）、待っている処理を先頭へ動かす（`top`）
- `scripts/guard-heavy-commands.cjs`: Claude Code の PreToolUse の hook。列に並ばない形で実行しようとした重い処理を止め、並ぶ形を案内する
- `scripts/run-in-tab.mjs`: コマンドを hc の別の端末か Herdr の別のタブで、列に並ばせて実行し、出力・終了コード・シグナルをファイルに残す。待つ側が打ち切られても、タブの処理は続き、`--attach` で待ち直せる。`--expect <分>` を過ぎても終わらなければ、タブは止めずに待つ側だけが 124 で返る（バックグラウンドで待つエージェントの目覚まし）
- `SKILL.md`: 並ばせ方と待ち方、メモリ不足で打ち切られたときにマシンの状態を採取する手順

## 使い方

1. `.agents/skills/heavy-task/` を、machine-locks と同じ clone から、使う側の skill のディレクトリ（Claude Code なら `~/.claude/skills/` か、プロジェクトの `.claude/skills/`）に symlink で置く
2. hook を `~/.claude/settings.json` の `hooks` に追加する（パスは置いた場所に合わせる）

   ```json
   "PreToolUse": [
     {
       "matcher": "Bash|PowerShell",
       "hooks": [{ "type": "command", "command": "node \"<このディレクトリ>/scripts/guard-heavy-commands.cjs\"", "timeout": 30 }]
     }
   ]
   ```

3. 重いコマンドを、リポジトリの `.claude/heavy-commands.json` に書く

   ```json
   {
     "defaults": true,
     "heavy": ["just ci", { "regex": "^node( -\\S+)* scripts/run-e2e\\.ts\\b" }],
     "light": ["cargo check"],
     "resident": ["just serve"]
   }
   ```

   - `defaults`: `true` なら、次の既定も重いとみなす。書かなければ `true`。既定を外すなら `false` と書く
     - cargo・go・docker のビルド・テストなど、pnpm・npm・yarn のインストール・依存の追加
     - pnpm・npm・yarn・bun で実行する、名前が `build`・`test`（`t`）・`e2e`・`verify`・`check`・`lint`・`dev` のスクリプトと、それに `:`・`-` などで続く名前（`test:e2e`・`verify:merge`・`build:web` など。`run`・オプション・`yarn workspace <名前>`・`yarn workspaces foreach` を挟んでもよい。引用符で囲んだ名前は検出しない）
     - npx・pnpx・bunx・`pnpm exec`・`pnpm dlx` などで呼ぶか、`pnpm vitest` のように直に呼ぶ playwright・vitest・jest・svelte-check・vite
     - vm-checks の VM を起動するスクリプト（`run`・`create`・`stage` など）
     - pre-push のフックがある `git push`
   - ファイルを置かなければ、`{ "defaults": true }` と同じ
   - `heavy`: コマンドの頭の語の並び。語の並びで書けないものは `{ "regex": "..." }`
   - `light`: `heavy` や既定から外すもの。`run-in-tab.mjs` で実行しても列に並ばない
   - `resident`: 終わらずに動き続けるもの（開発サーバーなど）。重いとみなすが、始めの3分だけ枠を使う。既定は、名前が `dev` のスクリプトと `just dev`。`dev:web`・`just dev-backend` のように続く名前は、終わるもの（`dev:build` など）と見分けられないので、動き続けるものはここに書く（書かないと、止めるまで枠を使い続ける）
   - 設定にない `just` のレシピは、`just --dry-run` で流れるコマンドを出し、その中に重いものがあれば重いとみなす

4. 枠の数などを変えるなら、マシンの `~/.claude/heavy-queue.json` に書く（なければ既定）

   | キー | 意味 | 既定 |
   | --- | --- | --- |
   | `big` | 同時に動かす大きい処理の数 | 1（理由は「列のルール」） |
   | `small` | 大きい処理とは別に、短い処理に空けておく枠の数 | 1 |
   | `memoryFloorMB` | 大きい処理を始める前に必要なメモリの空き | 総メモリの4分の1（2048 以上） |
   | `vmMemoryFloorMB` | VM を始める前に必要なメモリの空き | `memoryFloorMB` + 2500（4 GiB の macOS の VM を起動すると、空きが約 2.4 GiB 減った） |
   | `diskFloorGB` | 大きい処理を始める前に必要なディスクの空き | 5 |
   | `light` | 待つのがほとんどで、並ばなくてよいコマンド（書き方は `heavy-commands.json` と同じ） | なし |
   | `topFrom` | 確認を求めずに `top` を使えるセッションのフォルダー | なし |

   同時に動かす VM の数は、vm-checks の `~/.claude/vm-checks.json` の `max`（既定 1）を使う。VM も大きい処理の枠を使うので、`big` を超える数は効かない

## 列のルール

- 大きい処理は、メモリに余裕のあるマシンでも1つずつ動かす。大きい処理は1つで CPU をほぼ使い切ることが多く、重ねても全部が終わる時刻はほとんど早まらない。順に動かせば先の結果から早く届き（1つ5分の処理が4つなら、20分後に4つでなく、5分ごとに1つ）、CPU の取り合いで時間切れのテストが落ちることも減る
- 処理は、始めてから終わるまで枠を1つ使う。始めた直後でまだ負荷に出ていない処理も数えるので、続けて始まって重なることがない
- 短い処理は、最近うまく終わった5回がどれも3分以内のもの。初めての処理と VM は大きい処理とみなす。3分を超えて動く短い処理は、大きい処理として数え直す。長さは、場所とコマンドの全体ごとに覚えるので、絞ったテストが短くても、全体のテストは短い処理にならない。失敗が終了コードに出ないコマンド（`cargo test | tail` など）の短い回は覚えない
- 終わらずに動き続けるもの（開発サーバー）は、始めの3分だけ枠を使う
- 見込みの時刻を過ぎた VM は、待っている処理が vm-checks のスクリプトに止めさせ、枠を空ける
- 始める順番は、並んだ順。`top` で動かしたものが先。大きい処理が待っていないときは、短い処理が空いた枠も使う。VM の数で待っている処理は、後ろの処理を塞がない
- メモリ・CPU・ディスクの測った値は、枠が空いているのに始めるのを遅らせるためだけに使う。一度でも足りなければ、30秒続けて足りるまで始めない
  - メモリの空きが下限より少ない間は、30分まで待つ。列でほかに実行中の処理がなければ、待っても空く見込みが小さいので5分まで。尽きかけている（macOS は OS の判定が危険、ほかは空きが 10% 未満かつ 4 GiB 未満）間は、短い処理も含めて始めない
  - CPU の空きが 10% より少ない間は、10分まで待つ
  - ディスクの空きが下限より少ない間は、戻るまで待つ
- 列に並んで始まった処理の中から出した重い処理は、その枠で動き、もう一度並ばない（環境変数 `HEAVY_QUEUE_ID` で見分ける）
- 並んだ処理は、優先度を下げて実行する。マシンを使う人の操作を先に通すため
- 受け持つプロセスが落ちた処理は、列から外れる
- 枠が空いているのに15分始められないとき、処理が見込みを大きく過ぎたとき（普段の3倍など）は、隣に restart-sessions があれば、そのセッションの一覧にマシンの通知として残す。処理は止めない

列は `~/.claude/locks/heavy-queue.json`、長さの記録は同じフォルダーの `heavy-queue-history.json` にある。

## hook の見方

- コマンドの位置（行頭、`;` `&` `|` `(` の後）に来たものだけを見る。引用符の内容と heredoc の本文は見ない
- 例外として、コマンドだと分かるものは中も見る: `hc run`・`hc send`・`hc exec`・`herdr pane run`・`ssh` で送るコマンド、`run-in-tab.mjs`・`heavy-queue.cjs run` へ渡すコマンド、`bash -c '…'`、実行するシェルのスクリプト（256KB まで。同じコマンドの heredoc で書いたものも。引数で通らない分岐も重いとみなすので、軽い使い方が止まるなら、`light` に `bash scripts/env.sh --help` のように書く）、設定にない `just` のレシピ
  - `ssh` で手元（`127.0.0.1`・`localhost`）へ送るものは見ない。手元の VM の中の処理で、VM の起動が列に並んでいるため
  - Node や Python などのスクリプトの中で始まる処理と、`gh workflow run` のように別の仕組みが始める処理は見えない
- どのリポジトリで流れるかは、hook の入力の `cwd` から、`cd`・`pushd`・`git -C` の先（引用・変数・`-` のない1語のとき。サブシェルの括弧があるコマンドと `popd` ではたどらない）をたどって決め、そのリポジトリの `heavy-commands.json` と pre-push のフックを見る。先がまだないフォルダー（同じコマンドで作成する worktree など）なら、あるところまでさかのぼる。たどれなければ、セッションのリポジトリのファイルを使い、`git push` は重いとみなす
- 列に並ぶ形でも、前景で実行するとすぐに始まらないときは、`run_in_background` を付けるよう求めて止める
- `heavy-queue.cjs top` は、設定の `topFrom` にあるフォルダーのセッションのほかでは、ユーザーに確認を求める
- 止めた理由の文は `重い処理は、` で始まる。Claude Code はツールの結果の頭に `PreToolUse:<ツール> hook error: ` を付けて返す（2.1.289 で実測）

## 内容

| | |
| --- | --- |
| `SKILL.md` | 並ばせ方と、打ち切られたときの手順 |
| `scripts/heavy-queue.cjs` | 列（`status`・`run`・`top`） |
| `scripts/commands.cjs` | コマンドの中の重い処理の見つけ方と、`heavy-commands.json` の読み方 |
| `scripts/guard-heavy-commands.cjs` | PreToolUse の hook |
| `scripts/run-in-tab.mjs` | 別のタブで実行するスクリプト |
| `scripts/shell-choice.mjs` | コマンドを実行するシェルの選び方（Windows では Git for Windows の bash） |
| `scripts/*.test.*` | それぞれのテスト（`node --test scripts/<名前>`）。`commands.cjs` は `guard-heavy-commands.test.cjs` で見る |
| `scripts/run-in-tab.fake-tools.cjs` | `run-in-tab.test.mjs` が使う hc・herdr の偽物 |
