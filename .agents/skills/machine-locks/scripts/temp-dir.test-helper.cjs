// テスト専用。作成した一時フォルダーを、そのテストのファイルが終わったら消す。隣の skill（heavy-task・vm-checks）のテストも使う。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after } = require('node:test');

const dirs = [];
after(() => dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 })));

function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

module.exports = { tempDir };
