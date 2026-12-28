# VM の中で画面を撮る関数。vm.ps1 run -Staging が C:\vm-checks\lib\capture.ps1 に置き、GuestScript は
#   . $env:VM_CHECKS_CAPTURE
# で読み込む。書き出し先は $env:VM_CHECKS_OUT\shots（流し手が -Out に持ち帰る）。vm-checks の capture.md
#   Save-VmScreen <名前>                                画面全体を PNG に書く
#   Save-VmWindow <名前> -Handle <hwnd> | -ProcessName <名前> [-Title <正規表現>]
#                                                       窓を前面に出し、窓の枠（影を除く）で切り抜いた PNG を書く。窓の持つダイアログが前面にあれば、窓の枠に重なる分が写る
#   Set-VmWindowBounds -Handle <hwnd> -X -Y -Width -Height   窓の位置と大きさを、論理の座標（倍率を掛ける前）で決める
#   Find-VmWindow -ProcessName <名前> [-Title <正規表現>] [-Seconds 30]   見えている最上位の窓のハンドルを待って返す
#   Start-VmRecording <名前> [-Handle <hwnd>] [-Fps 30] [-Cursor] / Stop-VmRecording
#                                                       画面か窓の範囲を MP4 に録る（ffmpeg.exe を -Files で渡す）
# どれもカーソルは写さない（Start-VmRecording は -Cursor で写す）。録画は、場面のスクリプトが途中で失敗しても索引まで書くよう、
# try { Start-VmRecording … } finally { Stop-VmRecording } の形で止める（止めずに終わった MP4 は読めない）。
Add-Type -AssemblyName System.Drawing
if (-not ('VmCapture' -as [type])) {
    Add-Type @'
using System; using System.Runtime.InteropServices; using System.Text;
public static class VmCapture {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hwnd, int cmd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hwnd, uint cmd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int max);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, int dx, int dy, uint data, UIntPtr extra);
  public delegate bool EnumProc(IntPtr hwnd, IntPtr param);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc proc, IntPtr param);
  [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out Rect rect, int size);
}
'@
}
# 倍率を掛けた実際の画素で座標を読む（-4 は PER_MONITOR_AWARE_V2）
[void][VmCapture]::SetProcessDpiAwarenessContext([IntPtr](-4))

