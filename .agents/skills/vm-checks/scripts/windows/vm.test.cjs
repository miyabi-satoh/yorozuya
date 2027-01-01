const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const runner = path.join(__dirname, 'vm.ps1');
const lock = path.join(__dirname, '..', 'vm-lock.cjs');
const available = process.platform === 'win32' && spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0']).status === 0;
// vm.ps1 は Windows のホストで Hyper-V を pwsh から動かす流し手なので、ほかの OS と pwsh の無い Windows では流さない
const skip = !available && 'Windows の流し手は pwsh のある Windows のホストでだけ動く';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vm-checks-'));
  const account = path.join(root, 'account.txt'), shim = path.join(root, 'shim.ps1');
  const config = path.join(root, 'config.json'), guest = path.join(root, 'guest.ps1'), log = path.join(root, 'calls.log');
  fs.writeFileSync(account, 'user: tester\npassword: test\n'); fs.writeFileSync(guest, 'exit 0');
  fs.writeFileSync(config, JSON.stringify({ max: 1, hyperv: { vms: { t1: { account }, t2: { account }, t3: { account, manualStep: 'SAC をオンにする' }, t4: { account, variants: { sac: { manualStep: 'SAC をオンにする' } } }, t5: { account, variants: { clean: { manualStep: 'x' } } }, t6: { account, variants: { sac: { manualStep: 'x' }, SAC: { manualStep: 'y' } } } } } }));
  fs.mkdirSync(path.join(root, '.claude'));
  fs.copyFileSync(config, path.join(root, '.claude', 'vm-checks.json'));
  fs.writeFileSync(shim, `
$script:state = 'Off'
function Test-VmExists($n) { return $true }
function Test-VmCheckpoint($n, $c) { return $c -ne $env:TEST_MISSING_CHECKPOINT }
function Get-VmState($n) { return $script:state }
function Stop-VmHard($n) { Add-Content $env:TEST_LOG "stop $n"; if (-not $env:TEST_FAIL_STOP) { $script:state = 'Off' } }
function Restore-VmClean($n, $c) { Add-Content $env:TEST_LOG "restore $c" }
function Stop-GuestCleanly($n, $c, $b) { Add-Content $env:TEST_LOG 'shutdown' }
function Set-VmDisplay($n, $w, $h) { Add-Content $env:TEST_LOG "display $w x $h" }
function Set-GuestStagingPolicy($s) { Add-Content $env:TEST_LOG 'policy' }
function Restart-Guest($s, $n, $c) { Add-Content $env:TEST_LOG 'restart'; 'fake' }
function Invoke-Command { }
function Start-VmIfOff($n) { $script:state = 'Running' }
function Open-GuestSession($n, $c, $d) { return 'fake' }
function Close-GuestSession($s) { }
function Save-VmScreenshot($n, $f) { Set-Content $f 'image' }
function Copy-GuestResults($s, $out) { if ($env:TEST_FAIL_COPY_BACK) { throw 'copy back failed' }; Set-Content (Join-Path $out 'output.txt') 'copied' }
$script:dvd = 'C:\iso\setup.iso'
function Get-VMHardDiskDrive { [pscustomobject]@{ Path = 'C:\VM\t.vhdx' } }
function Set-VMFirmware { Add-Content $env:TEST_LOG 'firmware-disk' }
function Get-VMDvdDrive { [pscustomobject]@{ Path = $script:dvd; ControllerNumber = 0; ControllerLocation = 1 } }
function Set-VMDvdDrive { param($VMName, $ControllerNumber, $ControllerLocation, $Path) Add-Content $env:TEST_LOG 'eject'; if (-not $env:TEST_STUCK_DVD) { $script:dvd = $Path } }
function Update-Guest { Add-Content $env:TEST_LOG 'update' }
function Install-GuestBase { Add-Content $env:TEST_LOG 'base'; 'fake' }
function Save-WingetRelease { [pscustomobject]@{ Tag = 'v0'; Dir = (Join-Path $env:TEMP 'vm-checks-test-none') } }
function Update-GuestWinget { Add-Content $env:TEST_LOG 'winget' }
function Set-GuestJapanese { Add-Content $env:TEST_LOG 'ime' }
# 見込みを過ぎて鍵を刈られ、次の流し手 (生きているテストのプロセス) が同じ VM の鍵を取った形にする
function Skip-Lock($n) { if ($env:TEST_LOSE_LOCK) { & node $VmLock release --pid $PID | Out-Null; & node $VmLock acquire --vm $n --pid $env:TEST_OTHER_PID --kind hyperv --wait 0 | Out-Null } }
function Wait-VmWindow($n) { Add-Content $env:TEST_LOG 'window'; Skip-Lock $n; Add-Content $env:TEST_LOG 'window closed' }
function Get-VMFirmware { [pscustomobject]@{ BootOrder = @() } }
# 本物の VM を待つ間は要らない。時刻で待つループが空回りしない分だけ待つ
function Start-Sleep { param($Seconds) Microsoft.PowerShell.Utility\\Start-Sleep -Milliseconds 10 }
function Get-VMCheckpoint { param($VMName, $Name) if ($env:TEST_STAGING_EXISTS -and $Name -in 'staging','sac') { [pscustomobject]@{ Name = $Name } } }
function Remove-VMCheckpoint { param([Parameter(ValueFromPipeline)]$VMCheckpoint) process { if ($VMCheckpoint) { Add-Content $env:TEST_LOG "remove $($VMCheckpoint.Name)" } } }
function Rename-VMCheckpoint { }
function Checkpoint-VM { param($Name, $SnapshotName) Add-Content $env:TEST_LOG "checkpoint $SnapshotName"; 'new' }
function Invoke-GuestRun($s, $n, $u, $g, $a, $f, $ga, $i, $d, $b, $h) {
  Add-Content $env:TEST_LOG "guest $(Split-Path -Leaf $g) interactive=$i hidden=$([bool]$h) args=$($ga -join ',')"
  Add-Content $env:TEST_LOG "start $n $([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())"
  Skip-Lock $n
  # TEST_HOLD のファイルが置かれるまで続ける。置かれなくても、20秒ほどで終わる
  if ($env:TEST_HOLD) { for ($i = 0; $i -lt 400 -and -not (Test-Path $env:TEST_HOLD); $i++) { Microsoft.PowerShell.Utility\\Start-Sleep -Milliseconds 50 } }
  Add-Content $env:TEST_LOG "end $n $([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())"
  return [int]$env:TEST_CODE
}
`);
  // 重い処理の列は、資源を測らずに試し、並んだ処理の中で試しても、外の枠を引き継がない。
  const env = { ...process.env, HEAVY_QUEUE_ID: '', HEAVY_QUEUE_DISK_GB: '100', HEAVY_QUEUE_POLL_MS: '50', USERPROFILE: root, VM_CHECKS_CONFIG: config, VM_CHECKS_HYPERV_SHIM: shim, TEST_LOG: log, TEST_CODE: '0' };
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, guest, log, env };
}
function start(env, args) {
  const p = spawn('pwsh', ['-NoProfile', '-File', runner, ...args], { env });
  let stdout = '', stderr = ''; p.stdout.on('data', x => stdout += x); p.stderr.on('data', x => stderr += x);
  const done = new Promise((resolve, reject) => { p.on('error', reject); p.on('close', code => resolve({ code, stdout, stderr })); });
  return { p, done, stderr: () => stderr };
}
function status(env) { return JSON.parse(spawnSync('node', [lock, 'status'], { env, encoding: 'utf8' }).stdout); }
async function until(fn) { for (let i = 0; i < 300; i++) { if (fn()) return; await delay(50); } throw Error('待ち時間を過ぎました'); }

