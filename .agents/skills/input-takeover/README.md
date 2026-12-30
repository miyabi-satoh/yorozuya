# input-takeover

同じマシンで動く複数のエージェントのセッションが、キーボード・マウス・フォーカスを同時に奪い合って、クリックや入力が互いのウィンドウに入るのを防ぐ。奪う前にユーザーの承認を取り、マシンに1つの鍵（[machine-locks](../machine-locks/README.md) の input の鍵）を置き、終わったら外してユーザーに通知する。

## 読む前に

- **[machine-locks](../machine-locks/README.md) が隣のフォルダーに必要。** mod は鍵を machine-locks の `scripts/locks.cjs` で扱う。なければ、入力を奪う操作をすべて止める
- **mod は Claude Code 用。** Claude Code の function hooks（早期アクセスの API）に頼っていて、バージョンごとに変わりうる。Claude Code 2.1.332 で確認した。`SKILL.md` の手順そのものは、ほかのエージェントでも読める
- **mod が見分けるのは、コマンドの名前と API の名前だけ。** `osascript`（`-e` に書いた JavaScript で読むだけのものを除く）・`cliclick`・`xdotool`・`screencapture`（ウィンドウか範囲を指して撮るだけのものを除く）と、PowerShell の SendKeys・SendInput・マウスの API（`SetCursorPos`・`mouse_event`）・窓を前に出す API（`AppActivate`・`SetForegroundWindow`）・UI Automation。スクリプトの中で使うものは見分けられないので、`SKILL.md` の手順で自分で鍵を置く
- **鍵は、鍵を見るセッションどうしのかち合いだけを減らす。** 鍵を見ないエージェントやユーザーの手元の操作には効かない

## できること

- 入力を奪う操作の前に、何をどのくらいの時間奪うかと、その間にユーザーがしてよいこと・いけないことを会話で伝え、短い問いのダイアログで承認を取る（通知が届くので、席を外していても気づける）。承認から10分のうちは、鍵を持ったまま別の操作に移るときに問い直さない
- 鍵のない入力を奪う操作と、ほかのセッションの鍵が効いている間の操作を止める
- 鍵を返したとき・持ち主のセッションが終わったとき・異常終了したとき・見込みの時間を過ぎたときに、会話・toast・OS の通知でユーザーに伝える（同じマシンの1つのセッションだけが出す）
- 起動し直したセッションが、前の自分（同じ作業フォルダのセッション）の鍵を引き継ぐ
- 環境ごとの注意（キーボードとマウスをほかのマシンと共有しているなど）を、設定ファイルから、ユーザーに伝える文とセッションへの注意に出す

## 使い方

1. `.agents/skills/input-takeover/` と `.agents/skills/machine-locks/` を、使う側の skill のディレクトリ（Claude Code なら `~/.claude/skills/`）に symlink で置く
2. mod を使うなら、`mod/` をプラグインのフォルダーとして読み込ませる（`claude --plugin-dir <このディレクトリ>/mod`、または `~/.claude/settings.json` の `env` の `CLAUDE_CODE_PLUGIN_DIRS`）。新しく追加した mod は、実行中のセッションには、起動し直すまで読み込まれない
3. 環境ごとの注意があれば、`~/.claude/input-takeover-rules.json` に書く（書き方は `SKILL.md` の「環境ごとの注意」）。なければ、このマシンのキーボードとマウスに触れないでもらうことだけを伝える

## 内容

| | |
| --- | --- |
| `SKILL.md` | 手順 |
| `mod/` | 鍵のツール・止める見張り・通知（テストは `claude plugin test mod`） |
