# 目録: 消してよいもの

**ここに載っている種類だけを消せる。** 載っていないものは消さない。追加するときは、失うものを確認してから行を追加する。

「失うもの」に **（聞いてから）** のマークのある行は、取り直しやビルドの時間より大きいものを失う。空きの見張りで起動されたクリーンアップ（[../machine-clean.md](../machine-clean.md)）は、マークのある行を消さずに結果に書き、マークのない行を machine-clean.md の手順5の順で消す（下の3つの順を細かく分けたもの）。追加する行の失うものが取り直しやビルドの時間より大きければ、マークを付ける。追加した行は、machine-clean.md の手順5の順のどこに入るかも書き足す。

空きを増やすときは、再作成できるかでなく、もう使わないかを先に見る。使い終わったものは消しても作り直されないが、日々のビルドとキャッシュは、消しても次の作業で元の大きさに戻り、その時間だけを失うため。次の順に消す。

1. 使い終わった worktree とブランチ（下の「使い終わった worktree とブランチ」）。
2. 終わった作業で一時的に作成したビルド（「ビルド成果物」の **（一時）** のマークのある行）と、どこからも使われていないもの（パッケージマネージャーの古いストア、参照のないバージョンのブラウザーやツールチェーン、捨てて30日を過ぎたゴミ箱など）。
3. 日々のビルドとキャッシュ（残りの行）。1と2で足りないときだけ。

パスは macOS / Linux の既定。Windows の既定は末尾の表。場所が違えば「場所の引き方」のコマンドで引く。コマンドの書式はバージョンで変わるので、実行前に `--help` で確認する。

## 使い終わった worktree とブランチ

作業が終わったのに残っている git の worktree とローカルのブランチ。worktree は、中のビルド成果物ごと消える。

| もの | 探し方 | 消し方 | 失うもの |
| --- | --- | --- | --- |
| PR がマージ済みの worktree とブランチ | `git worktree list` と `git for-each-ref refs/heads`。下の条件をすべて満たすもの | worktree は `git worktree remove <パス>`（`--force` は付けない）、ブランチは `git branch -D <名前>` | なし（コミットは PR に残る） |
| PR を作成しない、確認用の detached の worktree | `git worktree list` の `(detached HEAD)`。下の条件をすべて満たすもの | `git worktree remove <パス>` | なし |

条件:

- **コミットがすべて main に入っている。** ホスティングサービスの PR の記録で見る（GitHub なら `gh pr list --state merged --head <ブランチ> --json number,headRefOid,mergedAt,baseRefName`）。main へのマージ済みの PR があり、手元の先端がその PR の先端（`headRefOid`）と同じか、その祖先であること。PR の先端が手元になければ `git fetch origin refs/pull/<番号>/head` で取り寄せる。detached の worktree は、HEAD が `origin/main` の祖先でもよい。upstream が消えている（`[gone]`）だけでは、マージされたとみなさない（マージせずに閉じた PR でも消える）。`git branch --merged` は squash マージを見分けられない。
- **手元にしかないものがない。** `git status --porcelain --ignored` に、変更・追跡していないファイルがなく、無視対象（`!!`）も再作成できるもの（ビルド成果物・依存）だけであること。手で書いた設定・下書き・記録があれば残す。`git worktree remove` は、無視対象のファイルを確認せずに消す。
- **使っていない。** その中を作業フォルダーにしている端末・プロセスがなく、セッションがそのリポジトリで実行中でなく、マージと最後の動きから1日たっていること。マージしたセッションが後始末をしている途中や、しばらく別のフォルダーで作業している間に消さないため。

PR のないブランチ（作業中か、main に入れない試作）と stash は消さない。条件のどれかを満たすか決められないものは、残して理由を結果に書く。

## パッケージマネージャーのキャッシュ

