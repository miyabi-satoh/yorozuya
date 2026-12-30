# 調査の手順（サブエージェント向け）

ディスクの掃除候補を測って、目録（catalog.md）と突き合わせ、表で返す。**読み取りだけ。** 削除・移動・書き込み・prune 系のコマンド・他のセッションの操作はしない。

## 1. 目録の行を探す

catalog.md の行ごとに（依頼で任された行が絞られていれば、その行だけ）、「場所の引き方」でこの環境にあるかを調べ、あればサイズを測る。サイズは消し方の対象になる部分だけ測る（Playwright ならブラウザーのフォルダー）。

- ビルド成果物（`target/` や `node_modules/` など）は、作業ディレクトリの中を名前で探す（Windows では `Get-ChildItem -Recurse` が遅いので、.NET の `EnumerateDirectories` で名前を探す）。Rust の出力先は設定で名前と場所が変わるので、名前でなく catalog.md「Rust の出力先」の手順で探す。そのプロジェクトを基準に `git -C <プロジェクト> check-ignore -q <path>` で無視対象かを確認する（0 は無視対象、1 は無視対象でない、128 はエラー。git 管理外のほか、別のリポジトリのパスを渡しても出るので、メッセージで理由を見る）。
- 使い終わった worktree とブランチは、作業ディレクトリの中の clone ごとに catalog.md の条件で調べる。容量が小さくても（ブランチだけでも）挙げる。PR の記録を読めなければ、読めなかったことを添えて「参考」に置く。条件のどれかを満たさないものは、満たさない条件を添えて「参考」に置く（PR のないブランチは、作業中か試作なので挙げない）。
- ビルド成果物は、catalog.md「一時的なビルドの見分け方」で、一時的なビルドと日々のビルドに分ける。
- 依頼で渡された「セッションの動いているプロジェクト」の中にあるものは「持ち主に依頼する」に置く。どのセッションが実行中かは、渡された一覧だけで判断する（サブエージェントからは調べられないことがある）。
- それ以外で目録の条件を満たさないもの（無視対象でない、git 管理外など）は、満たさない条件を添えて「参考」に置く。

## 2. 目録にない大きいものを探す

測る場所の直下のフォルダーと、1GB 以上の単独のファイル（仮想ディスクなど）を測り、目録に当たらないものを大きい順に「参考」に置く。正体が分かれば一言添える。1GB 以上のフォルダーの中は、目録に当たる場所が隠れていないか1段だけ降りて見る（任されていない目録の行に当たったら載せない）。

同じ内容のファイルが何か所にもありそうなら（写真・動画・ダウンロードのコピーなど）、`fclones` が入っていれば `fclones group <場所>` で同じ内容の組を探し、組ごとの大きさを「参考」に添える。どれを残すかは利用者が決めるので、消せるには入れない。

測るのは依頼で渡された場所だけ。渡された場所がドライブのルートでなければ、ディスク全体やシステムの領域は測らない。

## 測り方

どちらも1回の走査でフォルダーの合計と大きいファイルの一覧を出す。数字は目安で、読めない場所は数えられない。

- **macOS で測らない場所:** 依頼に「許可のダイアログが出てもよい」と書かれていなければ、次は測らない（親のフォルダーを測るときも除く）。読むだけで、書類やほかのアプリのデータへのアクセスの許可を求めるダイアログが出て、答えるまで止まるため。測らなかった場所は結果に書く。
  - ホームの `Desktop`・`Documents`・`Downloads`・`Pictures`・`Music`・`Movies`
  - `~/Library` の `Containers`・`Group Containers`・`Mobile Documents`・`CloudStorage`・`Mail`・`Messages`・`Safari`・`Calendars`・`Application Support/AddressBook`
  - `/Volumes` の下（ネットワークと外付けのボリューム）
  - ホームと `~/Library` は分けて測る。下のフォルダーの `find` の `-mindepth 1 -maxdepth 1` の後ろに、ホームなら `! -name Library ! -name Documents …`、`~/Library` なら `! -name Containers …` のように、除く名前をすべて並べる。`-name` が除けるのは直下の名前だけなので、`~/Library` では `Application Support` も除き、同じ形で `! -name AddressBook` を付けて測る。大きいファイルの `find` は、`\( -path ~/Documents -o -path ~/Library/Containers \) -prune -o` のように、除く場所を先に置く。
- **macOS / Linux:**
  - フォルダー: `find <dir> -mindepth 1 -maxdepth 1 -exec du -sh -x {} + 2>/dev/null | sort -rh | head -20`（ドットで始まるものも含む）
  - 大きいファイル: `find <dir> -xdev -type f -size +1G -exec ls -lh {} + 2>/dev/null`
- **Windows:** Git Bash の `du` や `Get-ChildItem -Recurse` は遅すぎて使えない。PowerShell 7 で .NET の列挙を使う。

  ```powershell
  $dir  = '<dir>'
  $skip = [System.IO.FileAttributes]::ReparsePoint
  $o = [System.IO.EnumerationOptions]@{ RecurseSubdirectories = $true; IgnoreInaccessible = $true; AttributesToSkip = $skip }
  $big = [System.Collections.Generic.List[object]]::new()
  $rows = @(foreach ($d in Get-ChildItem $dir -Directory -Force -ErrorAction SilentlyContinue | Where-Object { -not ($_.Attributes -band $skip) }) {
    $sum = 0L
    foreach ($f in $d.EnumerateFiles('*', $o)) { $sum += $f.Length; if ($f.Length -ge 1GB) { $big.Add($f) } }
    [pscustomobject]@{ GB = [math]::Round($sum / 1GB, 2); Path = $d.FullName }
  })
  $top = @(Get-ChildItem $dir -File -Force -ErrorAction SilentlyContinue)
  $top | Where-Object Length -ge 1GB | ForEach-Object { $big.Add($_) }
  $rows += [pscustomobject]@{ GB = [math]::Round((($top | Measure-Object Length -Sum).Sum) / 1GB, 2); Path = "$dir（直下のファイル）" }
  $rows | Sort-Object GB -Descending | Select-Object -First 20 | Format-Table -AutoSize
  $big  | Sort-Object Length -Descending | Select-Object @{ n = 'GB'; e = { [math]::Round($_.Length / 1GB, 2) } }, FullName | Format-Table -AutoSize
  ```

  `AttributesToSkip` の既定は Hidden と System で、指定しないと AppData が丸ごと抜ける。リパースポイントを飛ばすので、OneDrive や Dropbox のフォルダーは数えられないことがある。PowerShell 7 がなければ、測れなかったこととして返す。

## 返す

区分（消せる / 持ち主に依頼する / 参考）ごとの表を返す。「消せる」は、catalog.md の冒頭の3つの順に分け、その中をサイズの大きい順に並べる。「消せる」の行にはパス・サイズ・消し方・失うもの（目録のとおり）を載せる。測れなかった場所があれば理由を添える。測った生の出力は返さない。
