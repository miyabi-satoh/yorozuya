# heavy-task

重い処理（ビルド・テスト・依存の一括インストール・重いフック付きの push など）を始める前に、マシンの CPU の空きを測り、始める・待つ・ユーザーに聞くのどれかを決める。同じマシンで複数のエージェントのセッションを動かすとき、重い処理が重なってマシン全体が詰まるのを避ける。重い処理を始めたら60秒だけ鍵（[machine-locks](../machine-locks/README.md) の cpu の鍵）を置き、ほぼ同時に測ったほかのセッションが、始めたばかりの負荷を見落として重ねるのも防ぐ。

## 読む前に

- **始める瞬間の鍵には、[machine-locks](../machine-locks/README.md) が隣のフォルダーに必要。** なければ、鍵を使わずに CPU の空きだけを見る

- **何が重いかは、使う側のリポジトリの `.claude/heavy-commands.json` に書く。** hook は、コマンドが流れるリポジトリ（`cd` や `git -C` の先を含む）のファイルを読む。このファイルがないリポジトリでは、既定のコマンドだけを見る（既定と書き方は下の「使い方」4）
- **hook と mod は Claude Code 用。** `SKILL.md` の手順そのものは、ほかのエージェントでも読める
- **hook が検出するコマンドには、`SKILL.md` の手順は不要。** hook が同じ目安で測って待ち、空かなければ止める。手順を使うのは、hook のないエージェントと、hook が検出しないコマンド（下の「hook の見方」）
- **mod は Claude Code の function hooks（早期アクセスの API）に頼っている。** 版ごとに変わりうる。Claude Code 2.1.289 で確認した
- **止めて通知するところまで実物で通したのは macOS だけ。** hook が CPU の厳しさで止め、mod が空きを測り続けて通知するところまで、macOS（Claude Code 2.1.289）で確認した。始める瞬間の鍵は、macOS（Claude Code 2.1.332）で、hook が置き、ほかのセッションの重い処理を止めるところまでテストで確認した。Windows 11（Claude Code 2.1.296・Node.js 26.5.0）では、CPU の空きを測るところまで確認した。hook が止めるところと mod は試していない。Linux の測り方（`os.cpus()`）はコードにあるが、実物では試していない
- **`run-in-tab.mjs` を実物で通したのは、macOS（Herdr 0.9.3・hc 0.1.21）と Windows 11 の hc の端末。** Windows は Git Bash を優先し、なければ `pwsh` で実行する。Windows で Git Bash が選ばれ、終了コードが残ることを hc の端末で確認した。Windows の Herdr のペインでは試していない
- **`run-in-tab.mjs` のタブ名の頭には、作ったセッションの名前を付ける。** hc では、呼び出し元の端末の title（`<名前>/<マシン>`）から読む。title を読めなければ、Claude Code の内部のファイル（`~/.claude/sessions/<pid>.json`）の名前が `<リポジトリ>-XX` の形のときだけそれを使い、ほかはリポジトリの名前を付ける。内部のファイルは公開された API ではないので、バージョンによって読めなくなりうる
- **CPU の空きだけを見る。** 測れないとき・入力が読めないときは、止めずに通す

## できること

- `SKILL.md`: hook が検出しない重い処理を始める直前に、CPU の空きを測る手順。CPU の空きが 10% を切っていれば、5分おきに3回（計15分）測り直し、それでも厳しければユーザーに聞く。打ち切られたときにマシンの状態を採取する手順もある
- `scripts/guard-heavy-commands.cjs`: Claude Code の PreToolUse の hook。重いコマンドを、CPU の空きが 10% を切っているときと、ほかのセッションが重い処理を始めて60秒のうちは、実行せずに待つ（空きは15秒ごとに測り直し、ほかのセッションの鍵は外れるまで待つ）。5分たっても始められなければ止める。通したら、始める瞬間の鍵を置く。`--admit` で、hook の検出しない重い処理にも同じ判断をする
- `scripts/run-in-tab.mjs`: コマンドを Herdr の別のタブか hc の別の端末で実行し、出力・終了コード・シグナルをファイルに残す。待つ側が打ち切られても、タブの処理は続き、`--attach` で待ち直せる。`--expect <分>` を過ぎても終わらなければ、タブは止めずに待つ側だけが 124 で返る（バックグラウンドで待つエージェントの目覚まし）
- `mod/`（heavy-wait）: hook が止めたのを見て、1分ごとに空きとほかのセッションの始める瞬間の鍵を見て、始めてよくなったら（15分たっても始められなければそのことも）セッションに通知する。セッションは自分で測り直して待たずに、通知を待つ間に軽い作業を進められる