| もの | 場所の引き方 | 消し方 | 失うもの |
| --- | --- | --- | --- |
| npm | `npm config get cache` | `npm cache clean --force` | 次のインストールのダウンロード |
| pnpm | `pnpm store path` | `pnpm store prune` | 同上 |
| pnpm のメタデータキャッシュ | macOS `~/Library/Caches/pnpm`、Windows `%LOCALAPPDATA%\pnpm-cache` | 削除 | 次のインストールでの取り直し |
| pnpm の古いストア | `pnpm store path` の親にある `v<数字>` のフォルダーのうち、`pnpm store path` の末尾（現在のバージョン）以外（`v3` `v10` など） | 削除 | 同上。`node_modules` とファイルを共有しているので、空く量はサイズより小さい（macOS は clone のため見積もれない） |
| yarn | Yarn 1 は `yarn cache dir`、2 以降は `~/.yarn/berry/cache`（`XDG_DATA_HOME` があればその下の `yarn/berry/cache`。設定を変えていれば、Yarn 2 以降を使うプロジェクトの中で `yarn config get globalFolder` の下の `cache`） | Yarn 1 は `yarn cache clean`、2 以降はその `cache` フォルダーを削除（プロジェクトの `.yarn/cache` はコミットされていることがあるので対象外） | 同上 |
| bun | `~/.bun/install/cache` | `bun pm cache rm`（`package.json` のあるディレクトリで実行する） | 同上 |
| pip | `pip cache dir` | `pip cache purge` | 同上 |
| uv | `uv cache dir` | `uv cache clean`（実行中の uv の終了を待たされたら、この行は飛ばして失敗にまとめる） | 同上 |
| Go ビルドキャッシュ | `go env GOCACHE` | `go clean -cache` | 次のビルド時間 |
| Go モジュール | `go env GOMODCACHE` | `go clean -modcache` | 再ダウンロード。その間オフラインでビルドできない |
| Cargo レジストリ | `$CARGO_HOME/registry`（`CARGO_HOME` がなければ `~/.cargo/registry`）の `cache/` と `src/` | 削除（`index/` は残す） | 同上 |
| Homebrew | `brew --cache` | `brew cleanup --prune=all`（先に `brew cleanup -n` で一覧を見せる） | **（聞いてから）** ダウンロード済みのファイル、**インストール済みの古いバージョン**、使われていないと判断された依存フォーミュラ（autoremove） |

## ツール

| もの | 場所の引き方 | 消し方 | 失うもの |
| --- | --- | --- | --- |
| mise の使われていないバージョン | `mise prune --dry-run` | `mise prune` | **（聞いてから）** 記録に残っていないプロジェクトが使うバージョンと、**そのバージョンに入れたグローバルパッケージ**（`npm i -g` など）。そのプロジェクトで再インストールが必要 |
| Rust の古いツールチェーン（default、`rust-toolchain.toml` / `rust-toolchain` で使われているもの、`rustup override list` に出るもの、mise が選んだものを除く。mise が選んだものは、`mise ls rust` のうち `mise prune --dry-run rust` に `prunable` と出ないバージョンで、rustup の default と違うことがある） | `rustup toolchain list` | `rustup toolchain uninstall <name>` | 後でそのバージョンが要ったときの再ダウンロード |
| Playwright のブラウザーのうち、どのプロジェクトからも参照されていないバージョン | macOS `~/Library/Caches/ms-playwright`、Linux `~/.cache/ms-playwright` | 下の「Playwright のブラウザー」 | 次にそのバージョンを使うときの再ダウンロード（プロジェクトが参照しているバージョンは残る） |
| Playwright の古いブラウザーを参照している、pnpm の使われていないバージョン（セッションが実行中でないプロジェクト） | 下の「Playwright のブラウザー」の手順2 | そのプロジェクトで `pnpm install --frozen-lockfile --config.modules-cache-max-age=0` | **（聞いてから）** install で依存のライフサイクルスクリプトが走る |
| Puppeteer のブラウザー | `~/.cache/puppeteer` | 削除 | 次に使うときの再ダウンロード |
| node-gyp のヘッダー | `~/.node-gyp`、`~/Library/Caches/node-gyp`、`~/.cache/node-gyp` | 削除 | ネイティブモジュールのビルド時の再ダウンロード |
| Electron | macOS `~/Library/Caches/electron`、Linux `~/.cache/electron` | 削除 | 再ダウンロード |
| Xcode DerivedData | `~/Library/Developer/Xcode/DerivedData` | 削除 | 次のビルド時間 |
| 使えないシミュレーター | `xcrun simctl list` | `xcrun simctl delete unavailable` | なし |
| シミュレーターの内容（起動していないもの） | `xcrun simctl list devices`。大きさは `~/Library/Developer/CoreSimulator/Devices/<UDID>` | `xcrun simctl erase <UDID>` | **（聞いてから）** そのシミュレーターに入れたアプリ・データ・設定。シミュレーター自体は残る |
| iOS DeviceSupport のバージョンごとのフォルダー | `~/Library/Developer/Xcode/iOS DeviceSupport` の中のフォルダー（親のフォルダーは消さない） | 削除 | **（聞いてから）** そのバージョンの実機を次につないだときの取り直し（数GB・数分）。取り直すまでは、そのバージョンの実機のクラッシュログをシンボル化できない |