function Get-VmShotPath([string]$Name, [string]$Extension = 'png') {
    if ($Name -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]*$') { throw "名前に使えない文字があります: $Name" }
    $dir = Join-Path $env:VM_CHECKS_OUT 'shots'
    New-Item -ItemType Directory -Force $dir | Out-Null
    Join-Path $dir "$Name.$Extension"
}
function Save-VmRect([int]$X, [int]$Y, [int]$Width, [int]$Height, [string]$File) {
    if ($Width -le 0 -or $Height -le 0) { throw "切り抜く大きさが不正です: ${Width}x${Height}" }
    $bitmap = [Drawing.Bitmap]::new($Width, $Height, [Drawing.Imaging.PixelFormat]::Format24bppRgb)
    try {
        $g = [Drawing.Graphics]::FromImage($bitmap)
        try { $g.CopyFromScreen($X, $Y, 0, 0, [Drawing.Size]::new($Width, $Height)) } finally { $g.Dispose() }
        $bitmap.Save($File, [Drawing.Imaging.ImageFormat]::Png)
    } finally { $bitmap.Dispose() }
    [pscustomobject]@{ File = $File; Width = $Width; Height = $Height }
}
function Save-VmScreen([Parameter(Mandatory)][string]$Name) {
    Save-VmRect 0 0 ([VmCapture]::GetSystemMetrics(0)) ([VmCapture]::GetSystemMetrics(1)) (Get-VmShotPath $Name)
}
function Get-VmWindows([string]$ProcessName, [string]$Title) {
    $ids = @(Get-Process -Name $ProcessName -ErrorAction SilentlyContinue | ForEach-Object Id)
    $found = [Collections.Generic.List[IntPtr]]::new()
    $proc = [VmCapture+EnumProc]{
        param($hwnd, $p)
        $owner = [uint32]0; [void][VmCapture]::GetWindowThreadProcessId($hwnd, [ref]$owner)
        # GW_OWNER（4）のある窓はダイアログなどなので、最上位の窓だけを数える
        if ($ids -contains [int]$owner -and [VmCapture]::IsWindowVisible($hwnd) -and [VmCapture]::GetWindow($hwnd, 4) -eq [IntPtr]::Zero) {
            $text = [Text.StringBuilder]::new(512); [void][VmCapture]::GetWindowText($hwnd, $text, 512)
            if (-not $Title -or $text.ToString() -match $Title) { $found.Add($hwnd) }
        }
        return $true
    }
    [void][VmCapture]::EnumWindows($proc, [IntPtr]::Zero)
    $found
}
function Find-VmWindow([Parameter(Mandatory)][string]$ProcessName, [string]$Title, [int]$Seconds = 30) {
    # VM の時計は途中で合わせ直されることがあるので、時刻でなく経過時間で待つ
    $watch = [Diagnostics.Stopwatch]::StartNew()
    do {
        $hwnd = @(Get-VmWindows $ProcessName $Title) | Select-Object -First 1
        if ($hwnd) { return $hwnd }
        Start-Sleep -Milliseconds 300
    } while ($watch.Elapsed.TotalSeconds -lt $Seconds)
    throw "窓が見つかりません: $ProcessName $Title"
}
function Get-VmWindowRect([IntPtr]$Handle) {
    $r = [VmCapture+Rect]::new()
    # DWMWA_EXTENDED_FRAME_BOUNDS（9）: 見えている枠。GetWindowRect は影の分だけ広い
    $hr = [VmCapture]::DwmGetWindowAttribute($Handle, 9, [ref]$r, 16)
    if ($hr -ne 0) { throw "窓の枠を読めません: 0x$($hr.ToString('X8'))" }
    $r
}
# 渡されなかった [IntPtr] の引数は $null のままなので、型を付けずに受ける
function Test-VmHandle($Handle) { $null -ne $Handle -and [IntPtr]$Handle -ne [IntPtr]::Zero }
function Show-VmWindow([IntPtr]$Handle) {
    if ([VmCapture]::IsIconic($Handle)) { [void][VmCapture]::ShowWindow($Handle, 9) }
    # FIX: 前面にないプロセスからの SetForegroundWindow は断られる。最後の入力を自分のものにすると、前面に出せる。
    # Alt のキーで行うと、窓のメニューバーがキーボードの操作の状態になって写るので、動かない量のマウスの移動にする
    for ($i = 1; $i -le 10; $i++) {
        [VmCapture]::mouse_event(0x0001, 0, 0, 0, [UIntPtr]::Zero)
        [void][VmCapture]::SetForegroundWindow($Handle)
        # その窓が持つダイアログが前面にあるときも、その窓が前に出ている（GA_ROOTOWNER は 3）。ダイアログは窓の上に写る
        $fg = [VmCapture]::GetForegroundWindow()
        if ($fg -eq $Handle -or [VmCapture]::GetAncestor($fg, 3) -eq $Handle) { return }
        if ($i -lt 10) { Start-Sleep -Milliseconds 300 }
    }
    $text = [Text.StringBuilder]::new(512); [void][VmCapture]::GetWindowText($Handle, $text, 512)
    throw "窓を前面に出せません: $Handle「$text」"
}
function Set-VmWindowBounds([Parameter(Mandatory)][IntPtr]$Handle, [int]$X, [int]$Y, [int]$Width, [int]$Height) {
    $scale = [VmCapture]::GetDpiForWindow($Handle) / 96
    # SWP_NOZORDER（4）| SWP_NOACTIVATE（0x10）
    if (-not [VmCapture]::SetWindowPos($Handle, [IntPtr]::Zero, [int]($X * $scale), [int]($Y * $scale), [int]($Width * $scale), [int]($Height * $scale), 0x14)) { throw '窓を動かせません' }
}
function Save-VmWindow {
    param([Parameter(Mandatory, Position = 0)][string]$Name, [IntPtr]$Handle, [string]$ProcessName, [string]$Title, [double]$Settle = 1)
    if (-not (Test-VmHandle $Handle)) {
        if (-not $ProcessName) { throw '-Handle か -ProcessName を渡してください' }
        $Handle = Find-VmWindow $ProcessName $Title
    }
    Show-VmWindow $Handle
    # 前面に出た後の描き直しと、窓の出る動きが終わるのを待つ
    Start-Sleep -Milliseconds ([int]($Settle * 1000))
    $r = Get-VmWindowRect $Handle
    Save-VmRect $r.Left $r.Top ($r.Right - $r.Left) ($r.Bottom - $r.Top) (Get-VmShotPath $Name)
}
$script:VmRecording = $null
function Start-VmRecording([Parameter(Mandatory)][string]$Name, [IntPtr]$Handle, [int]$Fps = 30, [switch]$Cursor, [string]$Ffmpeg) {
    if ($script:VmRecording) { throw '録画は既に始まっています' }
    if (-not $Ffmpeg) { $Ffmpeg = Join-Path $env:VM_CHECKS_FILES 'ffmpeg.exe' }
    if (-not (Test-Path -LiteralPath $Ffmpeg)) { throw "ffmpeg.exe がありません（-Files で渡してください）: $Ffmpeg" }
    $file = Get-VmShotPath $Name 'mp4'
    # ADR: 録るときは劣化の少ない x264 にし、仕上げの圧縮は取り出してから行う（promo-video skill）
    $draw = if ($Cursor) { 1 } else { 0 }
    # -Handle は、その窓の枠の範囲だけを録る（画面全体の 4K は VM の CPU では 30 fps に届かない。capture.md「録画」）。
    # 枠は録り始めのもので、録る間に窓を動かしても追わない。x264 の yuv420p は幅と高さが偶数でないと断るので、偶数に切り下げる
    $region = ''
    if (Test-VmHandle $Handle) {
        $r = Get-VmWindowRect $Handle
        $region = "-offset_x $($r.Left) -offset_y $($r.Top) -video_size $(($r.Right - $r.Left) -band -2)x$(($r.Bottom - $r.Top) -band -2) "
    }
    $info = [Diagnostics.ProcessStartInfo]::new($Ffmpeg, "-hide_banner -y -f gdigrab -framerate $Fps -draw_mouse $draw $region-i desktop -c:v libx264 -preset ultrafast -crf 12 -pix_fmt yuv420p `"$file`"")
    # 止めるときに標準入力へ q を送り、mp4 の索引まで書かせる（強制終了すると mp4 が読めなくなる）
    $info.UseShellExecute = $false; $info.RedirectStandardInput = $true; $info.RedirectStandardError = $true; $info.CreateNoWindow = $true
    $p = [Diagnostics.Process]::Start($info)
    $log = $p.StandardError.ReadToEndAsync()
    Start-Sleep -Seconds 2
    if ($p.HasExited) { throw "ffmpeg がすぐに終わりました: $($log.Result)" }
    $script:VmRecording = [pscustomobject]@{ Process = $p; File = $file; Log = $log }
}
function Stop-VmRecording {
    $r = $script:VmRecording
    if (-not $r) { throw '録画が始まっていません' }
    $script:VmRecording = $null
    $r.Process.StandardInput.Write('q'); $r.Process.StandardInput.Close()
    if (-not $r.Process.WaitForExit(60000)) { $r.Process.Kill(); throw 'ffmpeg が止まりませんでした' }
    Set-Content -LiteralPath ([IO.Path]::ChangeExtension($r.File, '.ffmpeg.log')) -Value $r.Log.Result -Encoding utf8
    if ($r.Process.ExitCode -ne 0) { throw "ffmpeg が失敗しました（$($r.Process.ExitCode)）: $($r.Log.Result)" }
    Get-Item -LiteralPath $r.File
}
