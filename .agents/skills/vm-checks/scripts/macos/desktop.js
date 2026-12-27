// VM の中のデスクトップに出るものを、アクセシビリティで片付ける (vm.sh が tart exec で osascript に流す)
//   osascript -l JavaScript - allow-capture <秒>   画面収録の再確認の「許可」を押す (その秒数待っても出なければ none)
//   osascript -l JavaScript - close-notifications  出ている通知を閉じる
// 文字は英語 (画像のまま) と日本語 (撮影の VM) の両方で探す
function elements(w) { try { return w.entireContents(); } catch (e) { return []; } }
function textOf(e) { try { return e.value() || e.name() || ''; } catch (_) { try { return e.name() || ''; } catch (__) { return ''; } } }

// 動いているか。FIX: 動いていないプロセスの窓を System Events に聞くと、VM では1回に数秒かかるので、先に見る
function running(name) {
  const app = Application.currentApplication();
  app.includeStandardAdditions = true;
  try { app.doShellScript(`pgrep -x ${name}`); return true; } catch (e) { return false; }
}

function allowCapture(se, seconds) {
  // 再確認は UserNotificationCenter が出す。窓に tart-guest-agent の名前があるものだけを押す
  const p = se.processes.byName('UserNotificationCenter');
  for (let i = 0; i < seconds * 2; i++) {
    let windows = [];
    if (running('UserNotificationCenter')) { try { windows = p.windows(); } catch (e) {} }
    for (const w of windows) {
      const els = elements(w);
      if (!els.some((e) => /tart-guest-agent/.test(textOf(e)))) continue;
      for (const e of els) {
        try { if (e.role() === 'AXButton' && /^(Allow|許可)$/.test(e.name() || '')) { e.click(); return 'allowed'; } } catch (_) {}
      }
    }
    delay(0.5);
  }
  return 'none';
}

function closeNotifications(se) {
  let closed = 0;
  for (const w of se.processes.byName('NotificationCenter').windows()) {
    for (const e of elements(w)) {
      try {
        for (const a of e.actions()) {
          if (/close|閉じる/i.test(`${a.name()} ${a.description()}`)) { a.perform(); closed++; }
        }
      } catch (_) {}
    }
  }
  return `closed ${closed}`;
}

function run(argv) {
  const se = Application('System Events');
  if (argv[0] === 'allow-capture') return allowCapture(se, Number(argv[1]));
  if (argv[0] === 'close-notifications') return closeNotifications(se);
  throw new Error('allow-capture か close-notifications');
}
