// claude を動かしている端末の道具（hc・Herdr）を環境変数で見分ける。
// hc（herdr-core）の端末なら HC_TERMINAL_ID、Herdr の中なら HERDR_ENV=1 がある。
// hc を一番先に見る。hc の端末は hc の core を起動した環境を引き継ぐので、Herdr の中で起動した core の端末には HERDR_ENV=1 と
// HERDR_PANE_ID（core を起動したペインのもの）も入る（実測）。それを信じて Herdr の CLI を叩くと、別のペインに届く。
// どれでもなければ Herdr として扱う。どれでもないときに Herdr の CLI が失敗して止まるのは、分ける前と同じ。

export function backend() {
  if (process.env.HC_TERMINAL_ID) return 'hc';
  if (process.env.HERDR_ENV === '1') return 'herdr';
  return null;
}

export const isHc = () => backend() === 'hc';
