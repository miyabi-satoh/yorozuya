#Requires -Version 7
# Windows の確認の VM を作り、VM の鍵 (../vm-lock.cjs) を取って起動する。vm-checks の SKILL.md「流し手」・README.md
#   vm.ps1 run <VM> -GuestScript <ps1> [-Out <dir>] [-Files <path[]>] [-AdminScript <ps1>] [-Interactive] [-Staging | -Variant <名前>] [-Minutes 60] [-Wait 60] [-Boot 5] [-GuestArgs <string[]>]
#     -Minutes は、起動・終わりの 3 分（結果の持ち帰りと VM の停止）を含むこの回の全体の長さ（鍵の長さ）で 5 以上。-GuestArgs は残りの引数をすべて GuestScript へ渡すので最後に書く
#   vm.ps1 create <VM> [-Replace] [-Wait 60]
#   vm.ps1 start <VM> [-Minutes 240] [-Wait 60]
#   vm.ps1 setup <VM> [-Minutes 240] [-Wait 60] [-Boot 10]
#   vm.ps1 stage <VM> [-Minutes 60] [-Wait 60] [-Boot 10]
#   vm.ps1 variant <VM> <名前> [-Minutes 60] [-Wait 60] [-Boot 10]
#   vm.ps1 screenshot <VM> <file.png>
#   vm.ps1 status
# run はチェックポイントへ戻して起動し、ファイルを VM の C:\vm-checks に入れて GuestScript を実行し、結果を -Out に持ち帰って VM を切る。
# -Staging は、stage が作る撮影用のチェックポイントから、コンソールの窓を出さずに Interactive で実行する (vm-checks の capture.md)。
# -Variant は、variant が設定の variants の手順 (manualStep) をきれいな状態に足して作る、別のチェックポイントから実行する。
# 終了コードは GuestScript のもの。流し手の失敗は 1、引数の誤りは 2、鍵の待ちを過ぎたときは 3
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
# VM の名前の形 (vm-lock.cjs の VM_NAME と同じ)
$VmNamePattern = '^[A-Za-z0-9][A-Za-z0-9._-]*$'
$VmLock = Join-Path $PSScriptRoot '../vm-lock.cjs'

function Read-VmChecksConfig {
    $path = if ($env:VM_CHECKS_CONFIG) { $env:VM_CHECKS_CONFIG } else { Join-Path $env:USERPROFILE '.claude\vm-checks.json' }
    if (-not (Test-Path -LiteralPath $path)) { throw "設定がありません: $path" }
    Get-Content -Raw -LiteralPath $path | ConvertFrom-Json -AsHashtable
}
# account のファイルの user: と password: の行を読む。ファイルがあるかは呼ぶ側が確かめる
function Read-VmAccount([string]$Account) {
    $lines = Get-Content -LiteralPath $Account
    $userLine = $lines | Where-Object { $_ -match '^user:\s*(.+)$' } | Select-Object -First 1
    $passwordLine = $lines | Where-Object { $_ -match '^password:\s*(.+)$' } | Select-Object -First 1
    if (-not $userLine -or -not $passwordLine) { throw 'アカウントの user または password がありません' }
    $user = ($userLine -replace '^user:\s*','').Trim(); $password = ($passwordLine -replace '^password:\s*','').Trim()
    [pscustomobject]@{ User = $user; Password = $password; Credential = [pscredential]::new($user, (ConvertTo-SecureString $password -AsPlainText -Force)) }
}
# VM の鍵を取る。待っても番が来なければ 3、鍵を扱えなければ 1 で終わる
function Enter-VmLock([string]$Name, $Minutes, $Wait, [string]$What) {
    $answer = & node $VmLock acquire --vm $Name --pid $PID --kind hyperv --minutes $Minutes --wait $Wait --what $What
    if ($LASTEXITCODE -eq 3) { [Console]::Error.WriteLine('待っても番が来ませんでした'); exit 3 }
    if ($LASTEXITCODE -ne 0) { exit 1 }
    # 重い処理の列の番号。ホストで流す重い処理が、この VM の後ろに並ばないように
    $ticket = ($answer | Select-Object -Last 1 | ConvertFrom-Json).ticket
    if ($ticket) { $env:HEAVY_QUEUE_ID = $ticket }
}
# 止まった VM の鍵だけを外す (動いている VM の枠を空けないため)
function Exit-VmLock([bool]$Off) {
    if ($Off) { & node $VmLock release --pid $PID | Out-Null } else { Write-Warning 'VM が停止していないため鍵を残します' }
}
# 鍵を失ったと分かったときだけ偽。確かめられなければ（node の失敗など）、持っているとみなす。
function Test-VmLockHeld {
    $held = "$(& node $VmLock holds --pid $PID 2>$null)"
    if ($held -notmatch '"holds":(true|false)') { Write-Warning 'VM の鍵を持っているか確かめられないので、持っているとみなします' }
    return $held -notmatch '"holds":false'
}
function Assert-VmLockHeld([string]$Lost) {
    if (-not (Test-VmLockHeld)) { throw "見込みの時間を過ぎて、VM の鍵がほかの流し手に移ったので、$Lost" }
}
# 相対パスは、PowerShell の今のフォルダーから見る (.NET の GetFullPath だけだと、PowerShell を起動したときのフォルダーになる)
function Get-FullPath([string]$Path) { [IO.Path]::GetFullPath($Path, (Get-Location -PSProvider FileSystem).ProviderPath) }