// 1件ごとに pwsh の起動を待つので、並べて流す。鍵・列・ログはどれも fixture のフォルダーに分かれている
describe('コマンド', { concurrency: 3 }, () => {
  test('終了コードと出力、停止と鍵の解放', { skip }, async t => {
    const f = fixture(t), out = path.join(f.root, 'out');
    const r = await start({ ...f.env, TEST_CODE: '7' }, ['run', 't1', '-Out', out, '-GuestScript', f.guest]).done;
    assert.equal(r.code, 7, r.stderr); assert.match(fs.readFileSync(path.join(out, 'output.txt'), 'utf8'), /copied/);
    assert.match(r.stdout, /^VM の準備にかかった時間: 復元と再開 \d+秒・接続 \d+秒\r?$/m);
    assert.match(fs.readFileSync(f.log, 'utf8'), /stop t1/); assert.equal(status(f.env).slots[0].state, 'free');
  });
  test('別の VM は鍵が空くまで待つ', { skip, timeout: 60000 }, async t => {
    const f = fixture(t), hold = path.join(f.root, 'go');
    const one = start({ ...f.env, TEST_HOLD: hold }, ['run', 't1', '-Out', path.join(f.root, 'a'), '-GuestScript', f.guest, '-Wait', '1']);
    await until(() => fs.existsSync(f.log) && fs.readFileSync(f.log, 'utf8').includes('start t1'));
    const two = start(f.env, ['run', 't2', '-Out', path.join(f.root, 'b'), '-GuestScript', f.guest, '-Wait', '1']);
    await until(() => two.stderr().includes('ほかの VM の処理が終わるのを待っている')); fs.writeFileSync(hold, '');
    const [a, b] = await Promise.all([one.done, two.done]); assert.equal(a.code, 0, a.stderr); assert.equal(b.code, 0, b.stderr);
    const log = fs.readFileSync(f.log, 'utf8'); assert.ok(Number(log.match(/start t2 (\d+)/)[1]) >= Number(log.match(/end t1 (\d+)/)[1]));
  });
  test('引数と設定の誤りは鍵を取らない', { skip }, async t => {
    const f = fixture(t); assert.equal((await start(f.env, ['run']).done).code, 2);
    assert.equal((await start(f.env, ['run', 'missing', '-GuestScript', f.guest]).done).code, 1);
    assert.equal(status(f.env).slots[0].state, 'free');
  });
  test('引数の誤りは使い方を標準エラーに出して 2 で終わる', { skip }, async t => {
    const f = fixture(t);
    for (const args of [['run'], ['status', 'x'], ['run', 't1', '-Unknown', 'x'], ['nope']]) {
      const r = await start(f.env, args).done;
      assert.equal(r.code, 2, args.join(' ')); assert.match(r.stderr, /vm\.ps1 run <VM> -GuestScript/, args.join(' ')); assert.equal(r.stdout, '', args.join(' '));
    }
  });
  test('VM の中の処理が成功でも、出力を持ち帰れなければ失敗で終わる', { skip }, async t => {
    const f = fixture(t), r = await start({ ...f.env, TEST_FAIL_COPY_BACK: '1' }, ['run', 't1', '-Out', path.join(f.root, 'out'), '-GuestScript', f.guest]).done;
    assert.equal(r.code, 1, r.stderr); assert.match(fs.readFileSync(f.log, 'utf8'), /stop t1/); assert.equal(status(f.env).slots[0].state, 'free');
  });
  test('鍵を刈られていたら、次の流し手の VM を止めず、その鍵も外さない', { skip }, async t => {
    const f = fixture(t), r = await start({ ...f.env, TEST_LOSE_LOCK: '1', TEST_OTHER_PID: String(process.pid) }, ['run', 't1', '-Out', path.join(f.root, 'out'), '-GuestScript', f.guest]).done;
    assert.equal(r.code, 0, r.stderr); assert.doesNotMatch(fs.readFileSync(f.log, 'utf8').split(/end t1/)[1], /stop t1/); assert.match(r.stderr + r.stdout, /VM は止めません/);
    const slot = status(f.env).slots[0]; assert.equal(slot.state, 'held'); assert.match(JSON.stringify(slot), new RegExp(String(process.pid)));
  });
  test('手作業の間に鍵を刈られたら、チェックポイントを取らず、次の流し手の VM を止めずに失敗で終わる', { skip }, async t => {
    for (const args of [['variant', 't4', 'sac'], ['setup', 't3'], ['start', 't1']]) {
      const f = fixture(t), r = await start({ ...f.env, TEST_LOSE_LOCK: '1', TEST_OTHER_PID: String(process.pid) }, args).done;
      assert.equal(r.code, 1, args[0]); assert.match(r.stderr, /鍵がほかの流し手に移った/);
      const after = fs.readFileSync(f.log, 'utf8').split('window closed')[1];
      assert.doesNotMatch(after, /stop|checkpoint|firmware-disk|eject/, args[0]);
      const slot = status(f.env).slots[0]; assert.equal(slot.state, 'held'); assert.match(JSON.stringify(slot), new RegExp(String(process.pid)));
    }
  });
  test('相対パスの -Out は、PowerShell の今のフォルダーから見る', { skip }, async t => {
    const f = fixture(t), here = path.join(f.root, 'here'); fs.mkdirSync(here);
    const command = `Set-Location -LiteralPath '${here}'; & '${runner}' run t1 -Out out -GuestScript '${f.guest}'`;
    const p = spawnSync('pwsh', ['-NoProfile', '-Command', command], { env: f.env, cwd: f.root, encoding: 'utf8' });
    assert.equal(p.status, 0, p.stderr); assert.ok(fs.existsSync(path.join(here, 'out', 'output.txt'))); assert.ok(!fs.existsSync(path.join(f.root, 'out')));
  });
  test('停止に失敗したら鍵を残す', { skip }, async t => {
    const f = fixture(t), run = start({ ...f.env, TEST_FAIL_STOP: '1' }, ['run', 't1', '-Out', path.join(f.root, 'out'), '-GuestScript', f.guest]);
    await run.done; const slot = status(f.env).slots[0]; assert.notEqual(slot.state, 'free');
    assert.match(JSON.stringify(slot), new RegExp(String(run.p.pid)));
  });
  test('setup は ISO を外してからチェックポイントを取る', { skip }, async t => {
    const f = fixture(t); const r = await start(f.env, ['setup', 't1']).done; assert.equal(r.code, 0, r.stderr);
    const log = fs.readFileSync(f.log, 'utf8').split(/\r?\n/).filter(Boolean);
    assert.deepEqual(log.filter(x => /^(firmware-disk|eject|update|base|winget|ime|window|checkpoint)/.test(x)), ['firmware-disk', 'eject', 'update', 'base', 'winget', 'ime', 'firmware-disk', 'checkpoint clean (new)']);
    assert.equal(status(f.env).slots[0].state, 'free');
  });
  test('setup はきれいな状態を作り直したら、撮影用のチェックポイントを消す', { skip }, async t => {
    const f = fixture(t); const r = await start({ ...f.env, TEST_STAGING_EXISTS: '1' }, ['setup', 't1']).done; assert.equal(r.code, 0, r.stderr);
    assert.match(fs.readFileSync(f.log, 'utf8'), /checkpoint clean \(new\)\r?\nremove staging/); assert.match(r.stdout, /stage t1/);
  });
  test('setup は ISO を外せなければチェックポイントを取らない', { skip }, async t => {
    const f = fixture(t); const r = await start({ ...f.env, TEST_STUCK_DVD: '1', TEST_STAGING_EXISTS: '1' }, ['setup', 't1']).done;
    assert.equal(r.code, 1); assert.match(r.stderr, /ISO を外せませんでした/); assert.doesNotMatch(fs.readFileSync(f.log, 'utf8'), /checkpoint|update|remove/);
  });
  test('setup は manualStep の手順を待ってからチェックポイントを取る', { skip }, async t => {
    const f = fixture(t); const r = await start(f.env, ['setup', 't3']).done; assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /SAC をオンにする/); assert.match(fs.readFileSync(f.log, 'utf8'), /ime\r?\nwindow\r?\nwindow closed\r?\nfirmware-disk\r?\ncheckpoint/);
  });
  test('stage はきれいな状態から解像度と見た目を変え、確かめてから撮影用のチェックポイントを取る', { skip }, async t => {
    const f = fixture(t); const r = await start(f.env, ['stage', 't1']).done; assert.equal(r.code, 0, r.stderr);
    const log = fs.readFileSync(f.log, 'utf8').split(/\r?\n/).filter(x => /^(restore|shutdown|display|policy|guest|restart|checkpoint)/.test(x));
    assert.deepEqual(log, ['restore clean', 'shutdown', 'display 3840 x 2160', 'policy', 'guest staging-look.ps1 interactive=True hidden=False args=200', 'restart',
      'guest staging-check.ps1 interactive=True hidden=False args=3840,2160,200', 'checkpoint staging (new)']);
    assert.equal(status(f.env).slots[0].state, 'free');
  });
  test('stage は確かめに失敗したらチェックポイントを取らない', { skip }, async t => {
    const f = fixture(t); const r = await start({ ...f.env, TEST_CODE: '1' }, ['stage', 't1']).done;
    assert.equal(r.code, 1); assert.doesNotMatch(fs.readFileSync(f.log, 'utf8'), /checkpoint/); assert.equal(status(f.env).slots[0].state, 'free');
  });
  test('run -Staging は撮影用のチェックポイントから、窓を出さずに Interactive で流す', { skip }, async t => {
    const f = fixture(t); const r = await start(f.env, ['run', 't1', '-Staging', '-Out', path.join(f.root, 'out'), '-GuestScript', f.guest]).done;
    assert.equal(r.code, 0, r.stderr); const log = fs.readFileSync(f.log, 'utf8');
    assert.match(log, /restore staging/); assert.match(log, /guest guest\.ps1 interactive=True hidden=True/);
  });
  test('run -Staging は撮影用のチェックポイントが無ければ stage を案内して鍵を取らない', { skip }, async t => {
    const f = fixture(t); const r = await start({ ...f.env, TEST_MISSING_CHECKPOINT: 'staging' }, ['run', 't1', '-Staging', '-GuestScript', f.guest]).done;
    assert.equal(r.code, 1); assert.match(r.stderr, /vm\.ps1 stage t1/); assert.equal(status(f.env).slots[0].state, 'free');
  });
  test('variant はきれいな状態から起動し、manualStep の手順を待ってから別のチェックポイントを取る', { skip }, async t => {
    const f = fixture(t); const r = await start(f.env, ['variant', 't4', 'sac']).done; assert.equal(r.code, 0, r.stderr);
    const log = fs.readFileSync(f.log, 'utf8').split(/\r?\n/).filter(x => /^(restore|window$|checkpoint)/.test(x));
    assert.deepEqual(log, ['restore clean', 'window', 'checkpoint sac (new)']); assert.match(r.stdout, /SAC をオンにする/);
    assert.equal(status(f.env).slots[0].state, 'free');
  });
  test('variant は設定の variants にない名前なら、綴りの大文字と小文字だけが違っても鍵を取らない', { skip }, async t => {
    const f = fixture(t);
    for (const args of [['variant', 't1', 'sac'], ['variant', 't4', 'SAC']]) {
      const r = await start(f.env, args).done;
      assert.equal(r.code, 1); assert.match(r.stderr, /variants にありません/); assert.ok(!fs.existsSync(f.log)); assert.equal(status(f.env).slots[0].state, 'free');
    }
  });
  test('variants の名前は、きれいな状態のチェックポイントや、大文字と小文字だけが違うほかの名前と同じにできない', { skip }, async t => {
    const f = fixture(t);
    for (const [vm, name] of [['t5', 'clean'], ['t6', 'SAC']]) {
      const r = await start(f.env, ['setup', vm]).done;
      assert.equal(r.code, 1); assert.match(r.stderr, new RegExp(`variants の名前 ${name}`)); assert.ok(!fs.existsSync(f.log));
    }
  });
  test('setup はきれいな状態を作り直したら、variants のチェックポイントも消す', { skip }, async t => {
    const f = fixture(t); const r = await start({ ...f.env, TEST_STAGING_EXISTS: '1' }, ['setup', 't4']).done; assert.equal(r.code, 0, r.stderr);
    assert.match(fs.readFileSync(f.log, 'utf8'), /checkpoint clean \(new\)\r?\nremove staging\r?\nremove sac/); assert.match(r.stdout, /vm\.ps1 variant t4 sac/);
  });
  test('run -Variant はそのチェックポイントから流し、無ければ variant を案内して鍵を取らない', { skip }, async t => {
    const f = fixture(t); const r = await start(f.env, ['run', 't4', '-Variant', 'sac', '-Out', path.join(f.root, 'out'), '-GuestScript', f.guest]).done;
    assert.equal(r.code, 0, r.stderr); assert.match(fs.readFileSync(f.log, 'utf8'), /restore sac/);
    const g = fixture(t); const missing = await start({ ...g.env, TEST_MISSING_CHECKPOINT: 'sac' }, ['run', 't4', '-Variant', 'sac', '-GuestScript', g.guest]).done;
    assert.equal(missing.code, 1); assert.match(missing.stderr, /vm\.ps1 variant t4 sac/); assert.equal(status(g.env).slots[0].state, 'free');
  });
  test('run は -Staging と -Variant を一緒に受けない', { skip }, async t => {
    const f = fixture(t); const r = await start(f.env, ['run', 't4', '-Staging', '-Variant', 'sac', '-GuestScript', f.guest]).done; assert.equal(r.code, 2);
  });
});
// vm.ps1 は読み込むとコマンドを実行するので、names の関数だけを取り出し、続けて body を流して、出力の行を返す
function linesOf(t, names, body, options = {}) {
  const f = fixture(t), script = path.join(f.root, 'body.ps1');
  fs.writeFileSync(script, `\ufeff
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$ast = [Management.Automation.Language.Parser]::ParseFile($args[0], [ref]$null, [ref]$null)
foreach ($fn in ${names.map(name => `'${name}'`).join(', ')}) { . ([scriptblock]::Create($ast.Find({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $fn }.GetNewClosure(), $true).Extent.Text)) }
${body}`);
  const r = spawnSync('pwsh', ['-NoProfile', '-File', script, runner], { env: f.env, encoding: 'utf8', ...options });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim().split(/\r?\n/);
}
test('VM へのコピーは共有違反のときだけ送り直し、直らなければ止める', { skip }, t => {
  // Copy-Item と待ちを偽物にする
  const lines = linesOf(t, ['Copy-ToGuest', 'Invoke-SharedCopy'], `
function Start-Sleep { }
function Copy-Item { param($ToSession, $LiteralPath, $Destination, [switch]$Recurse, [switch]$Force) $script:calls++; if ($script:calls -le $script:failures) { throw $script:failure } }
function Get-Failure($outer, $inner) {
    $e = [Exception]::new('x')
    $e | Add-Member SerializedRemoteException ([pscustomobject]@{ HResult = $outer; InnerException = [pscustomobject]@{ HResult = $inner } })
    return $e
}
$busy = -2147024864
foreach ($case in @(
    @('内側', (Get-Failure -2146233087 $busy), 2), @('遠隔', (Get-Failure $busy 0), 2), @('手元', [IO.IOException]::new('x', $busy), 2),
    @('ほか', (Get-Failure -2146233087 -2147024893), 9), @('直らない', (Get-Failure $busy 0), 9))) {
    $name, $script:failure, $script:failures = $case; $script:calls = 0; $result = 'ok'
    try { Copy-ToGuest 'fake' 'a' 'b' 3>$null } catch { $result = 'throw' }
    "$name $result $($script:calls)"
}
`);
  assert.deepEqual(lines, ['内側 ok 3', '遠隔 ok 3', '手元 ok 3', 'ほか throw 1', '直らない throw 5']);
});
// タスクを登録する偽物。ホストの充電器が抜けていても始まり、途中で抜けても止まらない設定を渡さなければ失敗する
const batterySafeTask = `function New-ScheduledTaskSettingsSet { param($ExecutionTimeLimit, [switch]$AllowStartIfOnBatteries, [switch]$DontStopIfGoingOnBatteries)
    if (-not ($AllowStartIfOnBatteries -and $DontStopIfGoingOnBatteries)) { throw 'バッテリーで止まる設定です' }; '設定' }
function Register-ScheduledTask { param($TaskName, $Action, $Principal, $Settings, $User, $RunLevel, [switch]$Force) if ($Settings -ne '設定') { throw '設定が渡っていません' } }`;
test('Windows Update のタスクも、ホストの充電器が抜けても止まらない設定で登録する', { skip, timeout: 60000 }, t => {
  // VM の中で実行する部分をこのプロセスで実行し、ファイルとタスクを偽物にする
  const lines = linesOf(t, ['Update-Guest'], `
function ConvertTo-EncodedCommand { 'fake' }
function Open-GuestSession { 'fake' }
function Close-GuestSession { }
function Invoke-Command { param($Session, $ArgumentList = @(), [Parameter(Position = 0)]$ScriptBlock) & $ScriptBlock @ArgumentList }
function Remove-Item { }
function Test-Path { $true }
function Get-Content { '{ "count": 0, "titles": [] }' }
function Start-Sleep { }
function New-ScheduledTaskAction { }
${batterySafeTask}
function Start-ScheduledTask { $script:started = $true }
function Get-ScheduledTask { [pscustomobject]@{ State = 'Ready' } }
function Unregister-ScheduledTask { param($TaskName, [switch]$Confirm) }
$credential = [pscredential]::new('tester', [securestring]::new())
try { Update-Guest 'vm' $credential 1 6>$null; "ok $started" } catch { $_.Exception.Message }
`, { timeout: 50000 });
  assert.deepEqual(lines, ['ok True']);
});
test('VM の時計が途中で変わっても、期限と終わりを経過時間とタスクの結果で決める', { skip, timeout: 60000 }, t => {
  // VM の中で実行する部分をこのプロセスで実行し、時計・ファイル・プロセス・タスクを偽物にする。偽物は C:\vm-checks にもタスクにも触れない
  const lines = linesOf(t, ['Invoke-GuestRun'], `
function Get-Date { [datetime]::Now.AddHours($script:shift) }
function Copy-ToGuest { }
function Join-Path { 'fake' }
function Invoke-Command { param($Session, $ArgumentList, [Parameter(Position = 0)]$ScriptBlock)
    $script:step++
    if ($script:step -eq 1) { 'fake' } elseif ($script:step -eq 2) { 0 } else { & $ScriptBlock @ArgumentList } }
function Set-Content { }
function Get-Content { '7' }
function Test-Path { $script:polls -ge $script:finishAt }
function Get-Process { param($Name) if ($Name -eq 'explorer') { [pscustomobject]@{ SessionId = 1; UserName = 'VM\\tester' } } }
function Start-Process { [pscustomobject]@{ HasExited = $false; Id = 0 } }
function taskkill.exe { }
function New-ScheduledTaskAction { }
function New-ScheduledTaskPrincipal { }
${batterySafeTask}
function Unregister-ScheduledTask { }
function Stop-ScheduledTask { }
function Start-ScheduledTask { $script:ranAt = Get-Date }
# 1回目は始まる前、2回目からは実行中か、結果を書かずに終わった後
function Get-ScheduledTask { [pscustomobject]@{ State = if ($script:polls -ge 1 -and -not $script:dies) { 'Running' } else { 'Ready' } } }
function Get-ScheduledTaskInfo {
    if ($script:polls -lt 1) { [pscustomobject]@{ LastRunTime = [datetime]'1999-11-30'; LastTaskResult = 267011 } }
    else { [pscustomobject]@{ LastRunTime = $script:ranAt.AddHours($script:jump); LastTaskResult = if ($script:dies) { 1 } else { 267009 } } } }
# 1回目の待ちで時計を変える。LastRunTime もずらすのは、タスクを始めてから動き出すまでに時計が変わった形
function Start-Sleep { param($Seconds) Microsoft.PowerShell.Utility\\Start-Sleep -Milliseconds 20; if ($Seconds -eq 2) { $script:polls++; $script:shift = $script:jump }; if ($script:polls -gt 200) { throw '終わりません' } }
foreach ($case in @(
    @('進む', $false, 10, 3, $false, 20), @('進む・Interactive', $true, 10, 3, $false, 20), @('戻る・Interactive', $true, -10, 3, $false, 20),
    @('戻って結果なし', $true, -10, 100000, $true, 5), @('進んで結果なし', $true, 10, 100000, $true, 5), @('戻って期限切れ', $false, -10, 100000, $false, 1))) {
    $name, $interactive, $script:jump, $script:finishAt, $script:dies, $seconds = $case
    $script:step = 0; $script:polls = 0; $script:shift = 0
    $end = [datetime]::Now.AddSeconds($seconds)
    try { $result = Invoke-GuestRun 'fake' 'vm' 'tester' 'g.ps1' '' @() @() $interactive $end $end 6>$null } catch { $result = $_.Exception.Message }
    "$name $result"
}
`, { timeout: 50000 });
  assert.deepEqual(lines, ['進む 7', '進む・Interactive 7', '戻る・Interactive 7',
    '戻って結果なし VM のタスクが結果を書かずに終わりました: 1', '進んで結果なし VM のタスクが結果を書かずに終わりました: 1', '戻って期限切れ タイムアウト: VM の中の確認']);
});
