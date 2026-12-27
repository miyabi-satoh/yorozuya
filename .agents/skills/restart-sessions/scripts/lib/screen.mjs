// 画面末尾の選択式の問いを見つける。
export function dialogOpen(screen) {
  if (screen === null) return false;
  return screen.split("\n").filter((line) => line.trim() !== "").slice(-3).some((line) => /Esc to cancel/.test(line));
}

// 画面を読んで止まるときの文。hc 版と Herdr 版で同じ文にし、場所の呼び名（unit: 端末・ペイン）だけを変える。
export const DIALOG_STOP_MESSAGE = '選択式の問い（確認画面）が開いている';

export const backgroundStopMessage = (where, hint) =>
  `${where} のモードラインに「${hint}」と出ている。対象の自己申告と食い違っていないか確かめること。` +
  `対象に TaskStop で止めてもらい、モードラインから消えたのを確かめて同じ引数で呼び直す。` +
  `--allow-background は、対象がセッションを終えても動かし続けたいと明言した独立したプロセスにだけ使う`;

export const selfBackgroundStopMessage = (hint, unit) =>
  `自分のモードラインに「${hint}」と出ている。Monitor を TaskStop で止め、走らせ直すコマンドを資料に書いたか確かめること。` +
  `--allow-background は、${unit}を閉じても動き続けると確かめた独立したプロセスにだけ使う（Monitor やシェルは${unit}と一緒に止まる）`;

export const draftUnreadableMessage = (where, unit, error) =>
  `${where} の入力欄を読めない（${error || '枠が見つからない'}）。書きかけがあるかもしれないので止まる。${unit}を見ること`;

export const draftPresentMessage = (where, draft) =>
  `${where} の入力欄に書きかけがある（「${draft.replace(/\s+/g, ' ').slice(0, 40)}」）。ユーザーが打っている最中かもしれないので止まる。送信されるか消えてから呼び直す`;
