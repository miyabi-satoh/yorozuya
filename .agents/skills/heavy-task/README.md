# heavy-task

重い処理（ビルド・テスト・依存の一括インストール・VM の確認・重いフック付きの push など）が、同じマシンで重なってマシン全体が詰まるのを避ける。マシンで実行中の重い処理を一覧に、処理の終わるまで載せる。重い処理を始める前に、一覧・同じマシンのセッションの状態・CPU とメモリの空きを材料としてセッションに見せ、始める・軽い形にする・先に軽い作業を進める・待つをセッションが判断する。機械が止めるのは、メモリが尽きかけているときだけ。

## 読む前に

- **一覧には、[machine-locks](../machine-locks/README.md) が隣のフォルダーに必要。** なければ、一覧を使わずに CPU とメモリの空きだけを見る
- **何が重いかは、使う側のリポジトリの `.claude/heavy-commands.json` に書く。** hook は、コマンドが流れるリポジトリ（`cd` や `git -C` の先を含む）のファイルを読む。このファイルがないリポジトリでは、既定のコマンドだけを見る（既定と書き方は下の「使い方」4）
- **hook と mod は Claude Code 用。** `SKILL.md` の判断の仕方と手順（`--admit`・`--status`・`--done`）は、ほかのエージェントでも使える
- **一覧に処理の終わるまで載るのは、`run-in-tab.mjs`（hc の端末と Herdr のタブ）で実行したものだけ。** ほかの実行の仕方では、終わりが分からないので、決まった時間だけ載せる（`SKILL.md`「Claude Code では」）。hc の端末と Herdr の外の前景の処理は、終わった後も Bash の `timeout` まで一覧に残り、その間はほかのセッションに判断を求める（hook は始める前にしか呼ばれない）。同じセッションが並べて出した前景の処理は、後の処理を出した時点で前の処理を外すので、一覧に1つしか載らない
- **同じマシンのセッションの状態は、hc の端末でだけ出る。** `hc ls` を読む。Herdr のペインの一覧は読まない
- **mod は Claude Code の function hooks（早期アクセスの API）に頼っている。** 版ごとに変わりうる。Claude Code 2.1.289 で確認した
- **一覧と判断の仕組みを実物で通したのは Windows 11 の hc の端末。** hook の判断・`--admit` の予約を `run-in-tab.mjs` のタブの側が引き取って終わりに外すところまで、Windows 11（hc 0.1.21・Node.js 26.15.1）で確認した。mod はテスト（`claude plugin test mod`）で確認した。macOS と Linux は、メモリの測り方（macOS の `memory_pressure`・`kern.memorystatus_vm_pressure_level`、Linux の `/proc/meminfo`）がコードにあるが、実物では試していない
- **`run-in-tab.mjs` を実物で通したのは、macOS（Herdr 0.9.3・hc 0.1.21）と Windows 11 の hc の端末。** Windows は Git Bash を優先し、なければ `pwsh` で実行する。Windows で Git Bash が選ばれ、終了コードが残ることを hc の端末で確認した。Windows の Herdr のペインでは試していない
- **`run-in-tab.mjs` のタブ名の頭には、タブを作成したセッションの名前を付ける。** hc では、呼び出し元の端末の title（`<名前>/<マシン>`）から読む。title を読めなければ、Claude Code の内部のファイル（`~/.claude/sessions/<pid>.json`）の名前が `<リポジトリ>-XX` の形のときだけそれを使い、ほかはリポジトリの名前を付ける。内部のファイルは公開された API ではないので、バージョンによって読めなくなりうる
- **測れないとき・入力が読めないとき・一覧を扱えないときは、止めずに通す**

## できること

- `SKILL.md`: 材料を読んで重ねるかを決める判断の仕方と、hook が検出しない重い処理を `--admit` で一覧に載せる手順。打ち切られたときにマシンの状態を採取する手順もある
- `scripts/heavy-jobs.cjs`: 一覧（`~/.claude/locks/heavy-jobs.json`）と材料。一覧の1件は、持ち主のセッション・作業フォルダ・何をするか・始めた時刻・見込みの終わり。始めると決めた時点で載せた予約は、持ち主の Claude Code が落ちるか、決まった時間を過ぎると外れる。タブの側が引き取った処理は、そのプロセスがなくなると外れる
- `scripts/guard-heavy-commands.cjs`: Claude Code の PreToolUse の hook。重いコマンドを、ほかに実行中の重い処理がなく資源も空いていれば一覧に載せて通し、そうでなければ材料を添えて止める。セッションが見た一覧のマークを付けて実行し直すと、見た後に増えた処理がなければ通す。メモリが尽きかけていれば、マークがあっても止める
- `scripts/run-in-tab.mjs`: コマンドを Herdr の別のタブか hc の別の端末で実行し、出力・終了コード・シグナルをファイルに残す。hook が載せた予約をタブの側が引き取り、処理の終わるまで一覧に載せる。待つ側が打ち切られても、タブの処理は続き、`--attach` で待ち直せる。`--expect <分>` を過ぎても終わらなければ、タブは止めずに待つ側だけが 124 で返る（バックグラウンドで待つエージェントの目覚まし）
- `mod/`（heavy-wait）: hook が止めたのを見て、1分ごとに材料を取り直し、止められたときに実行中だった処理が終わったとき・空いたとき・メモリが戻ったとき（30分たっても変わらないときも）に、材料を添えてセッションに通知する。セッションは自分で測り直して待たずに、通知を待つ間に軽い作業を進められる