## 使い方

1. `.agents/skills/heavy-task/` を、使う側の skill のディレクトリ（Claude Code なら `~/.claude/skills/` か、プロジェクトの `.claude/skills/`）に symlink で置く
2. hook を `~/.claude/settings.json` の `hooks` に追加する（パスは置いた場所に合わせる）

   ```json
   "PreToolUse": [
     {
       "matcher": "Bash|PowerShell|Workflow",
       "hooks": [{ "type": "command", "command": "node \"<このディレクトリ>/scripts/guard-heavy-commands.cjs\"", "timeout": 330 }]
     }
   ]
   ```

   - `timeout` は、hook が待つ5分より長くする。短いと、Claude Code が待っている hook を打ち切り、止めずにコマンドを実行する
3. mod を使うなら、`mod/` をプラグインのフォルダーとして読み込ませる（`claude --plugin-dir <このディレクトリ>/mod`、または `~/.claude/settings.json` の `env` の `CLAUDE_CODE_PLUGIN_DIRS`）
   - 新しく追加した mod は、そのとき実行中のセッションには、起動し直すまで読み込まれない（読み込み済みの mod のファイルは、保存すれば読み直される）。実行中のセッションは再起動する。再起動しないと、hook は重い処理を止めるのに、空いた通知は届かない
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
- 止めた理由の文は、`CPU の空きが N% で、10% を切っているため、重い処理を止めました` か、`ほかのセッションが重い処理を始めたところなので、重い処理を止めました` で始まる。Claude Code はツールの結果の頭に `PreToolUse:<ツール> hook error: ` を付けて返す（2.1.289 で実測）。mod はこの形で見分ける
- ユーザーが強行を認めたときは、コマンドの頭に `CLAUDE_FORCE_HEAVY=1` を付けると通る（PowerShell は `$env:CLAUDE_FORCE_HEAVY=1;`、Workflow は script に `// CLAUDE_FORCE_HEAVY=1` の注釈）
- 始める瞬間の鍵は、hook の入力の `session_id`（サブエージェントの呼び出しなら `agent_id` も追加したもの）で持ち主を見分ける。同じ持ち主の続きの重い処理は止めず、サブエージェントは呼び出し元と別の持ち主として扱う
- `node scripts/guard-heavy-commands.cjs --admit --what <何をするか>` で、hook と同じ判断をして、始めてよければ鍵を置いて 0、待つなら理由を出して 1 で返る（`SKILL.md` の手順）。既定では待たずに返り、`--wait <秒>` を付けるとその間は hook と同じく待つ
- `node scripts/guard-heavy-commands.cjs --ready <セッション>` で、hook と同じ測り方の CPU の空きと、ほかのセッションの始める瞬間の鍵を JSON で1行出す（mod が使う）

## 内容

| | |
| --- | --- |
| `SKILL.md` | 手順 |
| `scripts/guard-heavy-commands.cjs` | PreToolUse の hook と、`--admit`・`--ready` |
| `scripts/guard-heavy-commands.test.cjs` | hook のテスト（`node --test scripts/guard-heavy-commands.test.cjs`） |
| `scripts/run-in-tab.mjs` | 別のタブで実行するスクリプト |
| `scripts/run-in-tab.test.mjs` | そのテスト（`node --test scripts/run-in-tab.test.mjs`。macOS・Linux 用。hc・herdr は偽物に置き換える） |
| `scripts/run-in-tab.fake-tools.cjs` | そのテストが使う hc・herdr の偽物 |
| `scripts/shell-choice.mjs` | 別のタブでコマンドを実行するシェルの選び方（Windows では Git for Windows の bash） |
| `scripts/shell-choice.test.mjs` | そのテスト（`node --test scripts/shell-choice.test.mjs`） |
| `mod/` | heavy-wait の mod（テストは `claude plugin test mod`） |
