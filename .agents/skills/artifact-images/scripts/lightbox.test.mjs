// 実際のブラウザーで lightbox.js の動きを確認する。Playwright は依存に持たないので、環境変数で渡す（無ければ飛ばす）:
//   PLAYWRIGHT_MODULE=<playwright か playwright-core のフォルダー> node --test lightbox.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { after, before, test } from 'node:test';

const modulePath = process.env.PLAYWRIGHT_MODULE;
const options = { skip: modulePath ? false : 'PLAYWRIGHT_MODULE が無い', timeout: 60_000 };
const script = readFileSync(new URL('./lightbox.js', import.meta.url), 'utf8');

const picture = (width, height, color) => `data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="${color}"/></svg>`)}`;

// button・img・dialog への指定は、部品がページの CSS の影響を受けないことを見るため。
const pageHtml = (background) => `<!DOCTYPE html><html lang="ja"><head><meta name="viewport" content="width=device-width"><style>
  :root { color-scheme: light dark; } body { margin: 16px; ${background} } img { width: 120px; border-radius: 40px; } button { display: none; } dialog { opacity: 0; }
</style></head><body>
<div data-zoom-group id="pair">
  <figure><img id="before" alt="前の画面" src="${picture(2400, 1600, 'teal')}"><figcaption>変更前</figcaption></figure>
  <img id="after" alt="変更後" src="${picture(3000, 2000, 'navy')}">