## 使い方

1. `.agents/skills/heavy-task/` を、使う側の skill のディレクトリ（Claude Code なら `~/.claude/skills/` か、プロジェクトの `.claude/skills/`）に symlink で置く
2. hook を `~/.claude/settings.json` の `hooks` に追加する（パスは置いた場所に合わせる）

   ```json
   "PreToolUse": [
     {
       "matcher": "Bash|PowerShell|Workflow",
       "hooks": [{ "type": "command", "command": "node \"<このディレクトリ>/scripts/guard-heavy-commands.cjs\"", "timeout": 30 }]
     }
   ]
   ```

   - hook は CPU の空きを1秒測り、`hc ls` を読む（5秒で打ち切る）。`timeout` はそれより長くする。短いと、Claude Code が hook を打ち切り、判断も一覧への載せもせずにコマンドを実行する
3. mod を使うなら、`mod/` をプラグインのフォルダーとして読み込ませる（`claude --plugin-dir <このディレクトリ>/mod`、または `~/.claude/settings.json` の `env` の `CLAUDE_CODE_PLUGIN_DIRS`）
   - 新しく追加した mod は、そのとき実行中のセッションには、起動し直すまで読み込まれない（読み込み済みの mod のファイルは、保存すれば読み直される）。実行中のセッションは再起動する。再起動しないと、hook は重い処理を止めるのに、判断し直す材料の通知は届かない
4. 重いコマンドを、リポジトリの `.claude/heavy-commands.json` に書く

   ```json
   {
     "defaults": true,
     "heavy": ["just ci", { "regex": "^node( -\\S+)* scripts/run-e2e\\.ts\\b" }],
     "light": ["cargo check"]
   }
   ```

   - `defaults`: `true` なら、次の既定も重いとみなす。書かなければ `true`。既定を外すなら `false` と書く
     - cargo・go・docker のビルド・テストなど、pnpm・npm・yarn のインストール・依存の追加
     - pnpm・npm・yarn・bun で実行する、名前が `build`・`test`（`t`）・`e2e`・`verify`・`check`・`lint`・`dev` のスクリプトと、それに `:`・`-` などで続く名前（`test:e2e`・`verify:merge`・`build:web` など。`run`・オプション・`yarn workspace <名前>`・`yarn workspaces foreach` を挟んでもよい。引用符で囲んだ名前は検出しない）
     - npx・pnpx・bunx・`pnpm exec`・`pnpm dlx` などで呼ぶか、`pnpm vitest` のように直に呼ぶ playwright・vitest・jest・svelte-check・vite
     - Workflow と、pre-push のフックがある `git push`
   - ファイルを置かなければ、`{ "defaults": true }` と同じ
   - `heavy`: コマンドの頭の語の並び。語の並びで書けないものは `{ "regex": "..." }`
   - `light`: `heavy` や既定から外すもの

## hook の見方

