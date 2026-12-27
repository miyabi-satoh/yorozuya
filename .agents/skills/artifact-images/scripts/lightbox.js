// ページの画像を、クリック・タップ・Enter で大きく表示する部品。読み込むだけで効く（使い方は ../SKILL.md）。
//   <img alt="変更前"> … 対象。alt="" の画像、a・button・label・summary の中の画像、data-no-zoom の中の画像は外す
//   <div data-zoom-group>…</div> … 中の画像を組にし、開いたまま前後へ移れるようにする
// ADR: 表示を Shadow DOM に置く。どのページにも足すので、ページの CSS（button や img への指定）の影響を受けず、ページにも影響しないようにするため。
(() => {
  // 2回読み込まれても、1つだけ動かす。
  if (document.querySelector('style[data-lightbox]')) return;

  const SELECTOR = 'img:not([alt=""])';
  const EXCLUDED = 'a, button, label, summary, [data-no-zoom]';

  const host = document.createElement('div');
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `
<style>
  /* 画像の色を見誤らないよう、ページの明暗によらず無彩色の暗い背景にする。 */
  dialog { position: fixed; inset: 0; box-sizing: border-box; width: 100%; height: 100%; max-width: none; max-height: none; margin: 0; border: 0;
    padding: max(8px, env(safe-area-inset-top)) max(12px, env(safe-area-inset-right)) max(8px, env(safe-area-inset-bottom)) max(12px, env(safe-area-inset-left));
    color-scheme: dark; background: #1b1b1b; color: #f2f2f2; font: 16px/1.5 system-ui, sans-serif; text-align: start; }
  dialog[open] { display: flex; flex-direction: column; gap: 8px; }
  .bar { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
  .caption { min-width: 0; max-height: 4.5em; overflow: auto; overflow-wrap: anywhere; }
  .stage { flex: 1; min-height: 0; display: flex; overflow: auto; overscroll-behavior: contain; }
  img { display: block; flex: none; margin: auto; max-width: 100%; max-height: 100%; cursor: default; }
  .zoomable img { cursor: zoom-in; }
  .full img { max-width: none; max-height: none; cursor: zoom-out; }
  .pair { display: flex; align-items: center; gap: 12px; }
  .count { white-space: nowrap; }
  .toggle { margin-inline-start: auto; }
  .controls { flex-wrap: wrap; }
  button { flex: none; min-width: 44px; min-height: 44px; padding: 0 14px; border: 1px solid #8a8a8a; border-radius: 6px; background: #333; color: inherit; font: inherit; cursor: pointer; }
  @media (max-width: 400px) { .bar, .pair { gap: 8px; } button { padding: 0 10px; font-size: 14px; } }
  button:hover { background: #4a4a4a; }
  :focus-visible { outline: 3px solid #8ab4f8; outline-offset: 2px; }
  .stage:focus-visible { outline-offset: -3px; }
  [hidden] { display: none !important; }
</style>
<dialog aria-label="画像の拡大表示">
  <div class="bar"><div class="caption" aria-live="polite"></div><button type="button" class="close">閉じる</button></div>
  <div class="stage" tabindex="0" role="group" aria-label="画像"><img alt="" draggable="false"></div>
  <div class="bar controls">
    <div class="pair"><button type="button" class="prev" aria-label="前の画像">前へ</button><span class="count"></span><button type="button" class="next" aria-label="次の画像">次へ</button></div>
    <button type="button" class="toggle"></button>
  </div>
</dialog>`;
  const [dialog, caption, stage, img, pair, count, toggle, close] =
    ['dialog', '.caption', '.stage', 'img', '.pair', '.count', '.toggle', '.close'].map((s) => root.querySelector(s));

  let images = [];
  let index = 0;
  let full = false;
  let restore = null;

  const isPress = (event) => event.key === 'Enter' || event.key === ' ';
  const canZoom = (el) => el instanceof HTMLImageElement && el.matches(SELECTOR) && !el.closest(EXCLUDED);

  function captionOf(el) {
    const figure = el.closest('figure');
    const figcaption = figure?.querySelectorAll('img').length === 1 && figure.querySelector('figcaption')?.textContent.trim();
    return figcaption || el.alt;
  }

  // 透過した画像を、ページで見えていたのと同じ色の上に出す。半透明の色は、不透明な色に当たるまで重ねる。
  function backgroundOf(el) {
    const layers = [];
    for (let node = el; node; node = node.parentElement) {
      const color = getComputedStyle(node).backgroundColor;
      if (!/^rgba|\//.test(color)) return [...layers, color].join(', ');
      layers.push(`linear-gradient(${color}, ${color})`);
    }
    return [...layers, 'Canvas'].join(', ');
  }

  // 画面の点 (x, y) に、画像のどこ（0〜1）があるか。省けば表示している範囲の中央。
  function pointAt(x, y) {
    const view = stage.getBoundingClientRect();
    const rect = img.getBoundingClientRect();
    x ??= view.left + view.width / 2;
    y ??= view.top + view.height / 2;
    return { x, y, fx: rect.width ? (x - rect.left) / rect.width : 0.5, fy: rect.height ? (y - rect.top) / rect.height : 0.5 };
  }

  function scrollToPoint({ x, y, fx, fy }) {
    const rect = img.getBoundingClientRect();
    stage.scrollLeft += rect.left + fx * rect.width - x;
    stage.scrollTop += rect.top + fy * rect.height - y;
  }

  function render() {
    stage.classList.toggle('full', full);
    const { naturalWidth: width, naturalHeight: height } = img;
    // 画面に収める。画像の本来の大きさを超えて広げるのは、ページで既に広げて見せていた幅まで。
    const fit = width && Math.min(stage.clientWidth, stage.clientHeight * width / height, Math.max(width, images[index].clientWidth));
    img.style.width = width ? `${full ? width : Math.floor(fit)}px` : '';
    const zoomable = width > 0 && (full || width > fit + 1);
    stage.classList.toggle('zoomable', zoomable);
    // フォーカスのあるボタンを隠すと、フォーカスの場所が無くなる。
    if (!zoomable && root.activeElement === toggle) close.focus();
    toggle.hidden = !zoomable;
    toggle.textContent = full ? '画面に合わせる' : '実際のサイズ';
  }

  function setFull(value, x, y) {
    const point = pointAt(x, y);
    full = value;
    render();
    if (full) scrollToPoint(point);
  }

  let pending = null;
  function show(next) {
    // 実際のサイズのまま移ったら、同じ場所を見せる。続けて押されて読み込みが終わっていなければ、前に控えた場所を使う。
    if (full && !pending) pending = pointAt();
    index = (next + images.length) % images.length;
    const source = images[index];
    img.alt = source.alt;
    img.style.background = backgroundOf(source);
    img.style.colorScheme = getComputedStyle(source).colorScheme;
    img.src = source.currentSrc || source.src;
    // 読み込みの遅い画像へ移ったとき、前の画像を新しい題で見せない。
    img.style.visibility = source.naturalWidth ? '' : 'hidden';
    caption.textContent = captionOf(source);
    pair.hidden = images.length < 2;
    count.textContent = `${index + 1} / ${images.length}`;
  }

  function open(source) {
    const group = source.closest('[data-zoom-group]');
    images = group ? [...group.querySelectorAll('img')].filter((el) => canZoom(el) && (el === source || el.getClientRects().length)) : [source];
    index = images.indexOf(source);
    full = false;
    pending = null;
    img.removeAttribute('src');
    render();
    if (!host.isConnected) document.body.append(host);
    // 後ろのページのスクロールを止める。html に overflow を付けると位置が失われるページがあるので、そのときは控えた位置に戻す。
    const html = document.documentElement;
    const { overflow } = html.style;
    const places = [html, document.body].map((el) => [el, el.scrollLeft, el.scrollTop]);
    html.style.overflow = 'hidden';
    const lost = places.some(([el, left, top]) => el.scrollLeft !== left || el.scrollTop !== top);
    restore = () => {
      html.style.overflow = overflow;
      if (lost) for (const [el, left, top] of places) el.scrollTo({ left, top, behavior: 'instant' });
    };
    dialog.showModal();
    close.focus();
    show(index);
  }

  img.addEventListener('load', () => {
    img.style.visibility = '';
    render();
    if (full && pending) scrollToPoint(pending);
    pending = null;
  });
  img.addEventListener('error', () => {
    render();
    pending = null;
    caption.textContent += '（画像を読み込めませんでした）';
  });
  new ResizeObserver(() => dialog.open && img.complete && render()).observe(stage);
  dialog.addEventListener('close', () => restore());
  close.addEventListener('click', () => dialog.close());
  toggle.addEventListener('click', () => setFull(!full));
  root.querySelector('.prev').addEventListener('click', () => show(index - 1));
  root.querySelector('.next').addEventListener('click', () => show(index + 1));

  // 実際のサイズでは、マウスでつかんで動かせる。タッチとトラックパッドは、ブラウザーのスクロールに任せる。
  let press = null;
  stage.addEventListener('pointerdown', (event) => {
    press = { target: event.target, x: event.clientX, y: event.clientY, left: stage.scrollLeft, top: stage.scrollTop, moved: false,
      dragging: event.pointerType === 'mouse' && event.button === 0 && !event.ctrlKey && full && event.target === img };
  });
  stage.addEventListener('pointermove', (event) => {
    // 離したことがメニューなどに取られて届かないことがあるので、ボタンも見る。
    if (!press?.dragging || !(event.buttons & 1)) return;
    const dx = event.clientX - press.x;
    const dy = event.clientY - press.y;
    if (!press.moved && Math.hypot(dx, dy) < 5) return;
    if (!press.moved) stage.setPointerCapture(event.pointerId);
    press.moved = true;
    stage.scrollLeft = press.left - dx;
    stage.scrollTop = press.top - dy;
  });
  for (const type of ['pointerup', 'pointercancel']) window.addEventListener(type, () => { if (press) press.dragging = false; }, true);
  stage.addEventListener('click', (event) => {
    // つかんで動かした後と、画像の上で押して外側で離したときの click は、押したことにしない。
    if (press?.moved || press?.target !== event.target) return;
    if (event.target === stage) dialog.close();
    else if (stage.classList.contains('zoomable')) setFull(!full, event.clientX, event.clientY);
  });

  // ページの操作（カードを押して選ぶ、矢印キーでめくるなど）が一緒に動かないよう、先に受けて止める。
  host.addEventListener('click', (event) => event.stopPropagation());
  window.addEventListener('click', (event) => {
    if (dialog.open || !canZoom(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
    open(event.target);
  }, true);
  window.addEventListener('keydown', (event) => {
    if (!dialog.open) {
      if (isPress(event) && canZoom(event.target)) {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) open(event.target);
      }
      return;
    }
    event.stopPropagation();
    // 画像を開いた Enter を押し続けても、フォーカスの移った「閉じる」を押さない。
    if (event.repeat && isPress(event)) event.preventDefault();
    const [dx, dy] = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key] ?? [0, 0];
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !(dx || dy)) return;
    // 実際のサイズで画像の所にフォーカスがあれば、矢印キーはスクロールに使う。ブラウザーに任せると、動かないもの（WebKit）がある。
    if (full && root.activeElement === stage) stage.scrollBy(dx * 80, dy * 80);
    else if (dx && images.length > 1) show(index + dx);
    else return;
    event.preventDefault();
  }, true);

  // スクリプトが後から足した画像も、キーボードと読み上げで開けるようにする。
  const style = document.createElement('style');
  style.dataset.lightbox = '';
  style.textContent = 'img[data-zoomable] { cursor: zoom-in; } img[data-zoomable]:focus-visible { outline: 3px solid #1a73e8; outline-offset: 2px; }';
  document.head.append(style);
  function mark() {
    for (const el of document.querySelectorAll('img:not([data-zoomable])')) {
      if (!canZoom(el)) continue;
      el.dataset.zoomable = '';
      el.tabIndex = 0;
      el.setAttribute('role', 'button');
      el.setAttribute('aria-haspopup', 'dialog');
      el.setAttribute('aria-label', `${el.alt || '画像'}を大きく表示`);
    }
  }
  mark();
  new MutationObserver(mark).observe(document, { childList: true, subtree: true });
})();
