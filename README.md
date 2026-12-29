# Yorozuya

Claude Code に持たせる skill の置き場。

skill は、決まったコマンドを順に叩くスクリプトではなく、Claude がその場で判断して進める手順として書いている（restart-sessions・weekly-pace・heavy-task・machine-locks・vm-checks・desk-inspection・cleanup はスクリプトを、input-takeover は mod も持つが、後戻りできない連鎖と、読むだけの処理（見張り・会話ログの抜き出し・使用量の読み取りなど）にとどめている。重い処理を始める順番だけは、heavy-task のスクリプトが決める）。実際に打つコマンドは、Claude Code のバージョン・権限の設定・CLAUDE.md などで変わる。うまくいかないときは、その場で指示を足すか調べさせる。

使うには、`.agents/skills/<skill>/` を使う側のプロジェクトの skill ディレクトリ（Claude Code なら `.claude/skills/`）に置く。clone した先への symlink にすると、pull した更新がそのまま届く。写したなら、restart-sessions と cleanup の `config.local.json` を使う側の `.gitignore` に足す（このリポジトリの `.gitignore` は効かない）。heavy-task の hook も `settings.json` に置く（[heavy-task の README](.agents/skills/heavy-task/README.md#使い方)）。heavy-task・input-takeover・vm-checks は、隣の machine-locks を読むので、同じ clone から置く。cleanup の空きの見張りは、隣の restart-sessions のセッションの一覧に知らせを残すので、2つを同じ clone から置く。

## skill 一覧

| skill | できること | 要るもの・実機確認 |
| --- | --- | --- |
| [restart-sessions](.agents/skills/restart-sessions/README.md) | [Herdr](https://herdr.dev)・herdr-core（`hc`）上のセッションを、会話ログを引き継いで再起動する。仕事を終えたセッションが記録を残して自分の端末を閉じる | Herdr か hc。実機確認は Herdr が macOS・Windows 11、hc が macOS・Linux |
| [weekly-pace](.agents/skills/weekly-pace/README.md) | Claude と Codex の週次枠の使用ペースを概算する。restart-sessions が、Claude がハイペースのとき再起動した先に Codex へ作業を回すよう書き添えるのに使う | Claude 側は Claude Code のログイン（使用量 API を読む）。Codex 側は `codex` CLI |
| [heavy-task](.agents/skills/heavy-task/README.md) | 重い処理（ビルド・テスト・e2e・VM の確認など）をマシンに1つの列に並ばせ、並んだ順に、同時に2つまで（VM は1つまで）動かす。始めるかを決めるのは列のプログラムで、セッションではない。hook が、列に並ばない形で実行しようとした重い処理を止めて、並ぶ形を案内する。hc の端末と Herdr の中では別のタブで実行し、ログと終了コードを残す | machine-locks。何が重いかを足す、使う側の `.claude/heavy-commands.json`（なければ既定だけを見る）。hook は Claude Code 用。実機確認は macOS・Linux・Windows 11 の hc の端末 |
| [machine-locks](.agents/skills/machine-locks/README.md) | 同じマシンのセッションどうしで、資源（キーボードとマウス・VM）の鍵を1つずつ取り合い、重い処理の列の読み書きの順番を決める土台。持ち主が落ちた鍵は、見込みの時刻か、Claude Code のプロセス（スクリプトが持つ鍵はそのプロセス）が無くなったことで外れる。input-takeover・heavy-task・vm-checks が使う | Node.js。持ち主が落ちたかを見るのは Claude Code のセッションと、スクリプトが持つ鍵のプロセスだけ。実機確認は macOS。Linux・Windows 11 はテストで確認 |
| [input-takeover](.agents/skills/input-takeover/README.md) | キーボード・マウス・フォーカスを奪う自動操作の前に、ユーザーの了承をダイアログで取って鍵を置き、鍵の無い操作を mod が止め、返したら知らせる。キーボードとマウスをほかのマシンと共有しているときの注意は、設定ファイルから出す | machine-locks。mod は Claude Code 用（2.1.332 の function hooks）。実機確認は macOS のみ |
| [vm-checks](.agents/skills/vm-checks/README.md) | 画面や入力を使う確認を、ホストの画面でなく VM の中で流す決まりと、VM の鍵。VM を起動するスクリプトが heavy-task の列に並んでから鍵を取り、マシンで同時に動く VM を決まった数までにする。落ちたスクリプトの残した VM は、次に鍵を取るスクリプトが止める。VM の結果で済ませてはいけない確認の表もある | machine-locks。VM を動かす道具（Linux は qemu、Windows は Hyper-V、macOS は Tart）。実機確認は Linux・Windows 11・macOS |
| [cleanup](.agents/skills/cleanup/README.md) | ディスクのゴミの候補を調べてレポートし、選んだものだけ消す。マシンごとの定期の見張りが空きを測り、ラインを切ったら相談役（hub）に知らせ、hub が起こしたセッションがマシン全体を片付ける | 削除まで通したのは Windows のみ。見張りは Node と OS の定期の仕組み（launchd・systemd の timer・タスク スケジューラ）と restart-sessions のセッションの一覧。見張りの実機確認は macOS・Linux・Windows 11 |
| [machine-setup](.agents/skills/machine-setup/README.md) | 新しいマシンにアプリ・ツールを入れ、設定ファイルを取り込む | Claude Code。最後まで通したのは Ubuntu（Docker）のみ |
| [pick-three](.agents/skills/pick-three/README.md) | 画面・文言の見せ方や、選択肢の多い決定・絡み合う決定など、文章より並べて見比べたほうが選びやすい判断を1枚のページに並べて選んでもらい、選ばれた案をプロジェクトの決めごとに書く | 使ったのは Claude Code のアーティファクトのみ。HTML ファイルや、指示ファイルで決めた出し方（手元のサーバーなど）では未確認 |
| [artifact-images](.agents/skills/artifact-images/README.md) | アーティファクトなどの HTML のページに載せた画像を、押すと画面いっぱいに開き、実際のサイズに切り替え、変更前後などの組で前後へ移って見比べられるようにする部品。pick-three が画像を載せるときに使う | ブラウザー（`<dialog>`・Shadow DOM）。確認は macOS の Playwright（Chromium・WebKit・Firefox）と、claude.ai のアーティファクト。スマートフォンの実機では未確認 |
| [desk-inspection](.agents/skills/desk-inspection/README.md) | リポジトリ全体を領域に分けてサブエージェントに読ませ、利用者が踏む欠陥を探し、指摘を1件ずつコードと依存のソースで確かめ直して、重さ順のレポートにする（ビルドも実行もしない机上検査）。サブエージェントのモデルは1か所で変えられる | Claude Code の Agent ツールと Artifact ツール（無ければ HTML ファイル。指示ファイルで決めた出し方にもできる）。使用量の枠を大きく使う。この skill の形ではまだ通していない |

各 skill の前提・仕組み・使い方は、リンク先の README にある。skill に手を入れるときの決まりは [AGENTS.md](AGENTS.md) にある。
