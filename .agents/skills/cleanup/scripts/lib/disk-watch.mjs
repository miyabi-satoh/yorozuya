// ディスクの空きの見張り（../disk-watch.mjs）の判断。測る・読む・書くは呼び出し側が持ち、ここは値だけを扱う。

export const GB = 1024 ** 3;
const DEFAULT_MIN_FREE_GB = 20;
const DEFAULT_RECOVER_GB = 30;
// ラインを切ったままなら、1日おきに知らせ直す。片付けても戻らなかったことを、hub が知って次の手（ユーザーが選んで消す）に進めるため。
// 短くすると、戻らないままのマシンに片付けのセッションが何度も起きる。
export const RENOTIFY_AFTER_MS = 24 * 60 * 60 * 1000;

// 設定は config.local.json の diskWatch。無い・読めない値は既定値。recoverGB は minFreeGB より小さくしない。
export function configOf(text) {
  let raw = {};
  try {
    raw = JSON.parse(text ?? '{}')?.diskWatch ?? {};
  } catch {
    raw = {};
  }
  const positive = (v, d) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : d);
  const minFreeGB = positive(raw.minFreeGB, DEFAULT_MIN_FREE_GB);
  const recoverGB = Math.max(positive(raw.recoverGB, DEFAULT_RECOVER_GB), minFreeGB);
  return { minFreeGB, recoverGB };
}

// 状態のファイルの中身。読めない形なら、ラインを切っていないものとして扱う（切っていれば、次の回で知らせる）。
export function stateOf(text) {
  try {
    const raw = JSON.parse(text);
    if (raw && typeof raw === 'object' && typeof raw.low === 'boolean') {
      return { low: raw.low, at: Number.isFinite(raw.at) ? raw.at : 0, free: Number.isFinite(raw.free) ? raw.free : null };
    }
  } catch {
    // 下の既定へ。
  }
  return { low: false, at: 0, free: null };
}

const gb = (bytes) => (bytes / GB).toFixed(1);

// 知らせるかと、次の状態。知らせるのは、ラインを切ったとき（と切ったままの1日おき）と、戻ったとみるラインに届いたときだけ。
// 間の値では何もしない。切った・戻ったの境で揺れて、知らせが続かないため。
export function decide(state, free, now, config) {
  if (free < config.minFreeGB * GB) {
    if (state.low && now - state.at < RENOTIFY_AFTER_MS) return { notice: null, next: state };
    return { notice: { kind: 'disk-low', text: `空きが ${gb(free)}GB で、${config.minFreeGB}GB を切った` }, next: { low: true, at: now, free } };
  }
  if (free >= config.recoverGB * GB && state.low) {
    return { notice: { kind: 'disk-recovered', text: `空きが ${gb(free)}GB に戻った（${config.recoverGB}GB 以上）` }, next: { low: false, at: now, free } };
  }
  return { notice: null, next: state };
}