- 引用符の内容と heredoc の本文は見ず、コマンドの位置（行頭、`;` `&` `|` `(` の後）に来たものだけを見る
- ほかのコマンドの引数として渡したコマンドは検出しない（`ssh <ホスト> "pnpm build"` など）。例外は `herdr pane run <ペイン> <コマンド>`・`hc run [オプション] <コマンド>`（オプションの後の残りすべて）・`hc send <端末> <文>`（次の1語）・`node run-in-tab.mjs ... -- <コマンド>` で、ペインへ送るコマンドも同じように見る（ペインの ID を `$(...)` でその場に書いた形と、`run-in-tab.mjs` のパスを引用で書いた形は検出しない）
- どのリポジトリで流れるかは、hook の入力の `cwd` から、`cd`・`pushd`・`git -C` の先（引用・変数・`-` のない1語のとき。サブシェルの括弧があるコマンドと `popd` ではたどらない）をたどって決め、そのリポジトリの `heavy-commands.json` と pre-push のフックを見る。先がまだないフォルダー（同じコマンドで作成する worktree など）なら、あるところまでさかのぼる。たどれなければ、セッションのリポジトリのファイルを使い、`git push` は重いとみなす。`git -C <先> push` も、設定の `git push` に当たる
- hc の端末（`HC_TERMINAL_ID` がある）・Herdr の中（`HERDR_ENV=1`）では、重いコマンドをペインへ送らずに実行すると、CPU の空きにかかわらず止めて `run-in-tab.mjs` を案内する（Workflow は対象外）
- 判断を求めずに通すのは、ほかに実行中の重い処理がなく、CPU の空き（1秒の間）が 10% 以上で、メモリの空きが 2 GiB 以上（macOS は OS の判定も正常）のとき。通す前に一覧に載せる
- メモリが尽きかけている（macOS は OS の判定が危険、ほかは空きが 10% 未満かつ 4 GiB 未満。Claude Code がバックグラウンドの処理を打ち切り始める線）ときは、見た一覧のマークがあっても止める
- 止めた理由の文は、`重い処理を始める前に判断が要るので、止めました` か、`メモリが尽きかけているため、重い処理を止めました` で始まる。Claude Code はツールの結果の頭に `PreToolUse:<ツール> hook error: ` を付けて返す（2.1.289 で実測）。mod はこの形で見分ける
- 判断を求める文には、見た一覧のマーク（`CLAUDE_HEAVY_SEEN=<id,…>`。一覧が空なら `none`）が入る。コマンドの頭に付けて実行し直すと（PowerShell は `$env:CLAUDE_HEAVY_SEEN='<id>';`、Workflow は script に `// CLAUDE_HEAVY_SEEN=<id>` の注釈）、見た後に増えた処理がなければ通す。終わって減ったものは問わない
- ユーザーが強行を認めたときは、コマンドの頭に `CLAUDE_FORCE_HEAVY=1` を付けると、判断もメモリの歯止めも飛ばして通る（PowerShell は `$env:CLAUDE_FORCE_HEAVY=1;`、Workflow は script に `// CLAUDE_FORCE_HEAVY=1` の注釈）。一覧には載せる。hc の端末と Herdr の中でタブの外で実行するときも、このマークで通る
- 一覧の持ち主は、hook の入力の `session_id`（サブエージェントの呼び出しなら `agent_id` も追加したもの）で見分ける。サブエージェントは呼び出し元と別の持ち主として扱う。同じ持ち主の実行中の処理も、ほかの処理と同じく判断の材料に数える（並べて出した重い処理も重なるため）。前景で実行した処理は、同じ持ち主が次の重い処理を出した時点で終わったものとして外す
- `run-in-tab.mjs` に `--heavy <id>` を付けたコマンドは、`--admit` で判断して載せてあるので、hook は判断も載せもしない
- `node scripts/guard-heavy-commands.cjs --admit --what <何をするか> [--minutes <見込みの分>] [--seen <id,…>]` で、hook と同じ判断をして、始めてよければ一覧に載せて id を出し 0、判断が必要か、メモリで止めたなら材料を出して 1 で返る（`SKILL.md` の手順）。`--done <id>` で一覧から外す
- `node scripts/guard-heavy-commands.cjs --status` で、材料を出す。`--ready <セッション>` で、材料と実行中の処理の id・資源が空いているか・メモリが尽きかけているかを JSON で1行出す（mod が使う）

## 内容

| | |
| --- | --- |
| `SKILL.md` | 判断の仕方と手順 |
| `scripts/heavy-jobs.cjs` | 実行中の重い処理の一覧と、判断の材料（資源の測り方・材料の文） |
| `scripts/heavy-jobs.test.cjs` | そのテスト（`node --test scripts/heavy-jobs.test.cjs`） |
| `scripts/guard-heavy-commands.cjs` | PreToolUse の hook と、`--admit`・`--done`・`--status`・`--ready` |
| `scripts/guard-heavy-commands.test.cjs` | hook のテスト（`node --test scripts/guard-heavy-commands.test.cjs`） |
| `scripts/run-in-tab.mjs` | 別のタブで実行するスクリプト |
| `scripts/run-in-tab.test.mjs` | そのテスト（`node --test scripts/run-in-tab.test.mjs`。macOS・Linux 用。hc・herdr は偽物に置き換える） |
| `scripts/run-in-tab.fake-tools.cjs` | そのテストが使う hc・herdr の偽物 |
| `scripts/shell-choice.mjs` | 別のタブでコマンドを実行するシェルの選び方（Windows では Git for Windows の bash） |
| `scripts/shell-choice.test.mjs` | そのテスト（`node --test scripts/shell-choice.test.mjs`） |
| `mod/` | heavy-wait の mod（テストは `claude plugin test mod`） |
