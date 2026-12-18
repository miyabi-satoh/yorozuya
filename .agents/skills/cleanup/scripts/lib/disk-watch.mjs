// ディスクの空きの見張り（../disk-watch.mjs）の判断。測る・読む・書くは呼び出し側が持ち、ここは値だけを扱う。

import path from 'node:path';

export const GB = 1024 ** 3;
const DEFAULT_MIN_FREE_GB = 20;
const DEFAULT_RECOVER_GB = 30;
// ラインを切ったままなら、1日おきに知らせ直す。片付けても戻らなかったことを、hub が知って次の手（ユーザーが選んで消す）に進めるため。
// 短くすると、戻らないままのマシンに片付けのセッションが何度も起きる。
export const RENOTIFY_AFTER_MS = 24 * 60 * 60 * 1000;

// 設定は config.local.json の diskWatch。無い・読めない値は既定値。recoverGB は minFreeGB より小さくしない。
// JSON として読めない・中身や diskWatch がオブジェクトでなければ、既定値で測り続けたうえで unreadable に理由を入れる（止めると見張りが途切れ、黙ると壊れた設定に気づけないため）。
// paths は、ホームのほかに見張る場所（リポジトリを別のドライブに置くマシンの、そのドライブなど）。ラインは全部の場所で共通。
// 絶対パスでないもの（~ を含む）は ignored に回す。定期の仕組みの作業フォルダで読まれて測れず、~ はホームの名前とぶつかるため。
// isAbsolute は、ほかの OS の書き方をテストするために差し替えられる。
export function configOf(text, isAbsolute = path.isAbsolute) {
  let raw = {};
  let unreadable = '';
  try {
    const parsed = JSON.parse(text ?? '{}');
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) unreadable = '中身がオブジェクトでない';
    else raw = parsed.diskWatch ?? {};
  } catch (error) {
    raw = {};
    unreadable = `JSON として読めない: ${error.message}`;
  }
  if (!unreadable && (raw === null || typeof raw !== 'object' || Array.isArray(raw))) {
    raw = {};
    unreadable = 'diskWatch がオブジェクトでない';
  }
  const positive = (v, d) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : d);
  const minFreeGB = positive(raw.minFreeGB, DEFAULT_MIN_FREE_GB);
  const recoverGB = Math.max(positive(raw.recoverGB, DEFAULT_RECOVER_GB), minFreeGB);
  const written = Array.isArray(raw.paths) ? [...new Set(raw.paths.filter((p) => typeof p === 'string' && p.trim() !== ''))] : [];
  const paths = written.filter((p) => isAbsolute(p));
  const ignored = written.filter((p) => !isAbsolute(p));
  return { minFreeGB, recoverGB, paths, ignored, unreadable };
}

// 知らせの文の頭に付ける、場所の名前。ホームは ~、ほかは設定に書いたとおり（片付けのセッションが、どこを測るかを文から読むため）。
export const HOME_LABEL = '~';

const EMPTY = { low: false, at: 0, free: null };

// 1つの場所の状態。読めない形なら undefined。
function entryOf(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.low !== 'boolean') return undefined;
  return { low: raw.low, at: Number.isFinite(raw.at) ? raw.at : 0, free: Number.isFinite(raw.free) ? raw.free : null };
}

// 状態のファイルの中身を、場所の名前 → 状態の表にする。読めない場所は、ラインを切っていないものとして扱う（切っていれば、次の回で知らせる）。
// 前の版は、ホームだけの状態を一番上に書いていたので、ホームの状態として読む。
export function stateOf(text) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    return {};
  }
  if (!raw || typeof raw !== 'object') return {};
  if (typeof raw.low === 'boolean') return { [HOME_LABEL]: entryOf(raw) };
  const states = {};
  if (raw.volumes && typeof raw.volumes === 'object') {
    for (const [label, value] of Object.entries(raw.volumes)) {
      const entry = entryOf(value);
      if (entry && label !== '__proto__') states[label] = entry;
    }
  }
  return states;
}

export function locationState(states, label) {
  return Object.hasOwn(states, label) ? states[label] : { ...EMPTY };
}

const gb = (bytes) => (bytes / GB).toFixed(1);

// 知らせるかと、次の状態。知らせるのは、ラインを切ったとき（と切ったままの1日おき）と、戻ったとみるラインに届いたときだけ。
// 間の値では何もしない。切った・戻ったの境で揺れて、知らせが続かないため。
// label は場所の名前（HOME_LABEL か、設定に書いた場所）。
export function decide(state, free, now, config, label) {
  if (free < config.minFreeGB * GB) {
    if (state.low && now - state.at < RENOTIFY_AFTER_MS) return { notice: null, next: state };
    return { notice: { kind: 'disk-low', text: `${label} の空きが ${gb(free)}GB で、${config.minFreeGB}GB を切った` }, next: { low: true, at: now, free } };
  }
  if (free >= config.recoverGB * GB && state.low) {
    return { notice: { kind: 'disk-recovered', text: `${label} の空きが ${gb(free)}GB に戻った（${config.recoverGB}GB 以上）` }, next: { low: false, at: now, free } };
  }
  return { notice: null, next: state };
}