</div>
<img id="single" alt="単独" src="${picture(2000, 3000, 'maroon')}">
<img id="small" alt="小さい" src="${picture(60, 40, 'olive')}">
<img id="decor" alt="" src="${picture(60, 40, 'gray')}">
<a href="#linked"><img id="link" alt="リンク" src="${picture(60, 40, 'gray')}"></a>
<div data-no-zoom><img id="off" alt="対象外" src="${picture(60, 40, 'gray')}"></div>
<div style="height: 2000px"></div>
<script>function render() { return 'page'; } const nativeOpen = window.open; window.pageEvents = []; for (const type of ['click', 'keydown']) document.addEventListener(type, () => pageEvents.push(type));</script>
<script>${script}</script></body></html>`;

const browsers = {};
before(async () => {
  if (!modulePath) return;
  const playwright = createRequire(import.meta.url)(modulePath);
  for (const name of ['chromium', 'webkit', 'firefox']) browsers[name] = await playwright[name].launch();
});
after(() => Promise.all(Object.values(browsers).map((browser) => browser.close())));

async function open(t, name, context = {}, background = 'background: rgb(250, 240, 230);') {
  const page = await (await browsers[name].newContext({ viewport: { width: 1000, height: 700 }, ...context })).newPage();
  t.after(() => page.context().close());
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.setContent(pageHtml(background));
  const ui = {
    dialog: page.locator('dialog'),
    image: page.locator('dialog img'),
    stage: page.locator('dialog .stage'),
    caption: page.locator('dialog .caption'),
    count: page.locator('dialog .count'),
    button: (label) => page.locator('dialog button', { hasText: label }),
  };
  // 読み込みが終わり、切り替えのボタンまで描かれるのを待つ。
  const imageWidth = async () => Math.round((await ui.image.boundingBox()).width);
  const loaded = async () => {
    await page.waitForFunction(() => {
      const image = document.body.lastElementChild.shadowRoot?.querySelector('img');
      return image?.complete && image.naturalWidth > 0 && image.clientWidth > 0;
    });
    // complete は、部品の load の処理より先に真になりうる。
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => setTimeout(done))));
  };
  // 表示している範囲の中央が、画像の何割の所か。
  const place = async () => {
    const view = await ui.stage.boundingBox();
    const image = await ui.image.boundingBox();
    return [(view.x + view.width / 2 - image.x) / image.width, (view.y + view.height / 2 - image.y) / image.height];
  };
  const scroll = () => ui.stage.evaluate((el) => ({ left: el.scrollLeft, top: el.scrollTop }));
  return { page, ui, errors, loaded, scroll, place, imageWidth };
}

for (const name of ['chromium', 'webkit', 'firefox']) {
  test(`${name}: マウスで開き、実際のサイズに切り替え、つかんで動かし、3つの方法で閉じる`, options, async (t) => {
    const { page, ui, errors, loaded, scroll, imageWidth } = await open(t, name);
    await page.click('#before');
    await loaded();
    assert.equal(await ui.caption.textContent(), '変更前');
    const fit = await ui.image.boundingBox();
    const stage = await ui.stage.boundingBox();
    assert.ok(fit.width <= stage.width + 1 && fit.height <= stage.height + 1, '画面に収まる');
    assert.ok(Math.abs(fit.width / fit.height - 1.5) < 0.02, '縦横比を保つ');

    // 画像の左上寄りを押すと、押した所を中心にせず、その点を動かさずに拡大する。
    await page.mouse.click(fit.x + fit.width * 0.25, fit.y + fit.height * 0.25);
    assert.equal(await imageWidth(), 2400);
    const zoomed = await ui.image.boundingBox();
    assert.ok(Math.abs((fit.x + fit.width * 0.25 - zoomed.x) / 2400 - 0.25) < 0.01, '押した点が動かない');

    const start = await scroll();
    await page.mouse.move(500, 350);
    await page.mouse.down();
    await page.mouse.move(400, 300, { steps: 4 });
    await page.mouse.up();
    const moved = await scroll();
    assert.deepEqual([moved.left - start.left, moved.top - start.top], [100, 50]);
    assert.equal(await imageWidth(), 2400, 'つかんで離しても縮まない');

    await ui.button('画面に合わせる').click();
    assert.ok(await imageWidth() < 1000);

    await ui.button('閉じる').click();
    assert.equal(await ui.dialog.isVisible(), false);

    await page.click('#single');
    await loaded();
    assert.equal(await ui.button('次へ').isVisible(), false, '組でない画像には前後が無い');
    const area = await ui.stage.boundingBox();
    await page.mouse.click(area.x + 5, area.y + area.height / 2);
    assert.equal(await ui.dialog.isVisible(), false, '外側で閉じる');

    await page.click('#single');
    await page.keyboard.press('Escape');
    assert.equal(await ui.dialog.isVisible(), false, 'Esc で閉じる');
    await page.waitForFunction(() => document.documentElement.style.overflow === '');
    assert.deepEqual(await page.evaluate(() => window.pageEvents), [], 'ページのクリックの処理を動かさない');
    assert.deepEqual(await page.evaluate(() => [render(), window.open === nativeOpen]), ['page', true], 'ページの関数を上書きしない');
    assert.deepEqual(errors, []);
  });

  test(`${name}: 組の画像は、実際のサイズと見ている場所を保って前後へ移る`, options, async (t) => {
    const { page, ui, loaded, place, imageWidth } = await open(t, name);
    await page.click('#before');
    await loaded();
    assert.equal(await ui.count.textContent(), '1 / 2');
    await ui.button('実際のサイズ').click();
    await ui.stage.evaluate((el) => el.scrollTo(700, 400));
    const seen = await place();
    await ui.button('次へ').click();
    await loaded();
    assert.equal(await ui.caption.textContent(), '変更後');
    assert.equal(await ui.count.textContent(), '2 / 2');
    assert.equal(await imageWidth(), 3000);
    const now = await place();
    assert.ok(Math.abs(now[0] - seen[0]) < 0.002 && Math.abs(now[1] - seen[1]) < 0.002, `${seen} → ${now}`);
    await page.keyboard.press('ArrowRight');
    assert.equal(await ui.count.textContent(), '1 / 2', '最後の次は最初');
    await page.keyboard.press('ArrowLeft');
    assert.equal(await ui.count.textContent(), '2 / 2');
  });

  test(`${name}: キーボードだけで開いて閉じ、フォーカスが元の画像に戻る`, options, async (t) => {
    const { page, ui, loaded, scroll } = await open(t, name);
    for (const key of ['Enter', ' ']) {
      await page.focus('#before');
      await page.keyboard.press(key);
      await loaded();
      assert.equal(await ui.dialog.isVisible(), true, `${key} で開く`);
      await page.keyboard.press('Enter');
      assert.equal(await ui.dialog.isVisible(), false, '閉じるボタンにフォーカスがある');
      assert.equal(await page.evaluate(() => document.activeElement.id), 'before');
    }
    await page.keyboard.press('Enter');
    await loaded();
    await ui.button('実際のサイズ').waitFor();
    await ui.button('実際のサイズ').press('Enter');
    await ui.stage.focus();
    const before = await scroll();
    await page.keyboard.press('ArrowRight');
    await page.waitForFunction((left) => document.body.lastElementChild.shadowRoot.querySelector('.stage').scrollLeft > left, before.left);
    assert.equal(await ui.count.textContent(), '1 / 2', '画像の所では、左右のキーはスクロール');
    assert.deepEqual(await page.evaluate(() => window.pageEvents.filter((type) => type === 'keydown')), [], 'ページのキー操作を動かさない');
  });

  test(`${name}: 対象と名前。小さい画像には切り替えを出さず、後から足した画像も開ける`, options, async (t) => {
    const { page, ui, loaded } = await open(t, name);
    assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('img[data-zoomable]')].map((el) => el.id)), ['before', 'after', 'single', 'small']);
    assert.equal(await page.getAttribute('#single', 'aria-label'), '単独を大きく表示');
    for (const id of ['decor', 'link', 'off']) {
      await page.click(`#${id}`);
      assert.equal(await ui.dialog.isVisible(), false, id);
    }
    await page.click('#small');
    await loaded();
    assert.equal(await ui.button('実際のサイズ').isVisible(), false);
    assert.equal(await ui.image.evaluate((el) => getComputedStyle(el).backgroundColor), 'rgb(250, 240, 230)', '透過した所はページの色');
    await page.keyboard.press('Escape');
    await page.evaluate((src) => { document.querySelector('#pair').insertAdjacentHTML('beforeend', `<img id="late" alt="後から" src="${src}">`); }, picture(2400, 1600, 'black'));
    await page.waitForSelector('#late[data-zoomable]');
    await page.click('#late');
    assert.equal(await ui.count.textContent(), '3 / 3');
  });
}