function Get-VmState([string]$Name) {
    (Get-VM -Name $Name -ErrorAction Stop).State.ToString()
}
function Test-VmExists([string]$Name) { [bool](Get-VM -Name $Name -ErrorAction SilentlyContinue) }
function Test-VmCheckpoint([string]$Name, [string]$Checkpoint) { [bool](Get-VMCheckpoint -VMName $Name -Name $Checkpoint -ErrorAction SilentlyContinue) }
function Assert-CleanCheckpoint([string]$Name, [string]$Checkpoint) {
    if (-not (Test-VmCheckpoint $Name $Checkpoint)) { throw "チェックポイントがありません: $Checkpoint（先に vm.ps1 setup $Name を実行してください）" }
}
# きれいな状態のチェックポイントの名前
function Get-CleanCheckpointName($Vm) { if ($Vm.checkpoint) { $Vm.checkpoint } else { 'clean' } }
# ホストの一時フォルダーを作り、そのパスを返す
function New-TempFolder {
    $path = Join-Path $env:TEMP ('vm-checks-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory $path | Out-Null
    return $path
}
# powershell.exe の -EncodedCommand に渡す形
function ConvertTo-EncodedCommand([string]$Text) { [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($Text)) }
# GuestScript の出力 (Invoke-GuestRun が VM に残したもの) を読む
function Read-GuestOutput($Session) { Invoke-Command -Session $Session { Get-Content -Raw -LiteralPath 'C:\vm-checks\output.txt' -Encoding UTF8 -ErrorAction SilentlyContinue } }
function Close-GuestSession($Session) { Remove-PSSession $Session -ErrorAction SilentlyContinue }
function New-ConfiguredVm($Name, $Root, $Iso, $DiskGB, $Tpm, $Replace) {
    $folder = Join-Path $Root $Name
    if (Test-VmExists $Name) {
        if (-not $Replace) { throw "VM が既にあります: $Name" }
        Stop-VmHard $Name
        Get-VMCheckpoint -VMName $Name | Remove-VMCheckpoint
        Remove-VM -Name $Name -Force
        if (Test-Path -LiteralPath $folder) { Remove-Item -LiteralPath $folder -Recurse -Force }
    }
    New-Item -ItemType Directory -Force $folder | Out-Null
    New-VM -Name $Name -Generation 2 -MemoryStartupBytes 4GB -NewVHDPath (Join-Path $folder "$Name.vhdx") -NewVHDSizeBytes ([int64]$DiskGB * 1GB) -SwitchName 'Default Switch' -Path $Root | Out-Null
    Set-VM -Name $Name -ProcessorCount 2 -StaticMemory -AutomaticCheckpointsEnabled $false -CheckpointType Standard
    Set-VMFirmware -VMName $Name -EnableSecureBoot On -SecureBootTemplate MicrosoftWindows
    if ($Tpm) { Set-VMKeyProtector -VMName $Name -NewLocalKeyProtector; Enable-VMTPM -VMName $Name }
    $dvd = Add-VMDvdDrive -VMName $Name -Path $Iso -Passthru
    Set-VMFirmware -VMName $Name -FirstBootDevice $dvd
}
function Start-VmConsole($Name) {
    Write-Host 'vmconnect の窓はホストの入力を使います（呼ぶ側が input-takeover の鍵を取ってください）。変更は VM に残ります'
    Start-VmIfOff $Name
    $first = (Get-VMFirmware -VMName $Name).BootOrder | Select-Object -First 1
    if ($first.BootType -eq 'Drive' -and $first.Device -and $first.Device.Path -match '\.iso$') {
        $vm = Get-CimInstance -Namespace root\virtualization\v2 -ClassName Msvm_ComputerSystem -Filter "ElementName='$Name'"
        $keyboard = Get-CimAssociatedInstance -InputObject $vm -ResultClassName Msvm_Keyboard
        # FIX: Gen2 の DVD 起動にはキー入力が必要。
        for ($i = 0; $i -lt 30; $i++) { Invoke-CimMethod -InputObject $keyboard -MethodName TypeKey -Arguments @{ keyCode = [uint16]13 } | Out-Null; Start-Sleep -Seconds 1 }
    }
    Wait-VmWindow $Name
    Assert-VmLockHeld 'VM は止めません'
    $job = Start-Job -ScriptBlock { param($n) Stop-VM -Name $n -Force } -ArgumentList $Name
    try { if (-not (Wait-Job $job -Timeout 180)) { Stop-Job $job; Stop-VmHard $Name } else { Receive-Job $job } } finally { Remove-Job $job -Force }
}
function Set-UpGuest($Name, $Credential, $User, $Password, $Checkpoint, $Boot, $ManualStep, $StagingCheckpoint, [string[]]$Variants) {
    # 長い更新の後でダウンロードに失敗して止まらないよう、winget-cli のリリースを先に落とす
    $winget = Save-WingetRelease
    try {
        # 作り直したきれいな状態に、前の回の確認の跡を入れないよう、チェックポイントがあればそこから始める
        if (Test-VmCheckpoint $Name $Checkpoint) { Stop-VmHard $Name; Restore-VmClean $Name $Checkpoint }
        # インストールは済んでいるので、ISO を外してディスクから起動する。更新の再起動で DVD から起動しないように、最初に行う
        Clear-VmMedia $Name
        Start-VmIfOff $Name
        Update-Guest $Name $Credential $Boot
        $session = Install-GuestBase $Name $Credential $User $Password $Boot
        try { Update-GuestWinget $session $Name $User $Boot $winget; Set-GuestJapanese $session $Name $User } finally { Close-GuestSession $session }
        if ($ManualStep) {
            Write-Host "VM の窓で次を行い、窓を閉じてください（閉じるとチェックポイントを取ります）: $ManualStep"
            Wait-VmWindow $Name
        }
        Start-Sleep -Seconds 30
        Save-CleanCheckpoint $Name $Checkpoint
        # 撮影用と variants の状態は前のきれいな状態から作ったものなので、残すと古い Windows で流すことになる
        Remove-DerivedCheckpoint $Name $StagingCheckpoint "vm.ps1 stage $Name"
        foreach ($v in $Variants) { Remove-DerivedCheckpoint $Name $v "vm.ps1 variant $Name $v" }
    } finally { Remove-Item -LiteralPath $winget.Dir -Recurse -Force -ErrorAction SilentlyContinue }
}
function Remove-DerivedCheckpoint([string]$Name, [string]$Checkpoint, [string]$Rebuild) {
    # きれいな状態はもう新しくなっているので、消せなくても setup は失敗にしない
    $old = @(Get-VMCheckpoint -VMName $Name -Name $Checkpoint -ErrorAction SilentlyContinue)
    if (-not $old) { return }
    try { $old | Remove-VMCheckpoint -ErrorAction Stop; Write-Host "チェックポイント $Checkpoint を消しました。使うなら、$Rebuild で作り直してください" }
    catch { Write-Warning "チェックポイント $Checkpoint を消せませんでした。古いきれいな状態から作ったものなので、消してから $Rebuild で作り直してください: $($_.Exception.Message)" }
}
function Get-VariantConfig($Vm, [string]$Checkpoint, [string]$StagingCheckpoint) {
    # variants の名前は、そのままチェックポイントの名前になる
    # Hyper-V のチェックポイントの名前は大文字と小文字を区別しないので、名前どうしは区別せずに比べる
    $variants = if ($null -eq $Vm.variants) { @{} } else { $Vm.variants }
    if ($variants -isnot [Collections.IDictionary]) { throw 'variants は、名前から設定への対応 (JSON のオブジェクト) にしてください' }
    $seen = @($Checkpoint, $StagingCheckpoint)
    foreach ($v in @($variants.Keys)) {
        if ($v -notmatch $VmNamePattern -or $v -in $seen) { throw "variants の名前 $v は使えません（英数字と . _ - で、きれいな状態・撮影用のチェックポイントと別の名前にしてください）" }
        if (-not $variants[$v] -or -not $variants[$v].manualStep) { throw "variants.$v に manualStep がありません" }
        $seen += $v
    }
    return $variants
}
function Set-UpVariant($Name, $Credential, $Checkpoint, [string]$Variant, [string]$ManualStep, $Boot) {
    # きれいな状態に、ユーザーが VM の窓で行う手順だけを足して、別のチェックポイントにする
    Stop-VmHard $Name; Restore-VmClean $Name $Checkpoint; Start-VmIfOff $Name
    # デスクトップが使えるようになってから窓を開く
    Close-GuestSession (Open-GuestSession $Name $Credential (Get-Date).AddMinutes($Boot))
    Write-Host "VM の窓で次を行い、窓を閉じてください（閉じるとチェックポイント $Variant を取ります）: $ManualStep"
    Wait-VmWindow $Name
    Start-Sleep -Seconds 30
    Save-CleanCheckpoint $Name $Variant
}
function Get-StagingConfig($Vm) {
    # 撮影用の状態の既定。論理の 1920x1080 を 200% で描く (vm-checks の capture.md「見た目」)
    $s = if ($Vm.staging) { $Vm.staging } else { @{} }
    $c = [pscustomobject]@{
        Checkpoint = if ($s.checkpoint) { $s.checkpoint } else { 'staging' }
        Width = if ($s.width) { [int]$s.width } else { 3840 }
        Height = if ($s.height) { [int]$s.height } else { 2160 }
        Scale = if ($s.scale) { [int]$s.scale } else { 200 }
    }
    return $c
}
function Stop-GuestCleanly([string]$Name, [pscredential]$Credential, [double]$Boot) {
    # FIX: メモリーの状態を捨てるのは電源を切るのと同じで、まだディスクに書かれていない設定が消える
    # (win11-26h2 のきれいな状態で、setup の手順で切った Smart App Control が、捨てて起動するとオンに戻った)。
    # メモリーから再開して、中から正しくシャットダウンする
    # FIX: Restore-VMCheckpoint の直後の数秒は、メモリーを残したチェックポイントでも State が Off と出る。Saved に変わるのを待ってから再開する
    for ($i = 0; $i -lt 15 -and (Get-VmState $Name) -eq 'Off'; $i++) { Start-Sleep -Seconds 1 }
    Start-VmIfOff $Name
    Close-GuestSession (Open-GuestSession $Name $Credential (Get-Date).AddMinutes($Boot))
    Assert-VmLockHeld 'ここで止めます'
    Stop-VM -Name $Name -Force
    for ($i = 0; $i -lt 180 -and (Get-VmState $Name) -ne 'Off'; $i++) { Start-Sleep -Seconds 1 }
    # 動いている VM の解像度は変えないので、Off にならなければ止める
    $state = Get-VmState $Name
    if ($state -ne 'Off') { throw "VM $Name が Off になりません（$state）" }
}
function Set-VmDisplay([string]$Name, [int]$Width, [int]$Height) {
    Set-VMVideo -VMName $Name -ResolutionType Single -HorizontalResolution $Width -VerticalResolution $Height
}
function Set-GuestStagingPolicy($Session) {
    # HKLM のポリシー (管理者が要るので PowerShell Direct のセッションで書く)。ユーザーの設定は staging-look.ps1
    Invoke-Command -Session $Session {
        function Set-Policy($key, $name, $value) {
            try { if (-not (Test-Path $key)) { New-Item $key -Force -ErrorAction Stop | Out-Null }; Set-ItemProperty $key $name $value -Type DWord -ErrorAction Stop }
            # FIX: Windows 11 は起動の途中にウィジェットの Dsh のキーを管理者でも書けない権限で作る。書けない所は飛ばし、見た目は staging-check.ps1 と撮った画面で見る
            catch { "撮影用のポリシーを飛ばしました: $key\$name（$($_.Exception.Message)）" }
        }
        Set-Policy 'HKLM:\SOFTWARE\Policies\Microsoft\Dsh' AllowNewsAndInterests 0
        Set-Policy 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\Windows Feeds' EnableFeeds 0
        Set-Policy 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\Windows Chat' ChatIcon 3
        Set-Policy 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\OneDrive' DisableFileSyncNGSC 1
        Set-Policy 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\CloudContent' DisableWindowsConsumerFeatures 1
    } | Out-Host
}
function Set-UpStaging($Name, $Credential, $User, $Checkpoint, $Staging, $Boot) {
    # ADR: 解像度は VM の設定で、チェックポイントに入る。きれいな状態は 1920x1200 の既定のまま残し、撮影用は別のチェックポイントにする
    Stop-VmHard $Name; Restore-VmClean $Name $Checkpoint
    # メモリーごと残した状態からは解像度を変えられないので、一度シャットダウンして冷えた状態から起動する (自動のログインで入り直す)
    Stop-GuestCleanly $Name $Credential $Boot
    Set-VmDisplay $Name $Staging.Width $Staging.Height
    Start-VmIfOff $Name
    $session = Open-GuestSession $Name $Credential (Get-Date).AddMinutes($Boot)
    try {
        Set-GuestStagingPolicy $session
        $look = Join-Path $PSScriptRoot 'staging-look.ps1'
        $code = Invoke-GuestRun $session $Name $User $look '' @() @("$($Staging.Scale)") $true (Get-Date).AddMinutes(10) (Get-Date).AddMinutes($Boot)
        # 書けずに飛ばした設定も出す (撮った画面で見る所の手がかり)
        $output = Read-GuestOutput $session
        Write-Host $output
        if ($code -ne 0) { throw '撮影用の見た目を設定できません' }
        # 倍率とタスクバーはサインインし直すと効く
        $session = Restart-Guest $session $Name $Credential
        $check = Join-Path $PSScriptRoot 'staging-check.ps1'
        $code = Invoke-GuestRun $session $Name $User $check '' @() @("$($Staging.Width)", "$($Staging.Height)", "$($Staging.Scale)") $true (Get-Date).AddMinutes(10) (Get-Date).AddMinutes($Boot)
        $output = Read-GuestOutput $session
        Invoke-Command -Session $session { Remove-Item -LiteralPath 'C:\vm-checks' -Recurse -Force -ErrorAction SilentlyContinue }
        Write-Host $output
        if ($code -ne 0) { throw '撮影用の見た目が効いていません' }
    } finally { Close-GuestSession $session }
    # 初めてのサインインの後の動き (通知領域・ストアの更新の知らせ) が落ち着くのを待つ
    Start-Sleep -Seconds 30
    Save-CleanCheckpoint $Name $Staging.Checkpoint
}
function Clear-VmMedia([string]$Name) {
    # ADR: チェックポイントはそのときの DVD の中身を覚え、戻すときにそのファイルが無いと失敗する (0xC03A0014)。
    # ホストのファイルに頼らないよう、ディスクから起動する形にして ISO を外す
    $disk = Get-VMHardDiskDrive -VMName $Name | Select-Object -First 1
    if ($disk) { Set-VMFirmware -VMName $Name -FirstBootDevice $disk }
    foreach ($dvd in @(Get-VMDvdDrive -VMName $Name)) {
        if ($dvd.Path) { Set-VMDvdDrive -VMName $Name -ControllerNumber $dvd.ControllerNumber -ControllerLocation $dvd.ControllerLocation -Path $null }
    }
    # FIX: 外した直後の Get-VMDvdDrive は、まだ前の Path を返すことがある。少し待って見直す
    $left = @()
    for ($i = 0; $i -lt 10; $i++) { $left = @(Get-VMDvdDrive -VMName $Name | Where-Object { $_.Path }); if (-not $left.Count) { break }; Start-Sleep -Seconds 2 }
    if ($left.Count) { throw "VM $Name の DVD ドライブから ISO を外せませんでした: $($left.Path -join ', ')" }
}
function Restart-Guest($Session, [string]$Name, [pscredential]$Credential) {
    # FIX: 強制電源断では書いた直後のレジストリが残らないため、中から再起動する。
    # 再起動で PowerShell Direct の接続が切れ、「Hyper-V ソケット ターゲット プロセスが終了しました」が出ることがある。再起動は進むので無視する
    $bootTime = { (Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToString('o') }
    $booted = Invoke-Command -Session $Session $bootTime
    try { Invoke-Command -Session $Session { Restart-Computer -Force } -ErrorAction Stop } catch { Write-Host "再起動の接続の切れを無視しました: $($_.Exception.Message)" }
    Close-GuestSession $Session
    # 再起動の直後は、落ちる途中の OS にまだつながる。起動の時刻が変わるまで、つなぎ直して待つ (更新の適用で長くかかる)
    $deadline = (Get-Date).AddMinutes(30)
    do {
        Start-Sleep -Seconds 10
        $session = Open-GuestSession $Name $Credential $deadline
        $now = try { Invoke-Command -Session $session $bootTime -ErrorAction Stop } catch { $booted }
        if ($now -eq $booted) { Close-GuestSession $session; $session = $null }
    } until ($session -or (Get-Date) -gt $deadline)
    if (-not $session) { throw "VM $Name が再起動しませんでした" }
    return $session
}
function Update-Guest([string]$Name, [pscredential]$Credential, [double]$Boot) {
    # ADR: ISO のままの Windows 10 では PowerShell 7.7 が起動しない (CET に対応した更新が要る)。作り直すたびに更新を当て切ってから入れる。
    # PowerShell Direct のセッションからは Windows Update を使えないため、SYSTEM のタスクで流す
    $inner = @'
$r = @{ count = 0; reboot = $false; error = $null; titles = @() }
try {
    $s = New-Object -ComObject Microsoft.Update.Session
    $found = $s.CreateUpdateSearcher().Search("IsInstalled=0 and Type='Software' and IsHidden=0").Updates
    $c = New-Object -ComObject Microsoft.Update.UpdateColl
    foreach ($u in $found) { if ($u.InstallationBehavior.CanRequestUserInput) { continue }; if (-not $u.EulaAccepted) { $u.AcceptEula() }; [void]$c.Add($u); $r.titles += $u.Title }
    $r.count = $c.Count
    if ($c.Count) {
        $d = $s.CreateUpdateDownloader(); $d.Updates = $c; [void]$d.Download()
        $i = $s.CreateUpdateInstaller(); $i.Updates = $c; $res = $i.Install(); $r.reboot = [bool]$res.RebootRequired
    }
} catch { $r.error = "$_" }
$r | ConvertTo-Json | Set-Content -Encoding utf8 'C:\Windows\Temp\vm-checks-wu.json'
'@
    $encoded = ConvertTo-EncodedCommand $inner
    $session = Open-GuestSession $Name $Credential (Get-Date).AddMinutes($Boot)
    try {
        $previous = $null
        for ($round = 1; $round -le 8; $round++) {
            Invoke-Command -Session $session -ArgumentList $encoded {
                param($enc)
                Remove-Item 'C:\Windows\Temp\vm-checks-wu.json' -ErrorAction SilentlyContinue
                $action = New-ScheduledTaskAction -Execute powershell.exe -Argument "-NoProfile -ExecutionPolicy Bypass -EncodedCommand $enc"
                # バッテリーの間も始め、切り替わっても止めない（理由は Invoke-GuestRun のタスクと同じ）
                $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
                Register-ScheduledTask -TaskName vm-checks-wu -Action $action -Settings $settings -User SYSTEM -RunLevel Highest -Force | Out-Null
                Start-ScheduledTask -TaskName vm-checks-wu
            }
            $deadline = (Get-Date).AddMinutes(120)
            do { Start-Sleep -Seconds 20; $state = Invoke-Command -Session $session { (Get-ScheduledTask -TaskName vm-checks-wu).State.ToString() } } while ($state -eq 'Running' -and (Get-Date) -lt $deadline)
            if ($state -eq 'Running') { throw 'Windows Update が 120 分で終わりませんでした (VM の中のタスク vm-checks-wu は動いたままです)' }
            $result = Invoke-Command -Session $session {
                Unregister-ScheduledTask -TaskName vm-checks-wu -Confirm:$false
                if (Test-Path 'C:\Windows\Temp\vm-checks-wu.json') { Get-Content -Raw 'C:\Windows\Temp\vm-checks-wu.json' | ConvertFrom-Json }
            }
            if (-not $result) { throw 'Windows Update のタスクが結果を残さずに終わりました' }
            if ($result.error) { throw "Windows Update に失敗しました: $($result.error)" }
            Write-Host "Windows Update ($round 回目): $($result.count) 件 $($result.titles -join ' / ')"
            if ($result.count -eq 0) { return }
            $titles = $result.titles -join "`n"
            # 入らない更新が毎回同じに出るときは、繰り返さずに進む
            if ($titles -eq $previous -and -not $result.reboot) { Write-Warning "入らない更新を残して進みます: $($result.titles -join ' / ')"; return }
            $previous = $titles
            if ($result.reboot) { $session = Restart-Guest $session $Name $Credential }
        }
        throw 'Windows Update が 8 回で終わりませんでした'
    } finally { Close-GuestSession $session }
}
function Install-GuestBase([string]$Name, [pscredential]$Credential, [string]$User, [string]$Password, [double]$Boot) {
    $session = Open-GuestSession $Name $Credential (Get-Date).AddMinutes($Boot)
    $temp = $null
    try {
        $installed = Invoke-Command -Session $session { Test-Path "$env:ProgramFiles\PowerShell\7\pwsh.exe" }
        if (-not $installed) {
            $temp = New-TempFolder
            & gh release download -R PowerShell/PowerShell -p 'PowerShell-*-win-x64.zip' -D $temp | Out-Host
            if ($LASTEXITCODE -ne 0) { throw 'PowerShell のダウンロードに失敗しました' }
            $zip = Get-ChildItem $temp -Filter 'PowerShell-*-win-x64.zip' | Select-Object -First 1
            if (-not $zip) { throw 'PowerShell の zip がありません' }
            Copy-Item -ToSession $session -LiteralPath $zip.FullName -Destination 'C:\Windows\Temp\vm-checks-pwsh.zip'
            Invoke-Command -Session $session { Expand-Archive -LiteralPath 'C:\Windows\Temp\vm-checks-pwsh.zip' -DestinationPath "$env:ProgramFiles\PowerShell\7" -Force; Remove-Item 'C:\Windows\Temp\vm-checks-pwsh.zip' }
        }
        Invoke-Command -Session $session -ArgumentList $User, $Password {
            param($user, $password)
            & "$env:ProgramFiles\PowerShell\7\pwsh.exe" -NoProfile -Command '$PSVersionTable.PSVersion.ToString()'
            if ($LASTEXITCODE -ne 0) { throw 'VM の中で PowerShell 7 が起動しません' }
            # FIX: PIN のパスワードなしサインインは自動ログオンの設定を消す。
            Set-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\PasswordLess\Device' DevicePasswordLessBuildVersion 0 -Type DWord
            $key = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon'
            Set-ItemProperty $key AutoAdminLogon '1'; Set-ItemProperty $key DefaultUserName $user; Set-ItemProperty $key DefaultPassword $password; Set-ItemProperty $key DefaultDomainName $env:COMPUTERNAME
            powercfg /change monitor-timeout-ac 0; powercfg /change standby-timeout-ac 0; powercfg /change hibernate-timeout-ac 0
            $key = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\Personalization'; New-Item -Force $key | Out-Null; Set-ItemProperty $key NoLockScreen 1 -Type DWord
            $key = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\Control Panel\Desktop'; New-Item -Force $key | Out-Null; Set-ItemProperty $key ScreenSaveActive '0'
            $key = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU'; New-Item -Force $key | Out-Null; Set-ItemProperty $key NoAutoUpdate 1 -Type DWord
        } | Out-Host
        $session = Restart-Guest $session $Name $Credential
        return $session
    } catch { Close-GuestSession $session; throw } finally { if ($temp -and (Test-Path $temp)) { Remove-Item -LiteralPath $temp -Recurse -Force } }
}
function Save-WingetRelease {
    # FIX: 評価版のイメージの App Installer（winget）は古く、Microsoft Store の接続先の証明書の固定が今の証明書と合わずに、
    # `-s msstore` が 0x8a15005e で断られる。Windows Update では Store のアプリは新しくならないので、winget-cli の最新のリリースの
    # App Installer と依存を入れる（Windows Sandbox に winget を入れる Microsoft の手順と同じ形）
    if (-not (Get-Command gh -ErrorAction SilentlyContinue)) { throw 'setup には GitHub CLI（gh）が必要です' }
    $tag = (& gh release view -R microsoft/winget-cli --json tagName --jq .tagName | Out-String).Trim()
    if ($LASTEXITCODE -ne 0 -or -not $tag) { throw 'winget-cli の最新のリリースを引けません' }
    $dir = New-TempFolder
    & gh release download $tag -R microsoft/winget-cli -p 'Microsoft.DesktopAppInstaller_8wekyb3d8bbwe.msixbundle' -p 'DesktopAppInstaller_Dependencies.zip' -D $dir | Out-Host
    if ($LASTEXITCODE -ne 0) { Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue; throw "winget-cli $tag のダウンロードに失敗しました" }
    return [pscustomobject]@{ Tag = $tag; Dir = $dir }
}
function Update-GuestWinget($Session, [string]$Name, [string]$User, [double]$Boot, $Winget) {
    $tag = $Winget.Tag
    $temp = New-TempFolder
    try {
        # FIX: PowerShell Direct のセッション（ネットワークのログオン）の Add-AppxPackage は、入っている WindowsAppRuntime を依存と認めず
        # 0x80073CF3 で断り、winget の実行のエイリアスも動かない。ログオンしているユーザーのタスク（run -Interactive と同じ経路）で入れる
        $script = Join-Path $temp 'winget-guest.ps1'
        Set-Content -LiteralPath $script -Encoding utf8 -Value @'
param([string]$Tag)
$ErrorActionPreference = 'Stop'
# FIX: Windows 10 の PowerShell 7 では Appx モジュールが読み込めず（Operation is not supported on this platform）、
# -UseWindowsPowerShell で読み込むと -DependencyPath の配列が1つの文字列になる。Windows PowerShell で入れる
& powershell.exe -NoProfile -ExecutionPolicy Bypass -Command {
    param($files, $temp)
    $ErrorActionPreference = 'Stop'
    $deps = Join-Path $temp 'vm-checks-winget-deps'
    Expand-Archive -LiteralPath (Join-Path $files 'DesktopAppInstaller_Dependencies.zip') -DestinationPath $deps -Force
    try { Add-AppxPackage -Path (Join-Path $files 'Microsoft.DesktopAppInstaller_8wekyb3d8bbwe.msixbundle') -DependencyPath @(Get-ChildItem -LiteralPath (Join-Path $deps 'x64') -Filter *.appx | ForEach-Object FullName) -ForceApplicationShutdown }
    finally { Remove-Item -LiteralPath $deps -Recurse -Force }
} -args $env:VM_CHECKS_FILES, $env:TEMP
if ($LASTEXITCODE -ne 0) { throw "App Installer を入れられません（終了コード $LASTEXITCODE）" }
$version = (& winget --version | Out-String).Trim()
"winget: $version（最新のリリース: $Tag）"
if (-not $version -or [version]($version.TrimStart('v') -replace '-.*$', '') -lt [version]($Tag.TrimStart('v') -replace '-.*$', '')) { throw "winget が $Tag になっていません: $version" }
'@
        $files = @(Get-ChildItem $Winget.Dir | ForEach-Object FullName)
        try { $code = Invoke-GuestRun $Session $Name $User $script $null $files @($tag) $true (Get-Date).AddMinutes(20) (Get-Date).AddMinutes($Boot) }
        # 後片付けの失敗で、Invoke-GuestRun の失敗の理由を隠さない
        finally { try { Invoke-Command -Session $Session { Get-Content -LiteralPath 'C:\vm-checks\output.txt' -Encoding UTF8 -ErrorAction SilentlyContinue; Remove-Item -LiteralPath 'C:\vm-checks' -Recurse -Force -ErrorAction SilentlyContinue } | Out-Host } catch { Write-Warning "VM の中の出力を読めません: $($_.Exception.Message)" } }
        if ($code -ne 0) { throw "winget を新しくできません（終了コード $code）" }
    } finally { Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue }
}
function Set-GuestJapanese($Session, [string]$Name, [string]$User) {
    # ADR: IME の確認が日本語の入力言語を前提とするため、日本語だけにする。
    $inner = @'
$tip = '0411:{03B5835F-F03C-411B-9CE2-AA23E1171E36}{A76C93D9-5523-4E90-AAFA-4DB112F9AC76}'
$l = New-WinUserLanguageList ja-JP; $l[0].InputMethodTips.Clear(); $l[0].InputMethodTips.Add($tip); Set-WinUserLanguageList $l -Force; Set-WinDefaultInputMethodOverride -InputTip $tip
$l = Get-WinUserLanguageList; $tags = @($l | ForEach-Object { $_.LanguageTag }); $tips = @($l | ForEach-Object { $_.InputMethodTips })
"languages: $($tags -join ', ') / tips: $($tips -join ', ')"
if ($tags.Count -ne 1 -or $tags[0] -notin 'ja', 'ja-JP' -or $tips.Count -ne 1 -or $tips[0] -ne $tip) { exit 1 }
exit 0
'@
    # FIX: Windows 10 の PowerShell 7 では International モジュールの Get-WinUserLanguageList が「Cannot marshal 'parameter #2'」で失敗する。
    # VM の中の Windows PowerShell 5.1 で実行する
    $encoded = ConvertTo-EncodedCommand $inner
    $script = "powershell.exe -NoProfile -ExecutionPolicy Bypass -EncodedCommand $encoded; exit `$LASTEXITCODE"
    $file = Join-Path $env:TEMP ('vm-checks-ime-' + [guid]::NewGuid().ToString('N') + '.ps1')
    try {
        Set-Content -LiteralPath $file -Value $script -Encoding utf8
        $deadline = (Get-Date).AddMinutes(5)
        $code = Invoke-GuestRun $Session $Name $User $file '' @() @() $true $deadline $deadline
        if ($code -ne 0) {
            $output = Read-GuestOutput $Session
            throw "日本語入力の設定に失敗しました: $output"
        }
    } finally { if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file -Force } }
}
function Wait-VmWindow([string]$Name) {
    # ユーザーが VM の窓で行う手順 (設定の manualStep) のため。窓を閉じても VM は止めない
    $started = Get-Date
    Start-Process -FilePath vmconnect.exe -ArgumentList @('localhost', $Name) -Wait
    # 同じ VM の窓が既に開いていると、新しい vmconnect はすぐ終わる。開いている窓が閉じるまで待つ。VM の名前は、窓の題の途中（日本語）か頭（英語）にある
    if (((Get-Date) - $started).TotalSeconds -lt 15) {
        while (Get-Process vmconnect -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle -match "(^| )$([regex]::Escape($Name))( |`$)" }) { Start-Sleep -Seconds 5 }
    }
}
function Save-CleanCheckpoint([string]$Name, [string]$Checkpoint) {
    # 手作業が見込みの時間を過ぎると、鍵がほかの流し手に移り、VM にはその確認の跡がある
    Assert-VmLockHeld "チェックポイント $Checkpoint は取りません。前のものはそのまま残っています。手作業の時間を -Minutes に足して、やり直してください"
    Clear-VmMedia $Name
    # 新しいチェックポイントを取ってから古いものを消す (途中で失敗しても、きれいな状態が無くならないように)
    # 名前の付け替えの途中で失敗しても、どちらかが残り、名前から分かるようにする
    $new = Checkpoint-VM -Name $Name -SnapshotName "$Checkpoint (new)" -Passthru
    $old = @(Get-VMCheckpoint -VMName $Name -Name $Checkpoint -ErrorAction SilentlyContinue)
    foreach ($o in $old) { Rename-VMCheckpoint -VMCheckpoint $o -NewName "$Checkpoint (old)" }
    Rename-VMCheckpoint -VMCheckpoint $new -NewName $Checkpoint
    $old | Remove-VMCheckpoint
    Get-VMCheckpoint -VMName $Name | Select-Object Name, CreationTime | Out-Host
}

