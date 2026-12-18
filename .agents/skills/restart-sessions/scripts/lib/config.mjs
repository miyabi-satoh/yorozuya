// 環境ごとの設定（config.local.json）を読む。リポジトリには入れず、形は config.example.json にある。
// 相談役の場所や一覧の置き場は使う人ごとに違うので、スクリプトの既定値には埋めない。

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CONFIG = fileURLToPath(new URL('../../config.local.json', import.meta.url));

// 無ければ {}。読めない・JSON でないときは error に理由を入れて返す（黙って既定値で走らせない）。
export function loadConfig() {
  let text;
  try {
    text = readFileSync(CONFIG, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { config: {}, error: '' };
    return { config: {}, error: `${CONFIG} を読めない: ${error.message}` };
  }
  try {
    const config = JSON.parse(text);
    if (config === null || typeof config !== 'object' || Array.isArray(config)) {
      return { config: {}, error: `${CONFIG} の中身がオブジェクトではない` };
    }
    return { config, error: '' };
  } catch (error) {
    return { config: {}, error: `${CONFIG} を JSON として読めない: ${error.message}` };
  }
}

// 設定に書いたパスの先頭の ~ を home に読み替える。
export const expandHome = (p, home) => (p === '~' ? home : p.startsWith('~/') || p.startsWith('~\\') ? path.join(home, p.slice(2)) : p);

// 相談役（hub）の cwd の設定（hubCwd。未設定なら undefined）。設定を読めない・hubCwd が空でないパスでないときは error に理由を入れる。
// hub かどうかは、終わる・止める・伝えたことにするの判断に効くので、壊れた設定で既定の場所に読み替えて進めない。
export function loadHubCwd() {
  const { config, error } = loadConfig();
  if (error) return { hubCwd: undefined, error };
  const { hubCwd } = config;
  if (hubCwd !== undefined && (typeof hubCwd !== 'string' || !hubCwd.trim())) return { hubCwd: undefined, error: 'config.local.json の hubCwd は空でないパスにすること' };
  return { hubCwd, error: '' };
}