### Playwright のブラウザー

Playwright は、`playwright install` を実行したプロジェクトの `playwright-core` を `.links` に記録し、そのどれもが参照しないバージョンを、次の `install` か `uninstall` で消す。中のフォルダーを手で消さず、この仕組みに消させる。

1. ホームなど、プロジェクトの外で `npx -y playwright uninstall` を実行する。`--all` は付けない（参照されているバージョンまで消える）。プロジェクトの中で実行すると、そのプロジェクトの参照を外し、そのプロジェクトだけが使うバージョンを消す。
2. 古いバージョンが残れば、`.links` の内容（参照している `playwright-core` のパス）を見る。現在の lockfile にないバージョンの `node_modules/.pnpm/playwright-core@<版>` は、pnpm が残した使われていないバージョンで、`modules-cache-max-age`（既定7日）を過ぎた後の install で消える。待たずに消すなら上の表の pnpm の行で消し、手順1をもう一度実行する。

ブラウザーでないフォルダー（`b`・`daemon`・`mcp-*` など。Playwright MCP・playwright-cli のセッションとログイン状態）は、`uninstall` は消さない。Playwright MCP と playwright-cli は、既定ではこのフォルダーのブラウザーでなくパソコンの Chrome を使う。設定で同梱のブラウザーを使っているなら、消えたバージョンは次に使うときに入れ直す（`npx playwright install <ブラウザー>`。playwright-cli は `playwright-cli install-browser`）。

## ビルド成果物

作業ディレクトリの中を名前で探す。**条件: git の無視対象で、セッションが実行中でないプロジェクトにあること。** 実行中なら「持ち主に依頼する」。

**（一時）** のマークのある行は、日々の開発のビルドでなく、1つの作業のために作成したもの。日数を待たず、その作業が終わっていれば消す。日々のビルドとの分け方と、終わったかの見分け方は、下の「一時的なビルドの見分け方」。

