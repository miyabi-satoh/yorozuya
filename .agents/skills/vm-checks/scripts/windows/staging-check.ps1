# 撮影用の見た目（staging-look.ps1）が、サインインし直した後に効いているかを見る。vm.ps1 stage が Interactive のタスクで実行する
#   staging-check.ps1 <幅> <高さ> <倍率の %>
param([int]$Width, [int]$Height, [int]$Scale)
$ErrorActionPreference = 'Stop'
. $env:VM_CHECKS_CAPTURE
Add-Type 'using System.Runtime.InteropServices; public static class VmStagingDpi { [DllImport("user32.dll")] public static extern uint GetDpiForSystem(); }'
$w = [VmCapture]::GetSystemMetrics(0); $h = [VmCapture]::GetSystemMetrics(1); $dpi = [VmStagingDpi]::GetDpiForSystem()
$theme = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize'
"screen: ${w}x${h} / dpi: $dpi / light: apps=$($theme.AppsUseLightTheme) system=$($theme.SystemUsesLightTheme)"
$failed = @()
if ($w -ne $Width -or $h -ne $Height) { $failed += "解像度が ${Width}x${Height} ではありません" }
if ($dpi -ne [int](96 * $Scale / 100)) { $failed += "倍率が $Scale% ではありません" }
if ($failed) { $failed | ForEach-Object { "FAIL: $_" }; exit 1 }
exit 0
