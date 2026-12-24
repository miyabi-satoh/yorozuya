# heavy-task

重い処理（ビルド・テスト・依存の一括インストール・VM の確認・重いフック付きの push など）が、同じマシンで重なってマシン全体が詰まるのを防ぐ。重い処理を、マシンに1つの列に並ばせ、並んだ順に、大きい処理は同時に1つだけ動かす。始めるかを決めるのは列のプログラムで、セッションは並べて結果を待つ。

## 読む前に

- **[machine-locks](../machine-locks/README.md) が隣のフォルダーに必要。** 列のファイルの読み書きの順番に使う。なければ、並ばずに始める
- **何が重いかは、使う側のリポジトリの `.claude/heavy-commands.json` に書く。** このファイルがないリポジトリでは、既定のコマンドだけを見る（「使い方」3）
- **hook は Claude Code 用。** 列と `run-in-tab.mjs` は、ほかのエージェントやスクリプトからも使える
- **見分けられないコマンドは、列を通らずに始まることがある。** 列が CPU を測るのは、列に並んで始まった処理だけなので、その処理とは重なる。見つけたら `heavy-commands.json` に追加する
- **常駐のプロセスはない。** 並んだ処理を受け持つプロセスが、2秒ごとに自分の番を見に来る
- **実物で通したのは、macOS・Linux・Windows 11 の hc の端末（hc 0.1.21）。** 大きい処理が重ならない・先頭へ動かした処理が先に始まる・短いと覚えた処理が並んで進む・優先度が下がる・端末を閉じた処理が列から外れることを、3つの OS で確認した。VM は、macOS（Tart）・Linux（QEMU）・Windows（Hyper-V）の実際の VM で、列に並んで起動することを確認した。Herdr は、列を入れる前の `run-in-tab.mjs` を macOS（Herdr 0.9.3）で確認した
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
   - `resident`: 終わらずに動き続けるもの（開発サーバーなど）。別のタブで実行し、列には並ばない（前後にビルドやテストをつないだコマンドは並ぶ）。既定は、名前が `dev` のスクリプトと `just dev`。`dev:web`・`just dev-backend` のように続く名前は、終わるもの（`dev:build` など）と見分けられないので、動き続けるものはここに書く（書かないと、始める前に順番を待つ）
   - 設定にない `just` のレシピは、`just --dry-run` で流れるコマンドを出し、その中に重いものがあれば重いとみなす

4. 既定を変えるなら、マシンの `~/.claude/heavy-queue.json` に書く（なければ既定）

   | キー | 意味 | 既定 |
   | --- | --- | --- |
   | `small` | 大きい処理とは別に、短い処理に空けておく枠の数 | 1 |
   | `diskFloorGB` | 大きい処理を始める前に必要なディスクの空き | 5 |
   | `light` | 待つのがほとんどで、並ばなくてよいコマンド（書き方は `heavy-commands.json` と同じ） | なし |
   | `topFrom` | 確認を求めずに `top` を使えるセッションのフォルダー | なし |

## 列のルール

- 大きい処理は、どのマシンでも1つずつ動かす。大きい処理は1つで CPU をほぼ使い切ることが多く、重ねても全部が終わる時刻はほとんど早まらない。順に動かせば先の結果から早く届き（1つ5分の処理が4つなら、20分後に4つでなく、5分ごとに1つ）、CPU の取り合いで時間切れのテストが落ちることも減る
- 枠を使うのは、CPU を使い続けている処理。始めるときは枠を1つ使い、CPU をほとんど使わなくなったら、終わっていなくても枠を空ける。途中で CI を待つ・間をあけて繰り返す・人が見終わるまで開いておく処理が、1つしかない枠を使い続けて列の全部を止めないように
  - 測るのは、待っている処理があるときだけ。1分ごとに、処理とその子孫の CPU がコア半分より少なく、マシン全体の CPU が3割以上空いていて、どのプロセスにも出ない CPU が全体の4分の1か2コアの少ないほう以下なら、枠を空けたとみなす（後の2つは、シミュレーターやビルドのデーモンに仕事をさせる処理と、短いプロセスを次々に起動する処理が、処理の子孫の CPU に出ないため。それでも空きが3割以上残る処理は見分けられず、動いていても枠を空けることがある）
  - また CPU を使い始めたら、枠を使うものに戻す。その間に始まった処理とは重なる
  - VM は、CPU を使っていなくても、止めるまで枠を使う。割り当てたメモリを占め続けるため。`docker` のコマンドも、仕事をデーモンがして CPU では見分けられないので、終わるまで枠を使う
  - 始めた直後でまだ負荷に出ていない処理も数えるので、続けて始まって重なることがない
- 短い処理は、最近うまく終わった5回がどれも3分以内のもの。初めての処理と VM は大きい処理とみなす。3分を超えて動く短い処理は、大きい処理として数え直す。長さは、場所とコマンドの全体ごとに覚えるので、絞ったテストが短くても、全体のテストは短い処理にならない。失敗が終了コードに出ないコマンド（`cargo test | tail` など）の短い回は覚えない
- 終わらずに動き続けるもの（開発サーバー）は並ばず、すぐに始める。人が見るために開くもので、大きい処理が終わるのを待つと、その間ずっと見られないため
- 見込みの時刻を過ぎた VM は、待っている処理が vm-checks のスクリプトに止めさせ、枠を空ける
- 始める順番は、並んだ順。`top` で動かしたものが先。大きい処理が待っていないときは、短い処理が空いた枠も使う
- ディスクの空きが下限より少ない間は、大きい処理を始めない。始める前に CPU とメモリの空きは見ない（1つずつ動かすので、待てば終わって空く処理がほかになく、始まるのが遅れるだけになるため）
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
