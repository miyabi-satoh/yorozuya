# OS ごとの注意

OS ごとに、インストールの途中で詰まりやすいところと、その対処。「確かめてから」と付けた項目には、実機での裏付けがない。「〜を入れたなら」の項目は、それを入れたときに当てはまる。

## 全 OS

- **mise を入れたなら、mise で入れた言語やツールは現在のシェルの PATH にない。** `mise exec <tool> -- <command>` で呼ぶか、`mise where <tool>` の `bin` をフルパスで使う。
- **mise の go で `go install` したものは、GOPATH ではなく go のインストール先の bin（GOBIN）に入る。** 場所は `mise exec go -- go env GOBIN` で見る。go のバージョンに紐づくので、`mise exec go -- <入れたコマンド>` で呼ぶ。設定ファイルの管理ツールを `go install` で入れるときに当たる。
- **`gh auth login` で HTTPS を選び、git の認証も gh に任せたなら、`~/.gitconfig` に git の認証の設定（credential helper）が書かれる。** 設定ファイルが `~/.gitconfig` を持っていると、展開でぶつかる。credential の節を `~/.config/git/config`（`~/.gitconfig` と一緒に読まれる）に移動してから展開し、`git ls-remote` で認証が通るか確認する。設定ファイルが `~/.config/git/config` も持っているなら、移動先をユーザーに聞く。`~/.gitconfig` が symlink になったあとの `git config --global` は、取ってきた設定ファイルの内容を書き換える。
- **rhysd/dotfiles を使うなら、`link --dry` の `Exist:` では衝突を見分けられない。** 宛先に何かあるだけで出るので、正しいリンクでも、居座った実ファイルでも同じ行になる。リンクされたかは `dotfiles list` で確認する（mapping にあるのに出ないものは、リンクされていない）。

## macOS

- **Apple Silicon では、Homebrew は入れた直後は PATH にない（`/opt/homebrew/bin/brew`）。** 使うコマンドと同じ呼び出しの頭で `eval "$(/opt/homebrew/bin/brew shellenv)"` を読み込む。Intel の `/usr/local/bin` は最初から PATH にある。インストーラーが案内する `~/.zprofile` への追記は、SKILL.md のルール5のとおりステップ6で扱う。
- **Homebrew のインストーラーには sudo が必要。** SKILL.md のルール9のとおりに用意する。端末のない呼び出しでは非対話で動き、sudo が通らないと中止する（確認してから）。Xcode Command Line Tools がなければ一緒に入り、git も使えるようになる（確認してから）。
- **`/bin/bash` は 3.2。** その場で書くシェルスクリプトは、3.2 で動く書き方にする（連想配列は 4 から）。
- **Homebrew の zsh をログインシェルにするなら、先に `/etc/shells` に登録する（sudo）。** macOS 標準の `/bin/zsh` は登録済み。変更が効くのは新しいターミナルから。

## Ubuntu / WSL

- **mise を mise.run で入れたなら、`~/.local/bin` に入り、現在のシェルの PATH にない。** フルパスで呼ぶ。
- **GUI アプリが apt になければ、flatpak か snap で入れる**（WSL では GUI アプリを入れない。確認してから）。
- **apt がロックで失敗したら、自動更新（unattended-upgrades など）が終わるのを待って再試行する（確認してから）。** ロックの持ち主は `sudo lsof /var/lib/dpkg/lock-frontend` で見る。ロックファイルは消さずに待つ（消すと実行中の更新を壊す）。中断した dpkg は `sudo dpkg --configure -a` で直す。
- **Docker Engine を入れたなら、docker グループへの追加（sudo が必要）は再ログインするまで効かない（確認してから）。**
- **WSL の `/etc/wsl.conf` の変更は、Windows 側で `wsl --shutdown` するまで効かない（確認してから）。** 打つと WSL の中の Claude Code も止まるので、ステップ7で実行する。

## Windows

- **Git for Windows を最初に入れる（`Git.Git`）。** Claude Code は、Git for Windows がないと PowerShell でコマンドを打ち、あると Git Bash の Bash ツールを使う（公式ドキュメント）。途中で入れても、Claude Code を起動し直すまで Bash ツールには切り替わらない見込み（確認してから）。それまでは、bash のコマンドを PowerShell に読み替える。
- **winget は、最初にソースの規約に同意しておく**（`winget list --accept-source-agreements` など）。winget がなければ App Installer を入れる（入れ方は確認してから）。
- **winget の次の終了コードは、入っていたものとして成功に数える。** `-1978335135`（`0x8A150061`、入っているバージョンがある）と `-1978335189`（`0x8A15002B`、当てはまる更新がない。入っていて新しいバージョンがないときに返る）。
- **winget で入れたものは、実行中の PowerShell の PATH に載らない。** 使うコマンドと同じ呼び出しの頭で、レジストリから読み直す。

  ```powershell
  $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
  ```

  User の PATH に追記するときは、User の値だけに追加する。読み直した `$env:Path` をそのまま User に書き込むと、Machine の分が重なって膨らむ。
- **yazi を入れたなら、Git for Windows に付いてくる `file.exe` を使わせる。** 環境変数 `YAZI_FILE_ONE` にその場所（既定では `C:\Program Files\Git\usr\bin\file.exe`）を入れる。
- **マシン全体へのインストールでは、UAC の確認画面が出る（確認してから）。** Claude Code からは押せない。ステップ0で「押せる人がいない」と答えられていたら、その項目は後回しにして記録する。管理者で入れるものは、一般ユーザーで入れるものと分けてまとめると、確認画面に答える回数が減る。
- **PowerShell のプロファイルで mise を読み込んでいるなら、新しい PowerShell で PATH が効いているか確認する。** `mise env --shell=pwsh` の出力は `${Env:PATH}=` の形なので、`$env:` で始まる行だけを検出する絞り込みでは PATH が足されない。
- **設定ファイルを symlink で展開するには、開発者モードか管理者権限が必要なはず（確認してから）。** Git Bash の `ln -s` は、`MSYS=winsymlinks:nativestrict` がないと symlink ではなくコピーを作成する（確認してから）。ステップ5の確認で symlink になっていなければ、これを疑う。
- **Windows PowerShell 5.1 の既定の実行ポリシーでは、`.ps1` をそのまま実行できない（確認してから）。** 管理者のスクリプトは、SKILL.md のルール9のとおり `-ExecutionPolicy Bypass -File` で、その実行だけ許す。プロファイルが読まれないときも実行ポリシーを確認する。PowerShell 7 の既定は RemoteSigned。