| もの | 探し方 | 消し方 | 失うもの |
| --- | --- | --- | --- |
| **（一時）** Rust の配布用のビルド（`release` などのプロファイルと、`x86_64-pc-windows-msvc` のような三つ組） | `target/` 直下の、`debug` 以外のフォルダーのうち、日々のビルドでないもの | `release` は `cargo clean --release`、ほかのプロファイルは `cargo clean --profile <名前>`（どちらも「Rust の出力先」のとおり、そのフォルダーの中で）。三つ組は `target/<三つ組>/` を削除（`cargo clean --target <三つ組>` は、`-p` がないと `target/` を丸ごと消し、`--profile` を足すと三つ組の下でなく `target/<profile>/` を消すので使わない。cargo 1.100.1 で確認した） | 次の配布用のビルドが依存からの作り直しになる |
| **（一時）** ほかの出力先（`CARGO_TARGET_DIR` や `--target-dir` で作成した、配布用・比較用・前の設定のもの） | 中に `CACHEDIR.TAG` か `debug/`・`release/` のあるフォルダーのうち、日々のビルドでないもの（`target/` の中に入れ子になっていることもある） | 削除 | 同上 |
| **（一時）** 確認の記録（テスト・画面の撮影・VM での確認のスクリプトが、ビルドの出力先に書いたログ・画面・展開した配布物） | `target/` 直下の、cargo の出力でないフォルダー。作業やコミットの名前の付いたもの（`vm-checks-premerge-1a2b3c4` など）と、比較のために別に取ったもの | 削除 | その回の記録。人が後で見ることになっているもの（渡した画面写真など）は残す |
| Rust `target/` | 下の「Rust の出力先」の手順1で引き、手順2の条件を満たすもの | 「Rust の出力先」のとおり、そのフォルダーの中で `cargo clean` | 依存から再作成する、次のビルド時間。日々のビルドも消える（クリーンアップの中では、ほかの行を消してから最後に使う） |
| Rust `target/<profile>/incremental/` | `build_directory` の中 | 削除 | ワークスペースのクレートの次のビルド時間（依存は再作成しない） |
| `node_modules/` | `find <dir> -type d -name node_modules -prune`（隣に lockfile があるもの） | 削除 | 次の `install`。それまでそのプロジェクトのスクリプトが動かない。pnpm がストアと clone やハードリンクでファイルを共有していると、消しても空きはほとんど戻らない（戻った量は `df` で測る） |
| `.next/` `.nuxt/` `.svelte-kit/` `.turbo/` | 同上 | 削除 | 次のビルド時間 |

### 一時的なビルドの見分け方

- **日々のビルド**は、そのプロジェクトの開発と検査のコマンド（`justfile`・`package.json`・検査のスクリプト・CI の設定・指示ファイルの、書き換えるたびに実行するもの）が現在書き込む出力先。`debug/` のほか、検査のスクリプトが `CARGO_TARGET_DIR` で指す別の出力先も入る。消しても次の検査で同じ大きさに戻るので、一時的なビルドに入れない。ただし `release` と三つ組は、検査のコマンドがマージの前に1回作成するだけのプロジェクトでも、一時的なビルドに入れる。最適化のビルドは依存も含めて日々のビルドと共有されず、作業の終わりに使うだけのため。迷ったら、`git grep` でフォルダーの名前を探し、どのコマンドが書くかを見る。どのコマンドにも出ない出力先は、前の設定か手で作成したもので、一時的なビルドに入れる。
- **作業が終わった**とみなすのは、次をすべて満たすとき。
  - そのリポジトリ（worktree も含む）でセッションが実行中でない。別のフォルダーにいても、題や依頼からそのリポジトリの作業と分かるセッションは数える。自分のリポジトリをクリーンアップするセッションは、自分の作業で次に使うかで決める。
  - そのビルドから入れる・配る・確認することが残っていない。利用者の記録（todo など）に、入れ直し・提出・確認の途中の作業があり、そのビルドを使うなら残す。
- **インストール先が出力先を指している**ことがある（シンボリックリンク・デスクトップエントリー・サービスの設定が `target/release/<名前>` を実行する）。`~/.local/bin`・デスクトップエントリー・サービスの設定をリポジトリのパスで検索し、指していれば、その実行ファイルだけを残してフォルダーの残りを消す。

### Rust の出力先

`cargo` は設定ファイル（`.cargo/config.toml`）を、`Cargo.toml` の場所でなく、実行したフォルダーとその親から探す。外から `--manifest-path` で指すと、そのプロジェクトの `target-dir`・`build-dir` が効かずに何も消えないか、実行したフォルダーの設定が効いて別のプロジェクトの出力先を消す。そのため、出力先を調べるのも消すのも、`--manifest-path` を使わず、`Cargo.toml` のあるフォルダー（ワークスペースならルート）に移動して、同じ環境変数のまま実行する。

