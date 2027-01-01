# vm-checks

アプリの画面や入力を使う確認（E2E・入れて動かす確認）を、ホストの画面でなく VM の中で流す。ホストのキーボード・マウス・フォーカスを使わないので、確認の間もマシンを使え、自動操作の承認も要らない。VM はマシンに1つの数の決まった鍵（[machine-locks](../machine-locks/README.md) の `vm-1`…）を取ってから起動するので、複数のセッションがそれぞれ VM を立ち上げてメモリを食い合うこともない。

## 読む前に

- **起動の順番と、ほかの重い処理との重なりは、[heavy-task](../heavy-task/README.md) の列が決める。** `vm-lock.cjs acquire` が、鍵を取る前に列に並ぶ。`start` で開いた VM も、閉じるまで列の枠を使い、ほかの VM を待たせ、ほかの処理に残る枠も1つになるので、使い終わったらすぐ閉じる。heavy-task が隣のフォルダーになければ、鍵だけで決める
- **[machine-locks](../machine-locks/README.md) が隣のフォルダーに必要。** 鍵は machine-locks の `scripts/locks.cjs` で扱う
- **鍵を持つのは、VM を起動するスクリプトのプロセス。** セッションではない。スクリプトが止めずに落ちた VM と、見込みの時刻を過ぎた VM は、次に鍵を取るスクリプトが止めてから鍵を外す
- **VM の数は、マシンごとに `~/.claude/vm-checks.json` の `max` で決める。** 書かなければ 1。heavy-task の列に別々に並ぶ VM は、1つずつ動くので、2 以上にしても増えない
- **VM そのもの（イメージ・アカウント・チェックポイント）は持たない。** 名前と作り方は使う人の環境ごとに決める
- **鍵のテストは macOS と Windows で通した。** VM を止める所は、テストでは偽物に置き換えている。Windows（Hyper-V）の止め方は、Windows 11 の実物で、実行中の VM を止めることと、Hyper-V Administrators を外した権限では止まったとみなさないことを確認した
- **macOS の流し手（`scripts/macos/vm.sh`）は、Apple Silicon の Mac で [Tart](https://tart.run/) を使う。** `tart`（`brew install openai/tools/tart`）・`node`・`curl`・Homebrew の bash（4 以上）が必要。VM は Cirrus Labs の vanilla の画像から作る。macOS のライセンスは、1台の Mac につき VM を2つまで認めている（SLA 2B(iii)。開発・テスト・個人の非商用）。VM 1つにメモリを 4GB 割り当てる（macOS 27 の VM の下限）。Mac mini（M1・メモリ 8GB）の macOS 27.3 の上で、macOS 27.3 と 26.6.2 の VM で確認した
- **Linux の流し手（`scripts/linux/vm.sh`）は、x86_64 の Linux で KVM の qemu を使う。** `qemu-system-x86_64`・`qemu-img`・`python3`・`curl`・`node`・ssh と、`~/.ssh/id_ed25519` の鍵が必要。`arch-hyprland` の `run` は描画に egl-headless を使うのでホストの OpenGL（Mesa の EGL）が、`start` は GTK の窓と OpenGL を使うのでホストのデスクトップのセッションが必要。Arch（Omarchy）の上で Ubuntu 24.04・26.04 と Arch＋Hyprland の VM で確認した

## できること

- 確認を実機と VM のどちらで流すかの決め方（VM の結果で済ませてはいけない項目の表）
- VM の鍵を取る・外す・見る（`scripts/vm-lock.cjs`）。番を待つ間は理由を知らせ、待ちを過ぎたら 3 で終わる。答えの `ticket` を `HEAVY_QUEUE_ID` として渡すと、その中で始めた重い処理は同じ枠で動く
- 落ちたスクリプトの残した VM を止める（qemu・tart run は pidfile のプロセス、Hyper-V は `Stop-VM -TurnOff`）
- Linux の VM を作成し、鍵を取ってディスクに書かない状態で起動し、ホストのコマンドを実行して、止めて鍵を外す（`scripts/linux/vm.sh`）
- Windows の VM を作成し、チェックポイントに戻してゲストのスクリプトを実行する（`scripts/windows/vm.ps1`）
- Windows の VM に撮影用の状態（3840×2160・倍率 200%・ライトのテーマ・既定の壁紙・すっきりしたタスクバー）を作成し、アプリの窓だけ・画面全体の PNG と、画面か窓の範囲の MP4 を VM の中で撮る（`capture.md`）
- macOS の VM を Tart の画像から作成し、回ごとの使い捨ての複製で確認を流し、撮影用の状態（2880×1800・2倍・日本語・ライト）で窓だけ・画面全体の PNG と MOV を VM の中で撮る（`scripts/macos/vm.sh`）

## 使い方

1. `.agents/skills/vm-checks/` を、machine-locks・heavy-task と同じ clone から、使う側の skill のディレクトリに symlink で置く
2. VM を起動するスクリプトの頭で鍵を取り、終わりで外す（`SKILL.md`「流し手」）

   ```bash
   node vm-lock.cjs acquire --vm ubuntu-2404 --pid $$ --kind qemu --pidfile "$VM_DIR/qemu.pid" --minutes 60 --wait 60
   trap 'node vm-lock.cjs release --pid $$' EXIT
   ```

   - `--pid` は、Node から見えるその OS の pid にする（bash の `$$`、pwsh の `$PID`）。Windows の Git Bash の `$$` は Windows の pid と違い、生きていないものとして断られる
   - 止めずに落ちた VM を次のスクリプトが止める間は、そのスクリプトが片付け役として枠を持つ。止められなければ枠を空けず、後の回で止め直す
   - どの OS の流し手も、`run` の準備が整うと、ホストのコマンドを始める前に、準備にかかった時間を段ごとに1行で出す（`VM の準備にかかった時間: 起動 11秒・落ち着くまでの待ち 5秒`）。始まるまでが長いときは、ここで段を見分ける

3. heavy-task を置かず、一度に2つ以上動かせるマシンでは、`~/.claude/vm-checks.json` に `{ "max": 2 }` のように書く

### Linux の流し手

```bash
vm.sh create ubuntu-2404                          # 共通のイメージを作成する（cloud-init で入れ終えると止まる）
vm.sh run ubuntu-2404 --out <記録の保存先> -- <ホストのコマンド>   # ディスクに書かずに起動して実行する
vm.sh update ubuntu-2404                          # OS を更新して、ディスクに書く
vm.sh start ubuntu-2404                           # 窓を出して起動する（ホストの入力を取るので、呼ぶ側が先に input-takeover の鍵を取っておく）
vm.sh status                                      # VM の鍵の持ち主を見る
vm.sh stage ubuntu-2604                           # 撮影の見た目を当てた状態を作成する（Ubuntu だけ）
vm.sh run ubuntu-2604 --staging --out <記録の保存先> -- <ホストのコマンド>   # 撮影の状態から起動して実行する
"$VM_SH" screenshot "$VM_NAME" <file.png> [--window <窓> | --focused]   # 画面全体か、窓だけを撮る
```

- VM は `ubuntu-2404`（GNOME 46）・`ubuntu-2604`（GNOME 50）・`arch-hyprland`（Hyprland）。ユーザー `e2e` でデスクトップに自動でログインし、確認の道具（ydotool の常駐・wl-clipboard・Node・AT-SPI か grim）だけが入っている。アプリの依存は入れないので、配る形の依存の漏れは起動の失敗で分かる
- ディスクは `~/VMs/vm-checks/<VM>`（`VM_CHECKS_DIR` で変えられる）。メモリと CPU の数は `VM_CHECKS_MEM`（既定 `4G`）・`VM_CHECKS_CPUS`（既定 4）
- プロジェクトに必要なもの（共有フォルダーのサーバーなど）は、そのプロジェクトのイメージを `vm.sh create <名前> --os <OS> --setup <スクリプト>` で作成する。スクリプトは作成の途中に VM の中で root で実行される
- `run` は、ssh が通ってデスクトップのセッションが上がるまで待ってから、ホストのコマンドに次の環境変数を渡して実行する。終了コードはそのコマンドのもの。ホストのコマンドは対話しないものにする（標準入力が端末のときは渡さない。VM の中を手で触るなら `start` か `ssh`）

  | 変数 | 内容 |
  | --- | --- |
  | `VM_NAME`・`VM_OS` | VM の名前と OS |
  | `VM_SSH_HOST`・`VM_SSH_PORT`・`VM_SSH_USER`・`VM_SSH_OPTS` | ssh・scp の行き先（ポートは回ごとに空きを選ぶ）と、ホストの鍵を確認しない設定 |
  | `VM_OUT_DIR` | 記録の保存先（`--out`。省くと `~/.local/state/vm-checks/runs/<VM>/<日時>`）。シリアルの出力 `console.log` と、終わった時の画面 `end.png` もここに置く |
  | `VM_SH`・`VM_QMP_SOCKET` | `"$VM_SH" ssh "$VM_NAME" …`・`"$VM_SH" screenshot "$VM_NAME" <ファイル>` で、実行中の VM につなぐ・画面を撮る |

- Ubuntu の `run` は、ホストのコマンドの前に、GNOME の画面の消灯とロックを切る。切らないと、入力のない時間が5分続いたとき（アプリの依存の取得が遅いときなど）に GNOME がロックし、トレイの拡張も切れて、その後の確認が失敗する
- Ubuntu のイメージでは、起動を長く待たせる `systemd-networkd-wait-online`（24.04 で2分）と `kdump-tools`（26.04 で約8秒）を止めてある。前に作成したイメージは、次のコマンドで止める

  ```bash
  vm.sh update <VM> -- bash -c '"$VM_SH" ssh "$VM_NAME" sudo systemctl mask systemd-networkd-wait-online.service kdump-tools.service'
  ```

- 成功・失敗・中断のどれでも、VM を止めて鍵を外す。流し手が `kill -9` で落ちたときは、次に鍵を取る流し手が残った VM を止める

#### 撮影の VM

マニュアル・ストアの掲載・紹介の画像を撮るための状態。`stage` が、もとのディスクの差分（`staging.qcow2`）に次の見た目を当てる。`run --staging` はそこからディスクに書かずに起動する。Ubuntu 24.04・26.04 で、`stage`・`run --staging`・`screenshot`（全体と `--window`）を確認した。

- 画面は 3840x2160 で倍率 200%（論理 1920x1080）。qemu の `virtio-vga` の `xres`・`yres` で画面を決め、倍率は `~/.config/monitors.xml` に書く
- 言語・地域・時刻は日本（`ja_JP.UTF-8`・Asia/Tokyo）。フォントは Ubuntu の既定の Noto Sans CJK JP。日本語入力（Mozc）は入っているが、入力ソースの1番目は us の配列にしてあり、切れている（ydotool が us の配列でキーを送るため。上のバーに `en` が出る）。ホームのフォルダーは日本語の名前
- 明るい外観で、壁紙は Ubuntu の既定の画像に決めてある。デスクトップのアイコンは出さない。dock は Ubuntu の見た目のまま残し、固定のアイコン・ゴミ箱・ドライブを外してあるので、実行中のアプリだけが並ぶ
- 通知の帯・画面の消灯とロック・ホットコーナー・初回とバージョンごとの案内・更新の案内は出ない。通知の帯を切ってあるので、上のバーに通知を表示しないマーク（斜線のベル）が出る
- 画像は QMP の `screendump` で撮るので、マウスのカーソルは写らない。8 ビットの RGB の PNG
- `--window` は、撮影の VM に入れた GNOME Shell の拡張（`gnome-extension/`）に窓の枠を聞き、画面全体をその枠で切り抜く。影は含まず、角の丸みの外には後ろが写る。窓の上に出たメニューやポップオーバーも、上に重なったほかの窓も、枠の中なら写る。`--window` の窓は、wmClass か appId が同じ窓、なければ題にその文字を含む窓（大文字と小文字を区別する）。現在のワークスペースにない窓と最小化した窓は選ばない。当てはまる窓が1つでなければ、窓の一覧を出して 1 で終わる
- `update` は差分に書き、成功したときだけもとのディスクに取り込む。もとのディスクが変わるので `staging.qcow2` を消す。更新の後は `stage` で作成し直す（約 3 分）

### macOS の流し手

```bash
vm.sh create macos-27 --image ghcr.io/cirruslabs/macos-golden-gate-vanilla:27.3   # 画像から VM を作成する
vm.sh setup macos-27            # VM の窓を出し、ユーザーが中で許可を与えるのを待つ（呼ぶ側が input-takeover の鍵を取る）
vm.sh stage macos-27            # 撮影の見た目を当てた別の VM（macos-27-staging）を作成する
vm.sh warm macos-27             # 起動済みの状態を別の VM（macos-27-warm）に保存し、run を早く始められるようにする
vm.sh run macos-27 [--staging] [--cold] --out <記録の保存先> -- <ホストのコマンド>   # 使い捨ての複製を起動して実行する
"$VM_SH" prepare "$VM_NAME" [--japanese] [--no-notifications] [--node]  # 確認の前に VM の中を整える
"$VM_SH" exec "$VM_NAME" [-i] <コマンド>                # VM の中で実行する（-i は標準入力を渡す）
"$VM_SH" put "$VM_NAME" <ホストのファイル> <VM のファイル>  # ファイルを送る（get は逆向き）
"$VM_SH" screenshot "$VM_NAME" <file.png> [--window <アプリ・窓の題>]
"$VM_SH" record "$VM_NAME" <file.mov> --seconds <秒> [--window <アプリ・窓の題>]
vm.sh status
```

- VM は Tart の置き場所（`~/.tart/vms`）に、名前のまま置く。`run` の複製は `<VM>-run-<pid>` で、終わったら消す。落ちた回の複製は、次に鍵を取った回が消す。ディスクは APFS の複製で、書いた分だけ増える
- `create` は、画像を複製し、メモリ 4GB・CPU 4（`VM_CHECKS_MEM_MB`・`VM_CHECKS_CPUS`）にして起動し、パスワードの ssh（アカウントは画像の `admin`）で、ゲストエージェント（Cirrus Labs の Developer ID で署名した [tart-guest-agent](https://github.com/openai/tart-guest-agent)。ハッシュを確認する）を LaunchAgent として入れる。vanilla の画像が切っている Gatekeeper を入れ直し、更新の自動の確認を止め、ログインのたびに窓を開き直さないようにする（画像を作ったときの Terminal の窓が開き直して写るため）。ssh はこのときだけで、後は `tart exec` を使う
  - ssh は VM の私的な IP（192.168.64.x）へつなぐので、macOS のローカルネットワークの許可が要る。許可は、コマンドを起動したアプリ（Terminal.app から起動したコマンドは要らない。ほかの端末のアプリでは、そのアプリ）に付く。許可が無いと `No route to host` で断られる
- `setup` は、画面と入力を使う許可（画面収録・アクセシビリティ（macOS 27.3 からは「システムとアプリの保護の上書き」）・System Events のオートメーション）と、アプリのデータを読み書きする許可（フルディスクアクセス）を、ゲストエージェントに与える。macOS は SIP の下でこれらの許可を画面の操作でしか与えられないので、VM の窓を出し、ユーザーが VM の中の「システム設定」で `/usr/local/bin/tart-guest-agent` を追加するのを待つ。そろったら、出ている通知と画面収録の再確認を消して VM を止め、窓を出さずに起動し直して、許可が残ったかを確認する。許可がそろっていれば窓を出さずに完了する。VM ごとに1回でよい（`run` の複製と撮影の VM に引き継がれる）
- `run` は、ゲストエージェントが答える（ログインしたデスクトップが上がった）まで待ってから、ホストのコマンドに `VM_NAME`・`VM_TART_NAME`（複製の名前）・`VM_OUT_DIR`・`VM_SH` を渡して実行する。ホストのコマンドを流した回の終了コードは、そのコマンドのもの。終わった時の画面 `end.png` を `VM_OUT_DIR` に置く
- `run` は、ホストのコマンドの前に1度撮り、画面収録の再確認（macOS 15.1 から、`screencapture` のような古い撮り方に定期的に出る。フォーカスも取る）が出れば VM の中で「許可」を押す。replayd の記録に遠い先の日付を書いて止める方法は、macOS 27 ではファイルに書けず使えない。撮影の回では、ゲストエージェントを知らせる通知と、26 の画像がログインのたびに開く Terminal・システム設定も閉じる（`scripts/macos/desktop.js`）
- フルディスクアクセスは、「プライバシーとセキュリティ」の「フルディスクアクセス」で与える。26 では `tart-guest-agent` が一覧に出ていて、スイッチを入れてパスワード（`admin`）を打つ。27 では「+」→ Command+Shift+G で `/usr/local/bin/tart-guest-agent` → 「追加」→ システムの保護を飛ばすボタン（英語では「Bypass System Protections」）→ 内訳をすべて確認 →「オンにする」→ パスワード。無いと、サンドボックスのアプリのコンテナ（`~/Library/Containers/<識別子>`）の読み書きが `Operation not permitted`（EPERM）になる。27 ではダイアログも出ず、「Data Access Blocked」の通知だけが出る
- `warm` は、きれいな状態の VM の複製を起動し、デスクトップが落ち着いた所でメモリーごと保存して（`tart suspend`）、`<VM>-warm` に置く。`run` は、使える `<VM>-warm` があれば、その複製を再開し、時計をホストに合わせてから始める。撮影の回（`--staging`）では使わない
  - 再開の直後の数十秒は、OS の裏の処理が動き、アプリを開くのが初めからの起動の後より数秒遅い（macOS 27 で、窓が出るまで 10〜21秒と 7〜10秒）。始まるまでが約40秒短いので、合わせれば再開のほうが早い。最初のアプリの窓を待つ上限は、30秒より長くする
  - 保存した状態は、保存したときと同じホストと装置の構成でしか再開できない。`run` は、元の VM・Tart・ホストの macOS のどれかが変わっていれば使わず、初めから起動して、`warm` で作成し直すよう出力する。再開できなかったときも、初めから起動して続ける（そのときの `tart run` の出力は `VM_OUT_DIR` の `tart-warm.log`）
  - 保存した状態を復号する鍵は、ホストのキーチェーンにあり、ホストの画面のロック中は使えない（Virtualization.framework の仕様）。ロック中の `run` は、すぐに再開をやめて、初めから起動する（始まるまでが約40秒長い）。`<VM>-warm` は残すので、ロックが解けた後の `run` は再開する
  - macOS 27 では、再開した回の3回に1回ほどで壁紙が消える（仮想の画面が別の画面として繋ぎ直され、WindowManager が壁紙を結び付けそこなう）。`run` は、ホストのコマンドの前に画素で壁紙を確かめ、なければ WindowManager を起動し直し、それでも戻らなければ初めから起動する（`scripts/macos/restore-wallpaper.sh`）。`warm` は、壁紙のない状態を保存せずに終わる。単色の壁紙は、壁紙がないものとみなす
  - 再開した VM では、起動とログインは保存したときに完了している。起動の直後やログインの直後を見る確認は、`run` に `--cold` を付けて、初めから起動する
  - 保存した状態は、メモリーの分だけディスクを占める（メモリー 4GB の VM で、差分と合わせて 2〜4GB）
- `prepare` は、`run` の中で、その回の複製だけを整える（`scripts/macos/prepare-macos.sh`）
  - `--japanese`: きれいな状態の VM は英語で、日本語入力も無い。言語と地域を日本にし、日本語入力を有効にする（選ぶのは英字の配列のまま）。この後に起動するアプリから効き、ログインし直さなくてよい。先に動いているアプリは、終えて起動し直す
  - `--no-notifications`: 右上に出る通知（ログイン項目の追加・OS のヒントなど）は、重なった所へのクリックを受けてしまう。通知センターを止めて、出ないようにする。アプリの出す通知を確かめる回では使わない
  - `--node`: ホストの `node` を VM の `~/bin/node` に置く。1つの実行ファイルで動く配布物（公式のもの）だけが使える
- `put`・`get` は、16MB ずつ区切って運ぶ。`tart exec` の標準入出力は、一度に約 40MB を流すと `Transport became inactive` で切れる（20MB は通った）
- `stage` は、きれいな状態の VM を複製し、画面を 2880×1800（144ppi。`--display` で変更可能）にし、VM の中で 2倍のモードを選び、言語・地域・時刻を日本にし、日本語入力を追加し（選ぶのは英字の配列のまま）、外観をライトにし、デスクトップのアイコンとウィジェットを消し、Dock を Finder・実行中のアプリ・ゴミ箱だけにする（`scripts/macos/stage-macos.sh`）。起動し直して、画面の画素と論理の大きさ・言語・外観を確認してから `<VM>-staging` に置き換える。前に選んだ画面のモードを覚えている VM（26 の画像）は、2倍のモードを一覧に出さないので、覚えた設定を消してから起動し直して選ぶ
- VM の画面を描く WindowServer は、仮想の GPU のドライバーの呼び出しから戻らなくなることがある。そうなると、`screencapture` と窓の一覧の問い合わせも戻らず、同じ VM ではやり直しても通らない。流し手は、撮影・窓の一覧の問い合わせ・`desktop.js` を 60 秒（`record` の撮影は、録る秒数を足す）、`prepare`・`stage` が VM の中で流すスクリプトを 180 秒で打ち切り、戻らなかったものを標準エラー出力に残す
  - `screenshot`・`record`・`prepare` は 124 で終わる。窓が見つからないなどのほかの失敗は、124 以外で終わる。ホストのコマンドで試し直すときは、124 なら試し直さず、確認の全体を失敗で終わらせ、`run` から流し直す
  - `run` は、起動か再開の直後の撮影か `desktop.js` が戻らなければ、ホストのコマンドを流さずに 124 で終わる。再開した回なら、次の回から `<VM>-warm` を使わず、初めから起動する（`warm` で作成し直すまで）。終わりの `end.png` が戻らないときは、撮れなかったと出力し、ホストのコマンドの終了コードで終わる。`stage`・`warm` と、`setup` の終わりの片付けも、戻らなければ 124 で終わる
  - ホストのコマンドが VM の中で直に流すもの（`exec` で動かす `screencapture`・`osascript` など）には上限が付かないので、確認の側で付ける
- 失敗や中断でも、VM を止め、複製を消して鍵を外す

### macOS の確認を移すときに当たること

ホストで流していた確認を VM に移したときに、実際に落ちた所と直し方。

| 起きること | 直し方 |
| --- | --- |
| `defaults read` の「無い」の判定が外れる。まっさらな VM にはドメインごと無く、27 では文も `Domain '…' not found.`・`Could not find key …` に変わった | 文でなく終了コード（1）で見る |
| フルディスクアクセスの有無を、利用者ごとの `TCC.db` を開けるかで見ると、ファイルが無くて落ちる | システムの `/Library/Application Support/com.apple.TCC/TCC.db` で見る |
| システム設定・Dock の文が英語で、読めない | `prepare --japanese`。それでも 26 と 27 で説明の文が違う所があるので、両方の文を受ける |
| Finder で選ばれているファイルが読めない（既定がアイコン表示） | `defaults write com.apple.finder FXPreferredViewStyle Nlsv` の後に `killall Finder` |
| クリックが右上の通知に当たり、システム設定やヒントが開く | `prepare --no-notifications`。相手の窓を下へずらすだけでは、通知が2枚重なると当たる |
| クリックが自分のアプリの窓に落ちる（画面が 1024×768 で、中央に出る窓がほかの窓に重なる） | 相手の窓を画面の端に寄せ、自分の窓が届かない所を押す |
| システム設定の一覧が、出そろう前に読まれる | 続けて同じ内容に読めるまで待つ |
| ビルドの新しさの確かめなど、git やソースの木が要る処理が VM で動かない | VM を起動する前に、ホストで済ませる（VM とビルドを同時に動かさないためにも） |
| Finder をオートメーションで操作する所（前面に出す・ごみ箱を読む）が、許可の確認のダイアログで止まる。ゲストエージェントに許可があるのは System Events だけ | 前面に出すのは `Application('System Events').processes.byName('Finder').frontmost = true`、ごみ箱は `~/.Trash` をフルディスクアクセスで読む |
| テストが作るユーザーの名前 `admin` が、VM のログイン名と重なる | テストの側を別の名前にする |
| 手元の通信が速く、落としている途中の場面が作れない。大きなファイルにすると、VM のディスクの空き（約9GB）が埋まる | `dnctl` と `pfctl` の dummynet で、`lo0` のそのアプリのポートだけ速さを絞る |
| System Events で取った窓の中の要素が、`オブジェクトを取得できません。 (-1728)` になる。要素は窓の番号で指していて、入力の候補の吹き出しなどの窓が増えると番号がずれる。窓を出すプロセスがまだ起動していないときも同じ | 要素は使う直前に取り直し、プロセスが無い間は「まだ無い」とみなして待つ |
| ダイアログの OK を、出た直後に押しても閉じないことがある | 閉じるまで押し直す |
| `exec` が、後ろで動かしたものが終わるまで返らない | `nohup … </dev/null >/dev/null 2>&1 &` で、標準入出力をすべて切り離す |
| 日本語入力で、打っている間に字が漢字へ変わり、変換の前と後を見分けられない | 標準の日本語入力のライブ変換を切る（`defaults write com.apple.inputmethod.Kotoeri JIMPrefLiveConversionKey -bool false`）。日本語は System Events の `keystroke` では打てないが、CGEvent で「かな」「英数」のキーとローマ字を送れば打てる |
| Swift などで書いた確認の道具が、ホストより前の macOS の VM で起動しない | 対象の macOS を指定してビルドする（`swiftc -target arm64-apple-macos13.0`） |
| 窓を並べる場所が足りない。画面は 1024×768 で、それより広いモードは無い | 窓を、重ならずに収まる大きさと位置にそろえてから始める |
| 動き続ける表示（点滅・流れる破線など）を2枚撮って比べると、同じ絵になる回がある。撮る間隔が動きの周期と重なる | 間隔を変えて撮り直す |
| CPU の使用率の上限が、ホストで決めた値では揺れて落ちる | 上限は、見つけたい不具合（描き直し続けるなど）と見分けられる値に、VM で測って決め直す |
| VM で流すつもりの確認をホストで起動し、手元の画面と入力を奪う | 確認の最初に `sysctl -n kern.hv_vmm_present` を見て、`1` でなければ止める |
| 同じ VM で続けて試すと、前の回が残した窓（システム設定など）で次の回が落ちる | 残った窓を閉じてから流すか、新しい `run` で流す |

アプリが SMB の共有（NAS）をマウントして読み書きする・取り出した後につなぎ直すといった確認は、VM の中に立てた共有で代えられる（27.3 と 26.6.2 で確認）。LAN の実物の NAS も、そのパスワードも要らない。NAS の機種やネットワークに固有の動きは、これでは見られない。

1. `launchctl enable`・`bootstrap` で `com.apple.smbd` を起動し、`sharing -a <フォルダー> -S <名前> -n <名前>` で共有にする。
2. `pwpolicy -u admin -sethashtypes SMB-NT on` の後に `dscl . -passwd /Users/admin admin admin` で、SMB の認証に使うハッシュを作る。無いと `Authentication error` になる。
3. 別のポートから 445 番への TCP の中継を VM の中で動かし、`smb://admin@localhost:<ポート>/<名前>` でつなぐ。`mount volume` とアプリのマウント（NetFS）は、自分の番地の 445 番を -5016 で断る（`mount_smbfs` は通るので、それだけで確かめると見落とす）。
4. 最初の1回は、サーバーの確認とパスワードの窓（NetAuthAgent）に System Events で答え、「このパスワードをキーチェーンに保存」を入れる。`security add-internet-password` で先に入れた項目は読まれず、窓が出る。2回目からは窓が出ない。

### Windows の流し手

Hyper-V の有効化、昇格せず操作するための Hyper-V Administrators への参加、PowerShell 7 と Node.js が必要。`setup` には `gh` も必要。VM のフォルダーは Dev Drive の VHDX の上に置かない（VHDX の中に VHDX を重ねることになる）。Windows 11 の Hyper-V の上の Windows 10 22H2 の VM で、`run`（`-Interactive` の SendInput・鍵の待ち・強制終了した流し手の VM の片付け）を確認した。

`%USERPROFILE%\.claude\vm-checks.json`（`VM_CHECKS_CONFIG` で変更可能）に設定する。アカウントのファイルには `user: <名前>` と `password: <パスワード>` を書く。

```json
{
  "max": 1,
  "hyperv": {
    "vmRoot": "C:\\VM",
    "vms": {
      "win10-22h2": { "account": "C:\\private\\account.txt", "checkpoint": "clean", "iso": "C:\\images\\windows.iso", "diskGB": 64, "tpm": false },
      "win11": { "account": "C:\\private\\account11.txt", "iso": "C:\\images\\windows11.iso", "tpm": true, "manualStep": "Windows セキュリティで Smart App Control をオフにする", "variants": { "sac": { "manualStep": "Windows セキュリティで Smart App Control をオンにする" } }, "staging": { "width": 2560, "height": 1600, "scale": 200 } }
    }
  }
}
```

`checkpoint` の既定は `clean`、`diskGB` は 64、`tpm` は false。`iso` はインストールのときだけ使う。`manualStep` は、`setup` の途中でユーザーが VM の窓で行う手順。`variants` は、きれいな状態に手順を1つ足した別の状態で、名前がそのままチェックポイントの名前になる（Smart App Control をオンにした状態など、一部の確認だけが使う状態に使う）。`staging` は撮影用の状態で、既定は `{ "checkpoint": "staging", "width": 3840, "height": 2160, "scale": 200 }`（`scale` は Windows の倍率の段の %）。

```powershell
vm.ps1 create <VM> [-Replace]
vm.ps1 start <VM> # インストールや手動操作。呼ぶ側が input-takeover の鍵を取る
vm.ps1 setup <VM> [-Minutes 240] # ISO を外し、更新を当て、winget を最新にし、自動ログイン・画面ロックと自動更新の停止・日本語入力（Microsoft IME）だけの設定をして、チェックポイントを作り直す
vm.ps1 stage <VM> [-Minutes 60]  # きれいな状態から撮影用の状態を作成し、別のチェックポイントにする
vm.ps1 variant <VM> <名前> [-Minutes 60] # きれいな状態から variants の手順をユーザーが VM の窓で行い、別のチェックポイントにする
vm.ps1 run <VM> -GuestScript <ps1> [-Files <path[]>] [-AdminScript <ps1>] [-Interactive] [-Staging | -Variant <名前>] [-Out <dir>] [-Minutes 60] [-GuestArgs <string[]>]
vm.ps1 screenshot <VM> <file.png>
vm.ps1 status
```

`run` はゲストの `C:\vm-checks` を消して作り直し、渡したファイルを `files`、スクリプトを `scripts` に置く。ゲストの結果は `out` に書く。ゲストには `VM_NAME`・`VM_CHECKS_FILES`・`VM_CHECKS_OUT` を渡す。始める前に、ゲストの時計をホストの時刻へ合わせる（チェックポイントから再開した直後は、取ったときの時刻のままのことがあるため）。`-Interactive` はログイン中のユーザーのデスクトップで実行し、画面・クリップボード・トレイ・SendInput に使う。起動には、VM の中のタスクスケジューラを使う。ホストから入る PowerShell Direct のセッションにはデスクトップがなく、そこから起動したアプリは画面に出ないため、ログイン中のユーザーのタスクとして登録し、そのデスクトップで動かす（終わったらタスクを消す）。タスクは、ホストの充電器が抜けても続く設定にする。VM はホストの電源の状態を受け取り、タスクの既定はバッテリーに切り替わると止める設定のため。`-AdminScript` は、GuestScript の前に、画面のない PowerShell Direct のセッションで実行する。このセッションは昇格している（証明書を LocalMachine に入れるなどに使う）。アカウントは VM の管理者にする（`setup` と時計合わせに要る）。`-GuestArgs` は残りの引数をすべて GuestScript へ渡すので、最後に書く。`-Staging` は撮影用のチェックポイントから、コンソールの窓を出さずに Interactive で実行する。ゲストには `VM_CHECKS_CAPTURE`（撮る関数の `capture.ps1` のパス）も渡す。`-Variant` は、`variant` が作ったその名前のチェックポイントから実行する。`-Minutes` はこの回の全体の長さで、5 以上にする（終わりの 3 分を、結果の持ち帰りと VM の停止に使う）。終了コードはゲストのコード、流し手の失敗は 1、引数の誤りは 2、鍵の待ち時間切れは 3。出力と終了時の画面は指定したフォルダーに持ち帰る。

`setup` は、設定にあるチェックポイントがあればそこから始め、新しいチェックポイントを取ってから古いものを消す。チェックポイントは DVD の内容を覚え、戻すときにそのファイルがないと失敗するので、最初と、チェックポイントを取る直前に ISO を外してディスクから起動する形にする。外せなければチェックポイントを取らずに失敗する。この形にする前に取ったチェックポイントは ISO を覚えているので、ISO がなくなったら `create -Replace` から作成し直す。Windows Update は、更新がなくなるまで当てて再起動する（インストールしたままの Windows 10 では PowerShell 7 が起動しないため）。App Installer（winget）は、winget-cli の最新のリリースを入れる。評価版のイメージの winget は古く、`-s msstore` が Microsoft Store の証明書の照合で断られ、Windows Update では Store のアプリは新しくならないため。`manualStep` があれば、日本語入力の設定の後に VM の窓（vmconnect）を開き、ユーザーがその窓を閉じるまで待ってからチェックポイントを取る（待つ間も鍵は延びないので、`-Minutes` に手の時間を含める）。

`stage` は、きれいな状態のチェックポイントへ戻してメモリーから再開し、中から正しくシャットダウンしてから、VM の解像度を変えて冷えた状態から起動し、見た目（`scripts/windows/staging-look.ps1`）を設定してから中から再起動し、倍率と解像度（`scripts/windows/staging-check.ps1`）を確認してから、撮影用のチェックポイントを取る。解像度は VM の設定なのでチェックポイントに入り、きれいな状態は既定の解像度のまま残る。Windows が守っていて書けない設定は飛ばして出力に出す。`setup` はきれいな状態を作り直すと撮影用と `variants` のチェックポイントを消すので、使うなら `stage`・`variant` も流し直す。Windows 11 の Hyper-V の上の Windows 10 22H2 と Windows 11 26H2 の VM で、`stage` と `run -Staging` の撮影と録画を確認した。`variant` と `run -Variant` は、Windows 11 26H2 の VM で、きれいな状態を Smart App Control がオフ、`variants` の `sac` をオンにして確認した（Smart App Control は、一度オフにした後も Windows セキュリティの画面からオンに戻せた）。メモリーの状態を捨てるのは電源を切るのと同じで、`manualStep` で変えた設定がまだディスクに書かれていなければ消える（Smart App Control をオフにしたきれいな状態から、捨てて起動するとオンに戻った）ため、`stage` は中からシャットダウンする。

失敗や中断でも VM を停止して鍵を外す。停止できない場合は鍵を残し、流し手が強制終了された場合と同じく次の取得時に VM を止め直す。

## 内容

| | |
| --- | --- |
| `SKILL.md` | 手順と、実機に残す確認 |
| `scripts/vm-lock.cjs` | VM の鍵を取る・外す・見る・落ちた VM を止める（qemu・tart run はプロセス、Hyper-V は VM の名前で止める） |
| `scripts/vm-lock.test.cjs` | そのテスト（`node --test scripts/vm-lock.test.cjs`） |
| `scripts/host-command.sh` | macOS と Linux の流し手が読み込む、使い方の表示・引数の確認・VM の鍵の取得と確認・シグナルを受けたときの終わり方・VM の起動と停止の待ち・準備にかかった時間の表示と、ホストのコマンドを動かす・止める処理 |
| `scripts/macos/vm.sh` | macOS の流し手（Tart） |
| `scripts/macos/stage-macos.sh` | 撮影の見た目を VM の中で当てる・確認する（`vm.sh stage` が呼ぶ） |
| `scripts/macos/prepare-macos.sh` | 確認の前に、使い捨ての複製を整える（`vm.sh prepare` が呼ぶ） |
| `scripts/macos/desktop.js` | VM の中で、画面収録の再確認の「許可」を押す・通知を閉じる（アクセシビリティ。`vm.sh` が `tart exec` で流す） |
| `scripts/macos/restore-wallpaper.sh` | VM の中で、再開したときに消えた壁紙を見つけ、描き直させる（`vm.sh` の `run`・`warm` が `tart exec` で流す） |
| `scripts/macos/vm.test.cjs` | tart を偽物に置き換えた流し手のテスト。鍵・重い処理の列・複製の作成と後片付け・撮影の VM の扱い・起動済みの状態からの再開・壁紙が戻らないときの起動し直し・画面が止まったときの打ち切りを見る（`node --test scripts/macos/vm.test.cjs`） |
| `scripts/linux/vm.sh` | Linux の流し手（qemu） |
| `scripts/linux/user-data-*.yaml` | 共通のイメージの cloud-init の設定 |
| `scripts/linux/stage-ubuntu.sh` | 撮影の見た目を VM の中で当てる（`vm.sh stage` が呼ぶ） |
| `scripts/linux/gnome-extension/` | 撮影の VM で窓の枠を返す GNOME Shell の拡張 |
| `scripts/linux/screenshot-window.py` | 画面全体を窓の枠で切り抜く（`vm.sh screenshot --window`） |
| `scripts/linux/vm.test.cjs` | 流し手のテスト。qemu と ssh を偽物に置き換えて、鍵の待ち・残った VM を止める所・撮影のディスクの扱いを見る。窓だけの撮影は、QMP の偽物で切り抜きを見る（`node --test scripts/linux/vm.test.cjs`） |
| `scripts/windows/vm.ps1` | Windows の流し手（Hyper-V） |
| `scripts/windows/capture.ps1` | VM の中で窓・画面を撮り、録画する関数 |
| `scripts/windows/staging-look.ps1`・`staging-check.ps1` | 撮影用の状態の見た目を設定する・確認する（`stage` が VM の中で実行する） |
| `capture.md` | VM で撮るものと、撮影用の状態の見た目・撮り方 |
| `scripts/windows/vm.test.cjs` | Hyper-V とゲストを偽物に置き換えた流し手のテスト |