for (const name of ['chromium', 'webkit']) {
  test(`${name}: 2回読み込んでも1枚だけ開き、押し続けた Enter や、外側で離したドラッグでは閉じない`, options, async (t) => {
    const { page, ui, loaded } = await open(t, name);
    await page.addScriptTag({ content: script });
    await page.focus('#single');
    await page.keyboard.down('Enter');
    await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    await loaded();
    assert.equal(await page.locator('dialog[open]').count(), 1);
    const image = await ui.image.boundingBox();
    const stage = await ui.stage.boundingBox();
    await page.mouse.move(image.x + 20, image.y + 20);
    await page.mouse.down();
    await page.mouse.move(stage.x + 10, image.y + 20, { steps: 3 });
    await page.mouse.up();
    assert.equal(await ui.dialog.isVisible(), true);
  });

  test(`${name}: 遅い画像・読み込めない画像・隠れた画像・広げて見せていた画像`, options, async (t) => {
    const { page, ui, loaded } = await open(t, name);
    // 応答を返すまで読み込みが終わらない画像と、必ず失敗する画像。
    let respond;
    const held = new Promise((resolve) => { respond = resolve; });
    await page.route('http://images.test/**', async (route) => {
      if (route.request().url().endsWith('broken.svg')) return route.abort();
      await held;
      return route.fulfill({ contentType: 'image/svg+xml', body: decodeURIComponent(picture(2400, 1600, 'black').split(',')[1]) });
    });
    await page.evaluate((src) => {
      document.querySelector('#pair').insertAdjacentHTML('beforeend', `
        <img id="hidden" alt="隠れた画像" src="${src}" style="display: none">
        <img alt="遅い" src="http://images.test/slow.svg"><img alt="壊れた" src="http://images.test/broken.svg">`);
      document.body.insertAdjacentHTML('afterbegin', `<img id="wide" alt="広げた" src="${src}" style="width: 600px">`);
    }, picture(300, 200, 'black'));
    await page.waitForSelector('#wide[data-zoomable]');

    await page.click('#after');
    await loaded();
    assert.equal(await ui.count.textContent(), '2 / 4', '隠れた画像を数えない');
    await ui.button('次へ').click();
    assert.equal(await ui.caption.textContent(), '遅い');
    assert.equal(await ui.image.evaluate((el) => getComputedStyle(el).visibility), 'hidden', '届くまで前の画像を見せない');
    respond();
    await page.waitForFunction(() => getComputedStyle(document.body.lastElementChild.shadowRoot.querySelector('img')).visibility === 'visible');
    await ui.button('次へ').click();
    await page.waitForFunction(() => document.body.lastElementChild.shadowRoot.querySelector('.caption').textContent.includes('読み込めませんでした'));
    assert.equal(await ui.button('実際のサイズ').isVisible(), false);
    await page.keyboard.press('Escape');

    await page.click('#wide');
    await loaded();
    assert.equal(Math.round((await ui.image.boundingBox()).width), 600, 'ページで見えていたより小さくしない');
  });

  test(`${name}: body がスクロールするページでも、閉じると元の位置に戻る`, options, async (t) => {
    const { page, ui, loaded } = await open(t, name, {}, 'height: 100%; overflow-x: hidden;');
    await page.addStyleTag({ content: 'html { height: 100%; }' });
    const position = () => page.evaluate(() => [document.documentElement.scrollTop, document.body.scrollTop]);
    await page.evaluate(() => window.scrollTo(0, 300));
    const before = await position();
    assert.equal(Math.max(...before), 300);
    await page.evaluate(() => document.querySelector('#single').click());
    await loaded();
    await ui.button('閉じる').click();
    await page.waitForFunction(() => document.documentElement.style.overflow === '');
    assert.deepEqual(await position(), before);
  });
}

