# cleanup

ディスクのゴミの候補を調べてレポートし、選んだものだけ消す。作業が終わってもう使わないもの（マージ済みの worktree とブランチ、配布用・確認用に一度だけ作成したビルドなど）を先に挙げ、日々のビルドとキャッシュは足りないときの最後にする。

## 読む前に

- **現在の書き方は Windows で削除まで1回通しただけ。** 1つ前の書き方では、macOS で削除まで1回、Windows でレポートまで2回通した。Linux では未確認
- **消せるのは目録（`references/catalog.md`）に載っている種類だけ。** 載っていないものは大きくても見せるだけで、消したければ目録に行を追加する
- **選んだものは実際に消え、戻せないものもある。** レポートの「失うもの」を読んでから選ぶこと
- **削除できるかは Claude Code の権限の設定によって変わる。** 設定によってはできないことがある。詳しくは Anthropic の公式ドキュメント（[Configure permissions](https://code.claude.com/docs/en/permissions)）を参照

## できること

```
1. 空き容量を記録する
2. サブエージェントがバックグラウンドで測り、目録と突き合わせる（読み取りだけ）
3. 消せる / 持ち主に依頼する / 参考 に分けてレポートする
4. 選ばれたものだけ消す
5. 空き容量の差を報告する
```

調査の間も、呼び出したセッションには別の依頼ごとができる。セッションが実行中のプロジェクトの成果物は消さず、そのセッションに依頼する。スクリプトは空きの見張りだけで、クリーンアップには持たない。

## 空きの見張り

`scripts/disk-watch.mjs` を、各マシンの OS の定期の仕組み（macOS は launchd、Linux は systemd の timer、Windows はタスク スケジューラ）から10分ごとに実行すると、ホームのあるボリュームと、`config.local.json` の `diskWatch.paths` に書いた場所の空きを測る。ラインを切った・戻ったときだけ、隣の restart-sessions のセッションの一覧に通知（`disk-low`・`disk-recovered`）を1行残す。何も消さない。

- 通知は、相談役（hub）が突き合わせ（restart-sessions の `reconcile.mjs`）で一度だけ見る。`disk-low` を見た hub は、`hub-dispatch.md` でそのマシンにクリーンアップのセッションを起動し、そのセッションが `machine-clean.md` で通知のあった場所をクリーンアップして hub に結果を返す。セッションが実行中のリポジトリは、そのセッションに `self-clean.md` でクリーンアップしてもらう
- ラインは `config.local.json` の `diskWatch` で決める（`config.example.json`）。既定は 20GB を切ったら通知、30GB で戻ったとみる。ラインはすべての場所で共通。切ったままなら1日おきに通知し直す
- `paths` には、ホームと別のドライブにある、ビルドで埋まりうる場所（リポジトリやキャッシュを置くドライブなど）を書く。クリーンアップのセッションは、通知のあった場所の中を調べてクリーンアップするので、ドライブ全体をクリーンアップの対象にするならドライブのルート（Windows の D ドライブなら `"paths": ["D:\\"]`）を書く。絶対パスでないもの（`~` を含む）は測らない。前の場所と同じボリュームの場所は測らない
- 通知の文は場所の名前（ホームは `~`、ほかは `paths` に書いたとおり）で始まる
- 前に通知した状態は `~/.claude/disk-watch-state.json` に持つ。一覧のマシンに届かない間の通知は、restart-sessions の溜める仕組みで後から届く
- restart-sessions の `config.local.json` に `registry` がないと、通知を残せずに終了コード 1 で終わる
- 実機で確認したのは macOS・Linux（Omarchy）・Windows 11

## /tmp がメモリにある Linux

`/tmp` が tmpfs の Linux（`findmnt -no FSTYPE /tmp` が `tmpfs`）では、`/tmp` のファイルがメモリとスワップを使う。Claude Code は終わったセッションの作業ファイル（scratchpad）を会話の記録と同じ日数（`cleanupPeriodDays`）残すので、セッションを多く起動するとメモリを圧迫する。`linux-tmpfs/` の設定を2つ張ると、たまらなくなる（`~/Projects/yorozuya` は、このリポジトリを clone した場所に置き換える）。

- `environment.conf`: Claude Code の一時フォルダーを、公式の環境変数 [`CLAUDE_CODE_TMPDIR`](https://code.claude.com/docs/en/env-vars) でディスクの `~/.cache/claude-<uid>/` に変える。終わったセッションの分は、これまでどおり Claude Code が[会話の記録と一緒に消す](https://code.claude.com/docs/en/claude-directory#session-scratchpad-directory)ので、`claude --resume` で戻せる会話の作業ファイルは残る
- `tmpfiles.conf`: Node.js のコンパイルのキャッシュ（`/tmp/node-compile-cache`）のうち、1日使われなかったものを、systemd の timer が1日1回消す

```bash
mkdir -p ~/.config/environment.d ~/.config/user-tmpfiles.d
ln -s ~/Projects/yorozuya/.agents/skills/cleanup/linux-tmpfs/environment.conf ~/.config/environment.d/claude-tmpdir.conf
ln -s ~/Projects/yorozuya/.agents/skills/cleanup/linux-tmpfs/tmpfiles.conf ~/.config/user-tmpfiles.d/node-compile-cache.conf
systemctl --user enable --now systemd-tmpfiles-clean.timer
```

- 環境変数は、次にログインしてから起動したセッションに効く。それまでの分は `/tmp/claude-<uid>/` に残り、再起動で消える
- 一時フォルダーは、スナップショットを取らない場所に置く。取る場所（btrfs で `/` のスナップショットを取るマシンの `/var/tmp` など）では、消してもスナップショットが残り、空きが戻らない。`/home` も取るマシンでは、`environment.conf` を張らずに、取らない場所を書いた自分のファイルを置く
- macOS と Windows は一時フォルダーがディスクにあるので、この設定は不要

## 使い方

この skill を読み込んだ `claude` で `/cleanup` と打つ（Codex では `$cleanup`）。消す操作を含むので、「ゴミ掃除して」と依頼するだけでは呼ばれない（`disable-model-invocation: true`。Codex 向けには `agents/openai.yaml` の `allow_implicit_invocation: false`）。

## 内容

| | |
| --- | --- |
| `SKILL.md` | ルールと手順 |
| `agents/openai.yaml` | Codex で、依頼されただけでは呼ばれないようにする設定 |
| `references/survey.md` | 調査を任されたサブエージェントの手順と測り方 |
| `references/catalog.md` | 消してよいものの目録。場所・消し方・失うもの |
| `machine-clean.md` | 空きの見張りの通知で起動されたセッションが、通知のあった場所をクリーンアップする手順 |
| `hub-dispatch.md` | 空きの見張りの通知を見た相談役（hub）が、クリーンアップのセッションを起動する手順 |
| `self-clean.md` | クリーンアップのセッションに依頼された持ち主のセッションが、自分のリポジトリをクリーンアップする手順 |
| `scripts/disk-watch.mjs` | 空きの見張り。場所ごとに空きを1回測り、ラインを切った・戻ったら通知を残す |
| `linux-tmpfs/` | `/tmp` がメモリにある Linux で、作業ファイルとキャッシュをメモリにためない設定 |
| `config.example.json` | 空きの見張りのラインの例 |
