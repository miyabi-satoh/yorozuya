# 撮影用のきれいな状態（vm.ps1 stage）の見た目を、ログインしているユーザーの設定に書く。vm-checks の capture.md「見た目」
# vm.ps1 stage が Interactive のタスクで実行し、書いた後にサインインし直させる（倍率・タスクバーはサインインし直すと効く）
#   staging-look.ps1 <倍率の %>
param([int]$Scale = 200)
$ErrorActionPreference = 'Stop'
# FIX: Windows が守っている値（版によって変わる）は、ユーザーの設定でも書けない。書けない値は飛ばして出力に残す。
# 効かないと撮れない倍率と解像度は staging-check.ps1 が見て、ほかは撮った画面で見る
function Set-Value([string]$Key, [string]$Name, $Value, [string]$Type = 'DWord') {
    try {
        if (-not (Test-Path $Key)) { New-Item -Path $Key -Force -ErrorAction Stop | Out-Null }
        Set-ItemProperty -Path $Key -Name $Name -Value $Value -Type $Type -ErrorAction Stop
    } catch { "飛ばしました: $Key\$Name（$($_.Exception.Message)）" }
}
$desktop = 'HKCU:\Control Panel\Desktop'
# ADR: 倍率は「すべてのディスプレイに同じ拡大率」（LogPixels）で決める。ディスプレイごとの値は、Windows が推奨する倍率からの段数で、
# 仮想のディスプレイでは推奨の値が決まらないため
Set-Value $desktop LogPixels ([int](96 * $Scale / 100))
Set-Value $desktop Win8DpiScaling 1
# 壁紙は OS の既定の画像に固定する（Windows スポットライトは日ごとに替わり、説明の画像まで出す）
$wallpaper = Join-Path $env:WINDIR 'Web\Wallpaper\Windows\img0.jpg'
if (-not (Test-Path -LiteralPath $wallpaper)) { throw "既定の壁紙がありません: $wallpaper" }
Set-Value $desktop Wallpaper $wallpaper String
Set-Value $desktop WallpaperStyle '10' String
Set-Value $desktop TileWallpaper '0' String
# BackgroundType 0 は「画像」（3 がスポットライト）。HKCU のポリシーは管理者でないと書けないので、設定の値で切り替える
Set-Value 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\Wallpapers' BackgroundType 0
Add-Type 'using System.Runtime.InteropServices; public static class VmStagingWallpaper { [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool SystemParametersInfo(uint action, uint param, string value, uint flags); }'
# SPI_SETDESKWALLPAPER（0x14）、SPIF_UPDATEINIFILE | SPIF_SENDCHANGE
if (-not [VmStagingWallpaper]::SystemParametersInfo(0x14, 0, $wallpaper, 3)) { throw '壁紙を設定できません' }
# ライトのテーマ
$personalize = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize'
Set-Value $personalize AppsUseLightTheme 1
Set-Value $personalize SystemUsesLightTheme 1
Set-Value $personalize EnableTransparency 1
# デスクトップのアイコンを出さない
$advanced = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\Advanced'
Set-Value $advanced HideIcons 1
# タスクバーは既定のピン留めと時計・通知領域だけにする（検索・タスクビュー・ウィジェット・チャット・Copilot・Cortana・People を出さない）
Set-Value 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Search' SearchboxTaskbarMode 0
Set-Value $advanced ShowTaskViewButton 0
Set-Value $advanced ShowCopilotButton 0
Set-Value $advanced ShowCortanaButton 0
Set-Value "$advanced\People" PeopleBand 0
Set-Value 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Feeds' ShellFeedsTaskbarViewMode 2
# 通知・ヒント・おすすめを出さない
Set-Value 'HKCU:\Software\Microsoft\Windows\CurrentVersion\PushNotifications' ToastEnabled 0
$content = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\ContentDeliveryManager'
foreach ($n in 'SoftLandingEnabled', 'SubscribedContentEnabled', 'SystemPaneSuggestionsEnabled', 'RotatingLockScreenEnabled', 'RotatingLockScreenOverlayEnabled', 'SubscribedContent-310093Enabled', 'SubscribedContent-338388Enabled', 'SubscribedContent-338389Enabled', 'SubscribedContent-338393Enabled', 'SubscribedContent-353694Enabled', 'SubscribedContent-353696Enabled') { Set-Value $content $n 0 }
Set-Value 'HKCU:\Software\Microsoft\Windows\CurrentVersion\UserProfileEngagement' ScoobeSystemSettingEnabled 0
# Windows 11 のウィジェット（タスクバーの左の天気）は、設定の値（TaskbarDa）を Windows が守っていて書けないので、パッケージごと外す。
# FIX: Windows 10 の PowerShell 7 では Appx モジュールが読み込めないので、Windows PowerShell で外す
& powershell.exe -NoProfile -Command 'Get-AppxPackage MicrosoftWindows.Client.WebExperience | Remove-AppxPackage'
if ($LASTEXITCODE) { "ウィジェットを外せませんでした（$LASTEXITCODE）" }
# OneDrive の常駐を起動しない（サインインしていない雲の印が通知領域に出る）
Remove-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run' -Name OneDrive -ErrorAction SilentlyContinue
'staging-look: done'