test('スマートフォンの幅とタッチで、はみ出さず、押す所が 44px 以上ある', options, async (t) => {
  for (const [name, colorScheme] of [['chromium', 'light'], ['webkit', 'dark']]) {
    const { page, ui, loaded } = await open(t, name, { viewport: { width: 320, height: 568 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2, colorScheme });
    await page.tap('#after');
    await loaded();
    for (const label of ['閉じる', '前へ', '次へ', '実際のサイズ']) {
      const box = await ui.button(label).boundingBox();
      assert.ok(box.width >= 44 && box.height >= 44, `${label} の大きさ`);
      assert.ok(box.x >= 0 && box.x + box.width <= 320 && box.y >= 0 && box.y + box.height <= 568, `${label} が画面の中`);
    }
    assert.ok((await ui.count.boundingBox()).height < 30, '枚数が折れない');
    const boxes = await Promise.all(['前へ', '次へ', '実際のサイズ'].map((label) => ui.button(label).boundingBox()));
    assert.ok(boxes.every((box, i) => i === 0 || (box.y === boxes[0].y && box.x >= boxes[i - 1].x + boxes[i - 1].width)), 'ボタンが1列に並び、重ならない');
    await ui.image.tap();
    await page.waitForFunction(() => document.body.lastElementChild.shadowRoot.querySelector('img').clientWidth === 3000);
    await ui.button('閉じる').tap();
    await ui.dialog.waitFor({ state: 'hidden' });
  }
});

test('明暗のどちらでも、拡大表示の背景は暗く、透過した画像の下はページと同じ色になる', options, async (t) => {
  for (const [colorScheme, background, expected] of [
    ['light', '', 'rgb(255, 255, 255)'], ['dark', '', 'rgb(18, 18, 18)'], ['light', 'background: rgb(0, 0, 0);', 'rgb(0, 0, 0)'],
  ]) {
    const { page, ui, loaded } = await open(t, 'chromium', { colorScheme }, background);
    await page.click('#single');
    await loaded();
    assert.equal(await ui.dialog.evaluate((el) => getComputedStyle(el).backgroundColor), 'rgb(27, 27, 27)');
    assert.equal(await ui.image.evaluate((el) => getComputedStyle(el).backgroundColor), expected);
  }
});