function Stop-VmHard([string]$Name) {
    $state = Get-VmState $Name
    # FIX: 保存した状態 (Saved) の VM は、電源を切る操作では Off にならない。保存した状態を消して Off にする
    if ($state -eq 'Saved') { Remove-VMSavedState -VMName $Name }
    elseif ($state -ne 'Off') { Stop-VM -Name $Name -TurnOff -Force -WarningAction SilentlyContinue }
}
function Restore-VmClean([string]$Name, [string]$Checkpoint) {
    Restore-VMCheckpoint -VMName $Name -Name $Checkpoint -Confirm:$false
}
function Start-VmIfOff([string]$Name) {
    if ((Get-VmState $Name) -ne 'Running') { Start-VM -Name $Name }
}
function Open-GuestSession([string]$Name, [pscredential]$Credential, [datetime]$Deadline) {
    do {
        # 長い手順や起動待ちの間に鍵を失っていれば、つなぐ先は次の流し手の VM になる
        Assert-VmLockHeld 'ここで止めます'
        $session = $null
        try {
            $session = New-PSSession -VMName $Name -Credential $Credential -ErrorAction Stop
            # FIX: 冷えた状態からの起動の途中は、つながっても実行が「許可されていない操作」で断られることがある。実行できるまでつなぎ直す
            Invoke-Command -Session $session { } -ErrorAction Stop | Out-Null
            return $session
        } catch {
            if ($session) { Close-GuestSession $session }
            if ((Get-Date) -ge $Deadline) { throw "PowerShell Direct に接続できません: $Name（最後のエラー: $($_.Exception.Message)）" }; Start-Sleep -Seconds 3
        }
    } while ($true)
}
function Copy-GuestResults($Session, [string]$Out) {
    foreach ($item in @('out','output.txt','admin-output.txt')) {
        if (Invoke-Command -Session $Session -ArgumentList $item { param($i) Test-Path -LiteralPath "C:\vm-checks\$i" }) {
            Invoke-SharedCopy { Copy-Item -FromSession $Session -LiteralPath "C:\vm-checks\$item" -Destination $Out -Recurse -Force }
        }
    }
}
function Copy-ToGuest($Session, [string]$Path, [string]$Destination, [switch]$Recurse) {
    Invoke-SharedCopy { Copy-Item -ToSession $Session -LiteralPath $Path -Destination $Destination -Recurse:$Recurse -Force }
}
function Invoke-SharedCopy([scriptblock]$Copy) {
    # FIX: 送ったばかり・撮ったばかりのファイルを別のプロセスが開いていると、Copy-Item は共有違反で失敗する (中身を書く所でも、後で時刻を書く所でも)。短い間隔で送り直す
    for ($try = 1; ; $try++) {
        try { & $Copy; return }
        catch {
            # 文は言語で変わるので HResult (0x80070020 は共有違反) で見分ける。VM の中の例外の HResult は SerializedRemoteException にあり、時刻を書く所の失敗はその内側に入る
            $remote = $_.Exception.SerializedRemoteException
            if ($try -ge 5 -or @($_.Exception.HResult, $remote.HResult, $remote.InnerException.HResult) -notcontains -2147024864) { throw }
            Write-Warning "使用中のため送り直します ($try 回目): $($_.Exception.Message)"
            Start-Sleep -Seconds 2
        }
    }
}
function Invoke-GuestRun($Session, [string]$Name, [string]$User, [string]$GuestScript, [string]$AdminScript, [string[]]$Files, [string[]]$GuestArgs, [bool]$Interactive, [datetime]$Deadline, [datetime]$BootDeadline, [bool]$Hidden = $false) {
    $root = 'C:\vm-checks'
    # FIX: メモリーごと残したチェックポイントへ戻した直後の VM の時計は、取ったときの時刻のままで、少し後に実際の時刻へ合わせ直される。
    # 確認の途中で時計が飛ぶと、GuestScript やアプリの時刻で決める待ちも時間切れになるので、始める前にホストの時刻へ合わせる
    $os, $shift = Invoke-Command -Session $Session -ArgumentList ([DateTime]::UtcNow.Ticks) {
        param($ticks)
        $now = [DateTime]::new($ticks, 'Utc'); $shift = ($now - [DateTime]::UtcNow).TotalSeconds
        Set-Date $now.ToLocalTime() | Out-Null
        $v = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'
        "$($v.ProductName) $($v.DisplayVersion) ($($v.CurrentBuild).$($v.UBR))"
        if (-not (Test-Path "$env:ProgramFiles\PowerShell\7\pwsh.exe")) { throw 'VM に PowerShell 7 がありません' }
        if (Test-Path 'C:\vm-checks') { Remove-Item 'C:\vm-checks' -Recurse -Force }
        New-Item -ItemType Directory -Force 'C:\vm-checks\files','C:\vm-checks\scripts','C:\vm-checks\out','C:\vm-checks\lib' | Out-Null
        $shift
    }
    Write-Host "VM: $Name / $os"
    Write-Host ('VM の時計をホストの時刻に合わせた（変えた分: {0:+0;-0;0}秒）' -f $shift)
    # 省いた -Files・-GuestArgs は @($null) で届くので、空の要素を除く
    $Files = @($Files | Where-Object { $_ }); $GuestArgs = @($GuestArgs | Where-Object { $null -ne $_ })
    foreach ($file in $Files) { Copy-ToGuest $Session $file "$root\files" -Recurse }
    Copy-ToGuest $Session $GuestScript "$root\scripts\guest.ps1"
    Copy-ToGuest $Session (Join-Path $PSScriptRoot 'capture.ps1') "$root\lib\capture.ps1"
    if ($AdminScript) { Copy-ToGuest $Session $AdminScript "$root\scripts\admin.ps1" }
    $json = ConvertTo-Json -InputObject @($GuestArgs) -Compress
    # FIX: 引数のモードでは -ArgumentList の中の [bool]$x が型の変換にならないので、先に変数にする
    $hasAdmin = [bool]$AdminScript
    $adminCode = Invoke-Command -Session $Session -ArgumentList $json, $Name, $hasAdmin {
        param($json, $name, $admin)
        Set-Content -LiteralPath 'C:\vm-checks\args.json' -Value $json -Encoding utf8
        $env:VM_NAME = $name; $env:VM_CHECKS_FILES = 'C:\vm-checks\files'; $env:VM_CHECKS_OUT = 'C:\vm-checks\out'; $env:VM_CHECKS_CAPTURE = 'C:\vm-checks\lib\capture.ps1'
        if ($admin) {
            Push-Location $env:VM_CHECKS_FILES
            # 子の出力を UTF-8 で読む（下のラッパーと同じ理由）。端末の無いセッションで設定できなくても進む
            try { [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false) } catch {}
            try { & "$env:ProgramFiles\PowerShell\7\pwsh.exe" -NoProfile -ExecutionPolicy Bypass -File 'C:\vm-checks\scripts\admin.ps1' *>&1 | Out-File -LiteralPath 'C:\vm-checks\admin-output.txt' -Encoding utf8; if ($LASTEXITCODE -ne 0) { return $LASTEXITCODE } }
            finally { Pop-Location }
        }
        return 0
    }
    if ($adminCode -ne 0) { if ($adminCode -ge 1 -and $adminCode -le 255) { return [int]$adminCode }; return 1 }
    $wrapper = @'
param($Name, $Interactive)
$code = 1
try {
    $env:VM_NAME = $Name; $env:VM_CHECKS_FILES = 'C:\vm-checks\files'; $env:VM_CHECKS_OUT = 'C:\vm-checks\out'; $env:VM_CHECKS_CAPTURE = 'C:\vm-checks\lib\capture.ps1'
    Set-Location $env:VM_CHECKS_FILES
    # FIX: 子の pwsh の出力は、このプロセスの [Console]::OutputEncoding（日本語の Windows では cp932）で読まれ、UTF-8 で書く GuestScript の日本語が化ける。
    # UTF-8 にすると、コンソールのコードページも 65001 になり、文字コードを決めない GuestScript も UTF-8 で書く
    try { [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false) } catch {}
    if ($Interactive -eq 'true') {
        if (Get-Process LogonUI -ErrorAction SilentlyContinue | Where-Object SessionId -eq (Get-Process -Id $PID).SessionId) { throw '画面がロックされています' }
        Add-Type 'using System.Runtime.InteropServices; public static class VmChecksDisplay { [DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint flags); }'
        [void][VmChecksDisplay]::SetThreadExecutionState([uint32]2147483650)
    }
    $values = @(Get-Content -Raw 'C:\vm-checks\args.json' | ConvertFrom-Json)
    & "$env:ProgramFiles\PowerShell\7\pwsh.exe" -NoProfile -ExecutionPolicy Bypass -File 'C:\vm-checks\scripts\guest.ps1' @values *> 'C:\vm-checks\output.txt'
    $code = if ($null -ne $LASTEXITCODE) { $LASTEXITCODE } else { 1 }
} catch { "setup: FAIL: $_" | Add-Content 'C:\vm-checks\output.txt' }
# 書きかけの exit.txt をホストが読まないよう、別の名前で書いてから名前を変える
finally { Set-Content 'C:\vm-checks\exit.tmp' $code; Move-Item -Force 'C:\vm-checks\exit.tmp' 'C:\vm-checks\exit.txt' }
'@
    # VM の時計は処理の途中でも変わりうる（時計合わせ・確認の中での変更）。期限は時刻でなく残りの秒数で渡し、VM の中では、時計が変わっても進み方の変わらない経過時間と比べる
    $now = Get-Date
    Invoke-Command -Session $Session -ArgumentList $wrapper, $Name, $User, $Interactive, ($Deadline - $now).TotalSeconds, ($BootDeadline - $now).TotalSeconds, $Hidden {
        param($wrapper, $name, $user, $interactive, $deadlineSeconds, $bootSeconds, $hidden)
        $watch = [Diagnostics.Stopwatch]::StartNew()
        Set-Content 'C:\vm-checks\scripts\wrapper.ps1' $wrapper -Encoding utf8
        $pwsh = "$env:ProgramFiles\PowerShell\7\pwsh.exe"
        $arguments = "-NoProfile -ExecutionPolicy Bypass -File C:\vm-checks\scripts\wrapper.ps1 $name $($interactive.ToString().ToLower())"
        $task = 'vm-checks-run'; $process = $null
        try {
            if ($interactive) {
                do {
                    # 自動のログインの直後は、explorer が立った後も LogonUI がしばらく残るので、消えるまで待つ
                    $explorer = Get-Process explorer -IncludeUserName -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -gt 0 -and $_.UserName -like "*\$user" } | Select-Object -First 1
                    $locked = $explorer -and @(Get-Process LogonUI -ErrorAction SilentlyContinue | Where-Object SessionId -eq $explorer.SessionId).Count -gt 0
                    $ready = $explorer -and -not $locked
                    if (-not $ready) { Start-Sleep -Seconds 3 }
                } until ($ready -or $watch.Elapsed.TotalSeconds -ge $bootSeconds)
                if (-not $explorer) { throw 'デスクトップが起動しませんでした' }
                if ($locked) { throw 'VM の画面がロックされています' }
                Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction SilentlyContinue
                # 撮影では、ラッパーのコンソールの窓 (Windows 11 では Windows ターミナル) を画面に出さない
                $action = if ($hidden) { New-ScheduledTaskAction -Execute "$env:WINDIR\System32\conhost.exe" -Argument "--headless `"$pwsh`" $arguments" } else { New-ScheduledTaskAction -Execute $pwsh -Argument $arguments }
                $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
                $remaining = [TimeSpan]::FromSeconds($deadlineSeconds) - $watch.Elapsed
                if ($remaining.TotalSeconds -le 0) { throw 'タイムアウト: VM の中の確認' }
                # FIX: VM はホストの電源の状態を受け取り、タスクの既定はバッテリーに切り替わると止める設定なので、ホストの充電器が抜けても確認が続く設定にする
                $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit $remaining -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
                Register-ScheduledTask -TaskName $task -Action $action -Principal $principal -Settings $settings | Out-Null
                Start-ScheduledTask -TaskName $task; Start-Sleep -Seconds 5
            } else { $process = Start-Process -FilePath $pwsh -ArgumentList $arguments -PassThru }
            while (-not (Test-Path 'C:\vm-checks\exit.txt')) {
                if ($watch.Elapsed.TotalSeconds -ge $deadlineSeconds) { throw 'タイムアウト: VM の中の確認' }
                if ($interactive) {
                    $state = (Get-ScheduledTask -TaskName $task).State; $info = Get-ScheduledTaskInfo -TaskName $task
                    # 始まる前と終わった後は、どちらも状態が Ready になる。始まった時刻は時計が変わると比べられないので、直前に登録し直したタスクの結果のコードで見分ける。
                    # 267009・267011・267045 は、実行中・まだ実行していない・順番待ち（SCHED_S_TASK_RUNNING・HAS_NOT_RUN・QUEUED）
                    if ($state -notin 'Running','Queued' -and $info.LastTaskResult -notin 267009, 267011, 267045 -and -not (Test-Path 'C:\vm-checks\exit.txt')) { throw "VM のタスクが結果を書かずに終わりました: $($info.LastTaskResult)" }
                } elseif ($process.HasExited) { throw 'VM のプロセスが結果を書かずに終わりました' }
                Start-Sleep -Seconds 2
            }
            $code = (Get-Content -Raw 'C:\vm-checks\exit.txt').Trim()
            if ($code -match '^\d+$' -and [int64]$code -le 255) { return [int]$code }; return 1
        } finally {
            if ($interactive) { Stop-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue; Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction SilentlyContinue }
            # ラッパーの子の GuestScript まで止める
            if ($process -and -not $process.HasExited) { & taskkill.exe /T /F /PID $process.Id 2>&1 | Out-Null }
        }
    }
}

function Save-VmScreenshot([string]$Name, [string]$File) {
    if ((Get-VmState $Name) -ne 'Running') { throw "VM が動いていません: $Name" }
    Add-Type -AssemblyName System.Drawing
    $namespace = 'root\virtualization\v2'
    $escaped = $Name.Replace("'", "''")
    $vm = Get-CimInstance -Namespace $namespace -ClassName Msvm_ComputerSystem -Filter "ElementName='$escaped'"
    if (-not $vm) { throw "VM がありません: $Name" }
    $settings = Get-CimAssociatedInstance -InputObject $vm -ResultClassName Msvm_VirtualSystemSettingData |
        Where-Object VirtualSystemType -eq 'Microsoft:Hyper-V:System:Realized' | Select-Object -First 1
    if (-not $settings) { throw "VM の設定がありません: $Name" }
    $head = Get-CimAssociatedInstance -InputObject $vm -ResultClassName Msvm_VideoHead -ErrorAction SilentlyContinue | Select-Object -First 1
    $width = 1024; $height = 768
    if ($head.CurrentHorizontalResolution -gt 0 -and $head.CurrentVerticalResolution -gt 0) {
        $width = [int]$head.CurrentHorizontalResolution; $height = [int]$head.CurrentVerticalResolution
    }
    $service = Get-CimInstance -Namespace $namespace -ClassName Msvm_VirtualSystemManagementService
    $result = Invoke-CimMethod -InputObject $service -MethodName GetVirtualSystemThumbnailImage -Arguments @{
        TargetSystem = $settings; WidthPixels = [uint16]$width; HeightPixels = [uint16]$height
    }
    [byte[]]$bytes = $result.ImageData
    if ($result.ReturnValue -ne 0 -or $bytes.Length -lt ($width * $height * 2)) { throw "画面を取得できませんでした: $($result.ReturnValue)" }
    $bitmap = [Drawing.Bitmap]::new($width, $height, [Drawing.Imaging.PixelFormat]::Format16bppRgb565)
    $data = $null; $temp = $null
    try {
        $data = $bitmap.LockBits([Drawing.Rectangle]::new(0, 0, $width, $height), [Drawing.Imaging.ImageLockMode]::WriteOnly, $bitmap.PixelFormat)
        # FIX: RGB565 のデータには Bitmap の stride にある行の詰め物がないので、行ごとに写す。
        $row = $width * 2
        for ($y = 0; $y -lt $height; $y++) {
            [Runtime.InteropServices.Marshal]::Copy($bytes, $y * $row, [IntPtr]::Add($data.Scan0, $y * $data.Stride), $row)
        }
        $bitmap.UnlockBits($data); $data = $null
        $target = Get-FullPath $File
        $parent = [IO.Path]::GetDirectoryName($target)
        New-Item -ItemType Directory -Force -Path $parent | Out-Null
        $temp = Join-Path $parent ('.vm-shot-' + [guid]::NewGuid().ToString('N') + '.png')
        $bitmap.Save($temp, [Drawing.Imaging.ImageFormat]::Png)
        Move-Item -LiteralPath $temp -Destination $target -Force
    } finally {
        if ($data) { $bitmap.UnlockBits($data) }
        $bitmap.Dispose()
        if ($temp -and (Test-Path -LiteralPath $temp)) { Remove-Item -LiteralPath $temp -Force }
    }
}

# テストだけ。Hyper-V と VM の中の処理を偽物に置き換える。
if ($env:VM_CHECKS_HYPERV_SHIM) { . $env:VM_CHECKS_HYPERV_SHIM }

# 頭のコメント (2行目から、# で始まる行が続く間) を使い方として出す
function Get-Usage { foreach ($line in (Get-Content -LiteralPath $PSCommandPath -Encoding UTF8 | Select-Object -Skip 1)) { if ($line -notmatch '^#') { break }; $line -replace '^# ?', '' } }
# 引数の誤り。Linux・macOS の流し手と同じく、使い方を標準エラーに出して 2 で終わる
function Exit-Usage { foreach ($line in Get-Usage) { [Console]::Error.WriteLine($line) }; exit 2 }
# 長さの引数の形を見る。分は正の整数、-Wait は 0 以上の数
function Assert-Times($Minutes, $Boot, $Wait) {
    if ("$Minutes" -notmatch '^[1-9]\d*$' -or "$Boot" -notmatch '^[1-9]\d*$' -or "$Wait" -notmatch '^\d+(\.\d+)?$') { Exit-Usage }
}
if ($args.Count -eq 0 -or $args[0] -in '-h','--help') {
    Get-Usage
    exit 0
}
try {
    switch ($args[0]) {
        'status' {
            if ($args.Count -ne 1) { Exit-Usage }
            & node $VmLock status
            exit $LASTEXITCODE
        }
        'screenshot' {
            if ($args.Count -ne 3 -or $args[1] -notmatch $VmNamePattern) { Exit-Usage }
            Save-VmScreenshot $args[1] $args[2]
            exit 0
        }
        'run' {
            if ($args.Count -lt 2 -or $args[1] -notmatch $VmNamePattern) { Exit-Usage }
            $name = $args[1]; $opts = @{}; $lists = @('Files','GuestArgs'); $switches = @('Interactive','Staging')
            for ($i = 2; $i -lt $args.Count; $i++) {
                $key = "$($args[$i])".TrimStart('-')
                if ($key -notin @('Out','Files','AdminScript','GuestScript','GuestArgs','Interactive','Staging','Variant','Minutes','Wait','Boot') -or $opts.ContainsKey($key)) { Exit-Usage }
                if ($key -in $switches) { $opts[$key] = $true; continue }
                if (++$i -ge $args.Count) { Exit-Usage }
                if ($key -in $lists) {
                    # -GuestArgs は残りをすべて取る (- で始まる値も GuestScript へ渡すため)。-Files は次のオプションまで
                    $values = @(); while ($i -lt $args.Count -and ($key -eq 'GuestArgs' -or "$($args[$i])" -notmatch '^-')) { $values += $args[$i]; $i++ }; $i--
                    if (-not $values.Count) { Exit-Usage }; $opts[$key] = $values
                } else { $opts[$key] = $args[$i] }
            }
            if (-not $opts.GuestScript -or ($opts.Staging -and $opts.Variant)) { Exit-Usage }
            $minutes = if ($opts.Minutes) { $opts.Minutes } else { 60 }; $wait = if ($opts.ContainsKey('Wait')) { $opts.Wait } else { 60 }; $boot = if ($opts.Boot) { $opts.Boot } else { 5 }
            Assert-Times $minutes $boot $wait
            if ([double]$minutes -lt 5) { [Console]::Error.WriteLine('-Minutes は 5 以上にしてください (終わりの 3 分を、結果の持ち帰りと VM の停止に使うため)'); exit 2 }
            $config = Read-VmChecksConfig
            $vm = $config.hyperv.vms[$name]
            if (-not $vm -or -not $vm.account) { throw "VM の設定または account がありません: $name" }
            $clean = Get-CleanCheckpointName $vm
            # 設定の名前 (ConvertFrom-Json -AsHashtable のキーは大文字と小文字を区別する) と同じ綴りのときだけ受ける
            if ($opts.Variant -and -not (@((Get-VariantConfig $vm $clean (Get-StagingConfig $vm).Checkpoint).Keys) -ccontains $opts.Variant)) { throw "設定の variants にありません: $($opts.Variant)" }
            $checkpoint = if ($opts.Staging) { (Get-StagingConfig $vm).Checkpoint } elseif ($opts.Variant) { $opts.Variant } else { $clean }
            if (-not (Test-VmExists $name)) { throw "VM がありません: $name" }
            $hint = if ($opts.Staging) { "（先に vm.ps1 stage $name を実行してください）" } elseif ($opts.Variant) { "（先に vm.ps1 variant $name $($opts.Variant) を実行してください）" } else { '' }
            if (-not (Test-VmCheckpoint $name $checkpoint)) { throw "チェックポイントがありません: $checkpoint$hint" }
            foreach ($file in @($opts.GuestScript, $opts.AdminScript) + @($opts.Files)) { if ($file -and -not (Test-Path -LiteralPath $file)) { throw "ファイルがありません: $file" } }
            if (-not (Test-Path -LiteralPath $vm.account)) { throw 'アカウントのファイルがありません' }
            $account = Read-VmAccount $vm.account; $user = $account.User; $credential = $account.Credential
            $out = if ($opts.Out) { $opts.Out } else { Join-Path $env:LOCALAPPDATA "vm-checks\runs\$name\$(Get-Date -Format yyyyMMdd-HHmmss)" }
            $out = Get-FullPath $out; New-Item -ItemType Directory -Force $out | Out-Null; Write-Output $out
            Enter-VmLock $name $minutes $wait "run $name`: 確認"
            # 終わりの 3 分は、結果の持ち帰りと VM の停止に残す
            $session = $null; $code = 1; $deadline = (Get-Date).AddMinutes([double]$minutes - 3)
            try {
                # 始まるまでが長くなったときに、どの段かが分かるように、段ごとの秒数を出す
                $watch = [Diagnostics.Stopwatch]::StartNew()
                Stop-VmHard $name; Restore-VmClean $name $checkpoint; Start-VmIfOff $name; $restored = $watch.Elapsed.TotalSeconds
                # 起動を待つのも、この回の期限の中で
                $bootDeadline = (Get-Date).AddMinutes([double]$boot); if ($bootDeadline -gt $deadline) { $bootDeadline = $deadline }
                $session = Open-GuestSession $name $credential $bootDeadline
                Write-Host ('VM の準備にかかった時間: 復元と再開 {0:0}秒・接続 {1:0}秒' -f $restored, ($watch.Elapsed.TotalSeconds - $restored))
                $code = Invoke-GuestRun $session $name $user $opts.GuestScript $opts.AdminScript @($opts.Files) @($opts.GuestArgs) ([bool]($opts.Interactive -or $opts.Staging)) $deadline $bootDeadline ([bool]$opts.Staging)
            } catch { [Console]::Error.WriteLine($_.Exception.Message); $code = 1 }
            finally {
                if ($session) {
                    # 持ち帰れなければ、撮った画面や録画が欠けているので、VM の中の処理が成功でも失敗で終わる
                    try { Copy-GuestResults $session $out } catch { Write-Warning "出力を持ち帰れませんでした: $_"; if ($code -eq 0) { $code = 1 } }
                    if (Test-Path (Join-Path $out 'output.txt')) { Get-Content (Join-Path $out 'output.txt') | Write-Host }
                }
                # 見込みの時間を過ぎて鍵を刈られていたら、同じ VM を次の流し手が起動しているので、VM に触れない。
                $holds = Test-VmLockHeld
                if ($holds) { try { if ((Get-VmState $name) -eq 'Running') { Save-VmScreenshot $name (Join-Path $out 'end.png') } } catch { Write-Warning "画面を撮れませんでした: $_" } }
                if ($session) { Close-GuestSession $session }
                if ($holds) {
                    try { Stop-VmHard $name } catch { Write-Warning "VM を止められませんでした: $_" }
                    try { $off = (Get-VmState $name) -eq 'Off' } catch { $off = $false }
                    Exit-VmLock $off
                } else { Write-Warning 'VM の鍵がほかの流し手に移ったので、VM は止めません' }
                Write-Host "結果: $out"
            }
            exit $code
        }
        { $_ -in 'create','start','setup','stage','variant' } {
            $operation = $args[0]
            if ($args.Count -lt 2 -or $args[1] -notmatch $VmNamePattern) { Exit-Usage }
            $name = $args[1]; $options = @{}; $first = 2; $variant = $null
            if ($operation -eq 'variant') {
                if ($args.Count -lt 3 -or "$($args[2])" -notmatch $VmNamePattern) { Exit-Usage }
                $variant = $args[2]; $first = 3
            }
            for ($i = $first; $i -lt $args.Count; $i++) {
                $key = "$($args[$i])".TrimStart('-')
                if ($options.ContainsKey($key) -or $key -notin @('Replace','Wait','Minutes','Boot')) { Exit-Usage }
                if ($key -eq 'Replace') { if ($operation -ne 'create') { Exit-Usage }; $options[$key] = $true; continue }
                if (($key -eq 'Minutes' -and $operation -eq 'create') -or ($key -eq 'Boot' -and $operation -notin 'setup','stage','variant') -or ++$i -ge $args.Count) { Exit-Usage }
                $options[$key] = $args[$i]
            }
            $minutes = if ($operation -eq 'create') { 30 } elseif ($options.Minutes) { $options.Minutes } elseif ($operation -in 'stage','variant') { 60 } else { 240 }
            $wait = if ($options.ContainsKey('Wait')) { $options.Wait } else { 60 }; $boot = if ($options.Boot) { $options.Boot } else { 10 }
            Assert-Times $minutes $boot $wait
            $config = Read-VmChecksConfig
            if (-not $config.hyperv -or -not $config.hyperv.vms -or -not $config.hyperv.vms[$name]) { throw "VM の設定がありません: $name" }
            $vm = $config.hyperv.vms[$name]; $exists = Test-VmExists $name
            if ($operation -eq 'create') {
                if (-not $config.hyperv.vmRoot -or -not $vm.iso -or -not (Test-Path -LiteralPath $vm.iso -PathType Leaf)) { throw 'vmRoot または ISO がありません' }
                if ($exists -and -not $options.Replace) { throw "VM が既にあります: $name" }
                $disk = if ($vm.diskGB) { $vm.diskGB } else { 64 }
                if ("$disk" -notmatch '^[1-9]\d*$') { throw 'diskGB が不正です' }
            } elseif (-not $exists) { throw "VM がありません: $name" }
            if ($operation -in 'setup','stage','variant') {
                if (-not $vm.account -or -not (Test-Path -LiteralPath $vm.account -PathType Leaf)) { throw 'アカウントのファイルがありません' }
                $account = Read-VmAccount $vm.account; $user = $account.User; $password = $account.Password; $credential = $account.Credential
                $checkpoint = Get-CleanCheckpointName $vm
                # setup も、作り直したきれいな状態に合わない撮影用のチェックポイントを消すので、名前を確かめる
                $staging = Get-StagingConfig $vm
                if ($staging.Checkpoint -eq $checkpoint) { throw 'staging.checkpoint をきれいな状態のチェックポイントと同じ名前にはできません' }
                $variants = Get-VariantConfig $vm $checkpoint $staging.Checkpoint
                if ($operation -eq 'variant') {
                    if (@($variants.Keys) -cnotcontains $variant) { throw "設定の variants にありません: $variant" }
                    Assert-CleanCheckpoint $name $checkpoint
                }
                if ($operation -eq 'stage') {
                    if ($staging.Scale -notin 100, 125, 150, 175, 200, 225, 250, 300) { throw "staging.scale は Windows の倍率の段 (100〜300) にしてください: $($staging.Scale)" }
                    Assert-CleanCheckpoint $name $checkpoint
                }
            }
            Enter-VmLock $name $minutes $wait "$operation $name$(if ($variant) { " $variant" })`: 準備"
            $code = 0
            try {
                switch ($operation) {
                    create { New-ConfiguredVm $name $config.hyperv.vmRoot $vm.iso $disk ([bool]$vm.tpm) ([bool]$options.Replace); Write-Host "次に vm.ps1 start $name でインストールし、vm.ps1 setup $name を実行してください" }
                    start { Start-VmConsole $name }
                    setup { Set-UpGuest $name $credential $user $password $checkpoint ([double]$boot) $vm.manualStep $staging.Checkpoint @($variants.Keys) }
                    stage { Set-UpStaging $name $credential $user $checkpoint $staging ([double]$boot) }
                    variant { Set-UpVariant $name $credential $checkpoint $variant $variants[$variant].manualStep ([double]$boot) }
                }
            } catch { [Console]::Error.WriteLine($_.Exception.Message); $code = 1 }
            finally {
                if (Test-VmLockHeld) {
                    $off = $false
                    try { if (-not (Test-VmExists $name)) { $off = $true } else { Stop-VmHard $name; $off = (Get-VmState $name) -eq 'Off' } } catch { Write-Warning "VM を止められませんでした: $_" }
                    Exit-VmLock $off
                } else { Write-Warning 'VM の鍵がほかの流し手に移ったので、VM は止めません' }
            }
            exit $code
        }
        default { [Console]::Error.WriteLine('未対応のコマンドです'); Exit-Usage }
    }
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