1. `Cargo.toml` を `find <dir> \( -name .git -o -name node_modules -o -name target \) -prune -o -name Cargo.toml -print` で挙げ、それぞれのフォルダーで `cargo metadata --no-deps --offline --format-version 1` を実行し、`target_directory` と `build_directory`（中間の成果物の場所。ふつうは `target_directory` と同じ。出ないバージョンの cargo では見なくてよい）を読む。この skill の手順と目録の `target/` は、名前が違っても、この2つを指す。`workspace_root` が同じものは1つにまとめ、そのフォルダーで消す。
2. `target_directory` と `build_directory` のそれぞれについて、シンボリックリンクやジャンクションをたどった実体のパスを引き、どちらも次をすべて満たすときだけ消す。`cargo clean` は両方を消し、`--target-dir` を付けても `build-dir` の先は残らないので、片方でも外れたら、そのプロジェクトでは `cargo clean` もフォルダーの削除もしない。
   - そのプロジェクトの作業フォルダー（clone か worktree）の中にある。外にあるものは、ほかのプロジェクトと共有していることがある。
   - 同じリポジトリのほかの作業フォルダー（`git worktree list`）の出力先と重ならない。clone の中に作成した worktree は、親をたどって clone の設定を読み、clone と同じ出力先を使うことがある。
3. 外したものと、`Cargo.toml` の隣にあるが現在の出力先でない `target/` は、消さずにパスと大きさを結果に書く。

## Docker と Podman

| もの | 場所の引き方 | 消し方 | 失うもの |
| --- | --- | --- | --- |
| Docker のビルドキャッシュ | `docker system df` | `docker builder prune -f` | 次のビルド時間。Docker Desktop ではディスクのファイル（`Docker.raw`・`docker_data.vhdx`）が縮まず、空きが増えないことがある |
| Playwright の公式コンテナのイメージのうち、どのプロジェクトも使っていないバージョン | 下の「Playwright の公式コンテナのイメージ」 | 同左 | そのバージョンに戻したときの再ダウンロード（1つ約 2.6GB）。VM の中にイメージを置く環境（macOS・Windows）では、ビルドキャッシュと同じく空きが増えないことがある |
| Docker の宙に浮いたイメージ（タグのないもの） | `docker images -f dangling=true` | 一覧を見せてから `docker image prune -f` | **（聞いてから）** なし（一覧をユーザーが見てから消す） |

### Playwright の公式コンテナのイメージ

Playwright を上げるたびに、前のバージョンのイメージが残る。Docker と Podman の両方があれば、イメージを持つほうのコマンドで、それぞれ行う（下は Podman の例。Docker は `podman` を `docker` に読み替える）。

1. `podman images mcr.microsoft.com/playwright` で、残っているバージョンを出す。置き場所は `podman info --format '{{.Store.GraphRoot}}'`（Docker は `docker info --format '{{.DockerRootDir}}'`）。
2. ホームと、clone を置いているほかの場所のすべてから `mcr.microsoft.com/playwright` を検索し、設定やスクリプトでイメージを指定しているプロジェクトを見つける（消す場所が限られていても、探す範囲は狭めない。文書に名前が出るだけのものは数えない）。見つけた clone ごとに、`git worktree list` に出る worktree の分も含めて、使っているバージョンを集める。設定に書かれたタグと、lockfile の `@playwright/test`・`playwright`・`playwright-core` のバージョンの両方を、使っているものに数える。使うプロジェクトが1つも見つからないか、バージョンを読めないプロジェクトがあれば、消さずに結果に書く。タグのないイメージも、どのバージョンか分からないので残す。
3. どれにも当たらず、`podman ps -a` にも出ないイメージを、`podman rmi mcr.microsoft.com/playwright:<タグ>` で1つずつ消す。使用中と断られたら残す（`-f` は付けない）。

## OS

