# artifact-images

Claude Code のアーティファクトなど、HTML のページに載せた画像を、クリックやタップで大きく表示できるようにする部品（`scripts/lightbox.js`）と、使い方の手順。

## 読む前に

- **依存はない。** 1つの JavaScript のファイルを読み込むだけで効く。ページの CSS とは分けてある（Shadow DOM）
- **対象は `<img>` だけ。** CSS の背景・インラインの SVG・canvas は大きく表示できない
- **新しめのブラウザーが必要。** `<dialog>`・Shadow DOM・`ResizeObserver` を使う。確認したのは、macOS の Playwright 1.66.1 の Chromium・WebKit・Firefox（Chromium と WebKit は、別のサイトに置いた sandbox 付きの iframe の中でも）と、claude.ai で開いたアーティファクト。iPhone・Android の実機では確認していない

## できること

- 画像を押すと、ページの中で画面いっぱいに開く。画面に収めた表示と実際のサイズ（画像の1画素を CSS の 1px にした大きさ）を、ボタンか画像を押して切り替える。実際のサイズでは、スクロールかマウスでつかんで動かす
- 「閉じる」のボタン・Esc・画像の外側のクリックで閉じる
- 組にした画像は、開いたまま「前へ」「次へ」のボタンか左右の矢印キーで移る。実際のサイズで見ている場所は、移っても保つ
- キーボードだけで使える（Tab で画像へ移り、Enter かスペースで開く。実際のサイズでは、画像の所にフォーカスを移すと矢印キーで画像の中を動ける）

## 使い方

画像を載せたページを作成する場面では、エージェントが description を見て自分で使う。手で使うなら、ページで `lightbox.js` を読み込み、見比べる画像を `data-zoom-group` を付けた要素に入れる（書き方は `SKILL.md`）。

## テスト

Playwright は依存に持たないので、手元にあるもののフォルダーを渡す。渡さなければ飛ばす。

```sh
PLAYWRIGHT_MODULE=<playwright-core のフォルダー> node --test scripts/lightbox.test.mjs
```

## 内容

| | |
| --- | --- |
| `SKILL.md` | 手順 |
| `scripts/lightbox.js` | 部品 |
| `scripts/lightbox.test.mjs` | ブラウザーでのテスト |