| もの | 場所の引き方 | 消し方 | 失うもの |
| --- | --- | --- | --- |
| ゴミ箱（macOS） | `~/.Trash` | ユーザーに空にしてもらう | **（聞いてから）** 内容を戻せなくなる。フルディスクアクセスのない端末からは、読むことも消すこともできない（`Operation not permitted` で断られ、許可のダイアログは出ない。Finder に空にさせる AppleScript は、オートメーションの許可のダイアログを出す） |
| ゴミ箱（Linux）の、捨てて30日を過ぎたもの | `~/.local/share/Trash/info/*.trashinfo` の `DeletionDate` | `info/<名前>.trashinfo` と対の `files/<名前>` を削除 | 捨てて30日を過ぎたものを戻せなくなる（30日は macOS の Finder の「30日後にゴミ箱から項目を削除」と同じ） |
| ゴミ箱（Linux）の残り | 同上 | 同上 | 捨てて30日以内のものを戻せなくなる |
| ゴミ箱（Windows）の、捨てて30日を過ぎたもの | ドライブごとの `<ドライブ>:\$Recycle.Bin\<自分の SID>\`（SID は `[Security.Principal.WindowsIdentity]::GetCurrent().User.Value`）の `$I<名前>`。捨てた日時は `$I` の中の16バイト目からの8バイト（FILETIME。`[DateTime]::FromFileTime([BitConverter]::ToInt64([IO.File]::ReadAllBytes('<$I のパス>'), 16))`） | `$I<名前>` と対の `$R<名前>` を削除（自分の SID のフォルダーなので管理者の権限は要らない） | 捨てて30日を過ぎたものを戻せなくなる |
| ゴミ箱（Windows）の残り | 同上 | `Clear-RecycleBin -DriveLetter <ドライブ> -Force`（自分の分だけ消え、管理者の権限は要らない） | 捨てて30日以内のものを戻せなくなる |
| 一時ファイル（Windows） | `%TEMP%` の中で、更新日時（`LastWriteTime`）と最終アクセス日時（`LastAccessTime`）のどちらも7日より前のファイル。日数は、Windows のディスククリーンアップと SilentCleanup のタスクが `%TEMP%` を消す既定（`VolumeCaches\Temporary Files` の `LastAccess`、最終アクセスから7日）に合わせた。最終アクセス日時は記録が止められていて古いままのことがあるので、更新日時も7日より前であることを条件に加える。Claude Code の一時フォルダーは除く（自分の scratchpad のパスから割り出す） | 削除（ロックされていて消せないものは飛ばす） | 7日触られていない一時ファイル。長く動き続けるアプリが開かずに置いているものは、ロックされていなければ消える |

## Windows の既定の場所

| もの | 場所 |
| --- | --- |
| npm | `%LOCALAPPDATA%\npm-cache` |
| yarn（2 以降） | `%LOCALAPPDATA%\Yarn\Berry\cache` |
| pnpm のストア | `%LOCALAPPDATA%\pnpm\store`（`pnpm store path` で確認する） |
| bun | `%USERPROFILE%\.bun\install\cache` |
| Cargo レジストリ | `%CARGO_HOME%\registry`（`CARGO_HOME` がなければ `%USERPROFILE%\.cargo\registry`） |
| Rust のツールチェーン | `%USERPROFILE%\.rustup\toolchains` |
| Playwright | `%LOCALAPPDATA%\ms-playwright` |
| Electron | `%LOCALAPPDATA%\electron\Cache` |
| Go ビルドキャッシュ | `%LOCALAPPDATA%\go-build` |
| Go モジュール | `%USERPROFILE%\go\pkg\mod` |
| uv | `%LOCALAPPDATA%\uv\cache` |

## 載せていないもの

- **Claude Code のデータ（`~/.claude`）** — 古いものは Claude Code が `cleanupPeriodDays`（既定 30 日）で自動で消す。溜まって困るなら、この日数を下げるよう案内する。
- **Claude Code の一時フォルダー（終わったセッションの scratchpad）** — 会話の記録と一緒に、Claude Code が同じ日数で消す。渡す前の成果物が残っていることがあり、フォルダーの名前だけでは持ち主のセッションが終わったかも分からない。Linux で `/tmp` がメモリにあって圧迫するなら、消す代わりに [../README.md](../README.md)「/tmp がメモリにある Linux」の設定を案内する。
