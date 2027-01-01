// セッションの一覧（親・子・作業の題・マシン・端末・セッションID・最終報告）を持つ SQLite の読み書き。
// 一覧のファイルは1台（config の registry.host）にだけ置き、ほかのマシンは lib/registry-client.mjs がそのマシンの sessions.mjs を呼ぶ。
// ネットワーク越しに SQLite のファイルを開くと、同時の書き込みでファイルが壊れうるため。
//
// 1行は1つの仕事の流れ。再起動（新しい端末と新しいセッションID）と /clear（同じ端末で新しいセッションID）を経ても同じ行を指すよう、
// 行は「今の端末」と「今のセッションID」を持ち、前のセッションIDは past_sids に残す。行を引くのは、終わっていない行の端末が先、次にセッションID。
// 端末は、そのマシンの中での address（`t2ss`）とマシン（canonicalHost の形）の組で持つ。address の前に付くマシンの名前は、見るマシンごとに違うため。
//
// ここの関数は DB だけを読み書きし、hc を叩かない。どのマシンから呼ばれても同じ結果になるよう、hc で調べることは呼び出し側が済ませて渡す。

import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY,
  sid TEXT NOT NULL DEFAULT '',
  past_sids TEXT NOT NULL DEFAULT '[]',
  parent INTEGER,
  title TEXT NOT NULL DEFAULT '',
  machine TEXT NOT NULL,
  terminal TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  cwd TEXT NOT NULL DEFAULT '',
  started_at TEXT NOT NULL,
  ended_at TEXT,
  summary TEXT,
  close_failed_at TEXT,
  vanished_at TEXT,
  stopped_at TEXT,
  stopped_by INTEGER,
  seen_at TEXT,
  to_user INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS sessions_terminal ON sessions (machine, terminal);
CREATE INDEX IF NOT EXISTS sessions_sid ON sessions (sid);
CREATE INDEX IF NOT EXISTS sessions_parent ON sessions (parent);
CREATE TABLE IF NOT EXISTS notices (
  id INTEGER PRIMARY KEY,
  machine TEXT NOT NULL,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  at TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  seen_at TEXT
);
CREATE INDEX IF NOT EXISTS notices_seen ON notices (seen_at);
CREATE TABLE IF NOT EXISTS todo_claims (
  todo TEXT PRIMARY KEY,
  session INTEGER NOT NULL,
  claimed_at TEXT NOT NULL
);
`;

// 終わっていない行（最終報告も、消えたことも、止めたことも記録されていない）。
const OPEN = 'ended_at IS NULL AND vanished_at IS NULL AND stopped_at IS NULL';

// 操作の中身の誤り（知らない操作・要る引数が無い）。送り直しても通らないので、溜めた操作からは捨ててよい（sessions.mjs の --rpc）。
export class RefusedError extends Error {}

export function openRegistry(file) {
  mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  // 同じマシンのセッションが同時に書くので、待ち合わせる。WAL は読み手が書き手を待たないため。
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

// 前の形の一覧のファイルに、後から足した列を足す。同じマシンのセッションが同時に開くと、片方が先に足しているので、重なりのエラーは無視する。
function migrate(db) {
  const columns = new Set(db.prepare('PRAGMA table_info(sessions)').all().map((column) => column.name));
  if (columns.has('to_user')) return;
  try {
    db.exec('ALTER TABLE sessions ADD COLUMN to_user INTEGER NOT NULL DEFAULT 0');
  } catch (error) {
    if (!/duplicate column/i.test(error.message)) throw error;
  }
}

// マシンの名前の正規の形。mac の os.hostname() は `my-mac.local` を返し、hc machine ls の host は `my-mac` なので揃える。
export function canonicalHost(hostname) {
  return String(hostname ?? '')
    .trim()
    .toLowerCase()
    .replace(/\.local$/, '');
}

// 作業フォルダーの、リポジトリのフォルダー（worktree なら元のリポジトリ）。
export function repoRoot(cwd) {
  const path = String(cwd ?? '');
  const at = path.search(/[\\/]+\.claude[\\/]+worktrees(?=[\\/]|$)/);
  return at >= 0 ? path.slice(0, at) : path;
}

// 作業フォルダーのリポジトリの名前。同じリポジトリで動いているセッションをマシンをまたいで見分けるため、
// パスでなく最後のフォルダーの名前で比べる（マシンごとにホームの場所が違う）。同じ名前の別のフォルダーも当たるので、セッションを数えるときは sameRepo で見る。
export function repoKey(cwd) {
  const parts = repoRoot(cwd)
    .split(/[\\/]+/)
    .filter(Boolean);
  return (parts.at(-1) ?? '').toLowerCase();
}

// ホームの場所の違いを除いた、リポジトリのフォルダーの場所。
const placeOf = (cwd) =>
  repoRoot(cwd)
    .replace(/[\\/]+/g, '/')
    .replace(/\/$/, '')
    .toLowerCase()
    .replace(/^([a-z]:)?\/(users|home)\/[^/]+(?=\/|$)/, '~');

// 2つの作業フォルダーが同じリポジトリか。名前が同じで場所が違うときは、片方が git の中、もう片方が外と分かれば、別のものとする
// （アプリの clone の ~/Projects/app と、そのアプリの作品を入れる ~/Documents/app など）。
// aInside・bInside は、git の中なら true・外なら false・分からなければ null を返す関数で、要るときだけ呼ぶ。分からなければ同じリポジトリとみなす（二重に起動しない側に倒す）。
// ADR: どちらも git の外なら同じとする。シンボリックリンクやホームの形の違いで、同じフォルダーが違う場所に見えることがあるため（中と外なら、同じフォルダーではありえない）。
// ADR: 場所が同じなら git かを見ない。git でないフォルダーでも、2つのセッションが同じ所に書くのは避けるため。
export function sameRepo(a, b, { aInside, bInside }) {
  if (repoKey(a) !== repoKey(b)) return false;
  if (placeOf(a) === placeOf(b)) return true;
  const inside = aInside();
  return inside === null || bInside() !== !inside;
}

const now = () => new Date().toISOString();
const text = (value) => (typeof value === 'string' ? value : value == null ? '' : String(value));

function parseRow(row) {
  if (!row) return null;
  let past = [];
  try {
    past = JSON.parse(row.past_sids);
  } catch {
    past = [];
  }
  return { ...row, past_sids: Array.isArray(past) ? past : [] };
}

export function getRow(db, id) {
  return parseRow(db.prepare('SELECT * FROM sessions WHERE id = ?').get(id));
}

// 行を引く。終わっていない行の端末が先（/clear・再起動の直後は、セッションIDより端末のほうが新しい）、次に今か前のセッションID。
export function findRow(db, { sid, machine, terminal } = {}) {
  if (machine && terminal) {
    const row = db.prepare(`SELECT * FROM sessions WHERE machine = ? AND terminal = ? AND ${OPEN} ORDER BY id DESC LIMIT 1`).get(machine, terminal);
    if (row) return parseRow(row);
  }
  if (sid) {
    const row = db
      .prepare('SELECT * FROM sessions WHERE sid = ? OR EXISTS (SELECT 1 FROM json_each(past_sids) WHERE value = ?) ORDER BY id DESC LIMIT 1')
      .get(sid, sid);
    if (row) return parseRow(row);
  }
  return null;
}

function add(db, { sid = '', parent = null, title = '', machine, terminal, name = '', cwd = '' }) {
  if (!machine || !terminal) throw new RefusedError('行には machine と terminal が要る');
  const result = db
    .prepare('INSERT INTO sessions (sid, parent, title, machine, terminal, name, cwd, started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(text(sid), parent ?? null, text(title), machine, terminal, text(name), text(cwd), now());
  return Number(result.lastInsertRowid);
}

// 行が無ければ、親をユーザー（NULL）として足す。ユーザーが直に起動したセッションと、一覧ができる前から動いていたセッションが当たる。
// セッションIDが分かれば、今のものに揃える。
// 消えたと記録した行のセッションが生きていれば（つながりが戻った・`claude --resume` で戻した）、その端末で開き直す。
// 終わった・止めた行のセッションIDが別の端末に現れたら（終わった後に resume した）、別の仕事として新しい行にする。
export function ensureRow(db, who) {
  const row = findRow(db, who);
  const elsewhere = row && who.machine && who.terminal && (row.machine !== who.machine || row.terminal !== who.terminal);
  if (row && isOpenRow(row)) {
    // 別の端末で見つかった行（立て直しの間、旧の端末がまだ生きている）は、そちらのセッションIDに戻さない。
    if (who.sid && !elsewhere) syncSid(db, row.id, who.sid);
    return getRow(db, row.id);
  }
  if (row && row.vanished_at && !row.ended_at && !row.stopped_at) {
    reopen(db, row.id, who);
    return getRow(db, row.id);
  }
  if (row && !elsewhere) return row;
  return getRow(db, add(db, { ...who, parent: null }));
}

export const isOpenRow = (row) => !row.ended_at && !row.vanished_at && !row.stopped_at;
// 端末がまだ動いていうる行。終わっていない行と、閉じられなかった記録があって、まだ止めていない行。
export const mayHaveTerminal = (row) => isOpenRow(row) || Boolean(row.close_failed_at && !row.stopped_at);

// 行を、セッションが動いている端末で開き直す。消えたと記録していたなら伝えた印も外し、後でまた消えたときに伝わるようにする。
function reopen(db, id, { machine, terminal, sid, name, cwd } = {}) {
  if (machine && terminal) db.prepare('UPDATE sessions SET machine = ?, terminal = ? WHERE id = ?').run(machine, terminal, id);
  db.prepare("UPDATE sessions SET name = COALESCE(NULLIF(?, ''), name), cwd = COALESCE(NULLIF(?, ''), cwd) WHERE id = ?").run(name ?? '', cwd ?? '', id);
  db.prepare('UPDATE sessions SET vanished_at = NULL, seen_at = CASE WHEN vanished_at IS NULL THEN seen_at END WHERE id = ?').run(id);
  if (sid) syncSid(db, id, sid);
}

// 今のセッションIDを揃える。変わっていれば、前のものを past_sids に残す。
function syncSid(db, id, sid) {
  const row = getRow(db, id);
  if (!row || !sid || row.sid === sid) return false;
  const past = row.sid && !row.past_sids.includes(row.sid) ? [...row.past_sids, row.sid] : row.past_sids;
  db.prepare('UPDATE sessions SET sid = ?, past_sids = ? WHERE id = ?').run(sid, JSON.stringify(past), id);
  return true;
}

// 立て直し（restart）で、行が新しい端末へ移った。セッションIDは、新しい端末のものが分かったときに syncSid で揃える。
// 立て直しの間（旧の端末が閉じて、新しい端末が動き出すまで）に突き合わせが走ると、行は「消えた」と記録されうる。
// そうなった行も移し、消えた印を外して開き直す（終わった・止めた行は移さない）。
function move(db, { from, to }) {
  const live = (row) => row && !row.ended_at && !row.stopped_at;
  let row = null;
  if (from.machine && from.terminal) {
    row = parseRow(db.prepare('SELECT * FROM sessions WHERE machine = ? AND terminal = ? AND ended_at IS NULL AND stopped_at IS NULL ORDER BY id DESC LIMIT 1').get(from.machine, from.terminal));
  }
  if (!row && from.sid) row = findRow(db, { sid: from.sid });
  if (!live(row)) return null;
  db.prepare('UPDATE sessions SET machine = ?, terminal = ?, name = ? WHERE id = ?').run(to.machine, to.terminal, text(to.name || row.name), row.id);
  if (row.vanished_at) reopen(db, row.id, {});
  if (to.sid) syncSid(db, row.id, to.sid);
  return row.id;
}

// 最終報告。前に「消えた」と記録した行でも、後から報告が来れば報告を残し、hub が伝え直せるよう seen を外す。
// toUser は、親が生きていても hub がユーザーへ伝える印（親でないセッションから受けた依頼の結果。exit-self.md）。
function recordExit(db, id, summary, { toUser = false } = {}) {
  db.prepare('UPDATE sessions SET ended_at = ?, summary = ?, to_user = ?, seen_at = NULL WHERE id = ?').run(now(), text(summary), toUser ? 1 : 0, id);
}

function recordCloseFailed(db, id) {
  db.prepare('UPDATE sessions SET close_failed_at = ?, seen_at = NULL WHERE id = ?').run(now(), id);
}

function recordVanished(db, id) {
  db.prepare(`UPDATE sessions SET vanished_at = ?, seen_at = NULL WHERE id = ? AND ${OPEN}`).run(now(), id);
}

function recordStop(db, id, by = null) {
  db.prepare('UPDATE sessions SET stopped_at = ?, stopped_by = ? WHERE id = ?').run(now(), by ?? null, id);
}

// hub が伝えた印を付ける。table は sessions か notices。
function markSeen(db, table, ids) {
  const stmt = db.prepare(`UPDATE ${table} SET seen_at = ? WHERE id = ?`);
  const at = now();
  for (const id of ids) stmt.run(at, id);
}

export function children(db, id) {
  return db.prepare('SELECT * FROM sessions WHERE parent = ? ORDER BY id').all(id).map(parseRow);
}

// マシンからの知らせ（ディスクの空きがラインを切った・戻ったなど）。hub が突き合わせで一度だけ伝える。
// at はマシンが見た時刻（送り手の値）。一覧のマシンに届かずに溜めた知らせは後で届くので、書いた時刻（recorded_at）と分けて持つ。
function addNotice(db, { machine, kind, text: body, at } = {}) {
  if (!text(machine) || !text(kind) || !text(body)) throw new RefusedError('知らせには machine と kind と text が要る');
  const stamp = now();
  const result = db
    .prepare('INSERT INTO notices (machine, kind, text, at, recorded_at) VALUES (?, ?, ?, ?, ?)')
    .run(text(machine), text(kind), text(body), typeof at === 'string' && at ? at : stamp, stamp);
  return Number(result.lastInsertRowid);
}

function unseenNotices(db) {
  return db.prepare('SELECT * FROM notices WHERE seen_at IS NULL ORDER BY id').all();
}

// 着手の印（記録のリポジトリの todo の12桁の番号に、取りかかっている行を結ぶ）。印は持ち主の行が終わっていない間だけ効く。
// ADR: 終わった・止めた・消えた行の印は消さずに数えないだけにし、ほかの行が付けるときに上書きする。消えた行が開き直されれば、上書きされていない限り印も戻る。
const TODO = /^\d{12}$/;
function todoOf(args) {
  const todo = args?.todo;
  if (typeof todo !== 'string' || !TODO.test(todo)) throw new RefusedError('todo は12桁の数字の文字列にすること');
  return todo;
}

const CLAIM_COLUMNS = `c.todo AS todo, c.claimed_at AS claimed_at, s.id AS id, s.name AS name, s.title AS title, s.machine AS machine, s.terminal AS terminal, s.sid AS sid, s.cwd AS cwd`;
const ACTIVE_CLAIMS = `SELECT ${CLAIM_COLUMNS} FROM todo_claims c JOIN sessions s ON s.id = c.session WHERE ${OPEN}`;  // OPEN の列は sessions にだけある

const claimOf = (row) => (row ? { ...row, todo: String(row.todo) } : null);

function activeClaim(db, todo) {
  return claimOf(db.prepare(`${ACTIVE_CLAIMS} AND c.todo = ?`).get(todo));
}

function activeClaims(db) {
  return db.prepare(`${ACTIVE_CLAIMS} ORDER BY c.todo`).all().map(claimOf);
}

// 持ち主を返すときの形（印の番号を除いたもの）。
const holderOf = ({ todo, ...holder }) => holder;

// 書き込みの前に鍵を取り、読んでから書くまでにほかのプロセスが割り込まないようにする。
function immediate(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

// 突き合わせ（reconcile.mjs）に要る行: 終わっていない行と、hub がまだ伝えていない行と、それらの親。
export function snapshot(db) {
  const rows = db.prepare(`SELECT * FROM sessions WHERE (${OPEN}) OR seen_at IS NULL ORDER BY id`).all().map(parseRow);
  const ids = new Set(rows.map((row) => row.id));
  const parents = [...new Set(rows.map((row) => row.parent).filter((id) => id != null && !ids.has(id)))].map((id) => getRow(db, id)).filter(Boolean);
  return [...rows, ...parents];
}

// open は終わっていない行だけ、running は端末がまだ動いていうる行だけにする。
function list(db, { open = false, running = false } = {}) {
  const rows = db.prepare('SELECT * FROM sessions ORDER BY id').all().map(parseRow);
  if (open) return rows.filter(isOpenRow);
  return running ? rows.filter(mayHaveTerminal) : rows;
}

// --- 操作 ---
// sessions.mjs（とほかのマシンからの --rpc）が受ける操作。引数も結果も JSON にできる形にする。
// SPOOLABLE は、一覧のマシンに届かないときに手元に溜めて後で送ってよい操作（行の id を使わず、端末かセッションIDで行を引くので、後で流しても同じ行に当たる）。

// ADR: 着手の印（claim・release）は溜めない。届かないときに付けたことにすると、2台のマシンのセッションが同じ todo を取りうるため。
export const SPOOLABLE = new Set(['register', 'exit', 'close-failed', 'move', 'stop', 'notice']);

const who = (args) => ({ sid: text(args?.sid), machine: text(args?.machine), terminal: text(args?.terminal), name: text(args?.name), cwd: text(args?.cwd) });
// 行を引ける指し方か（端末かセッションIDがある）。
const hasRef = (ref) => Boolean(ref && (ref.terminal || ref.sid));

const OPS = {
  // 起動した子を足す。親は端末かセッションIDで引き、無ければ親をユーザーとして足す。親が渡されなければ、子の親はユーザー。
  register(db, args) {
    const child = who(args);
    if (!child.machine || !child.terminal) throw new RefusedError('register には machine と terminal が要る');
    const parent = hasRef(args.parent) ? ensureRow(db, who(args.parent)) : null;
    // 起動から記録までの間に、突き合わせが親をユーザーとして足していたり、子の最終報告が先に届いていたりすれば、その行に親と題を入れる（行を二重にしない）。
    const found = findRow(db, child);
    const same = found && found.machine === child.machine && found.terminal === child.terminal;
    if (same) {
      db.prepare('UPDATE sessions SET parent = ?, title = ?, name = ?, cwd = ? WHERE id = ?').run(parent?.id ?? null, text(args.title), child.name || found.name, child.cwd || found.cwd, found.id);
      if (child.sid) syncSid(db, found.id, child.sid);
      return { id: found.id, parent: parent?.id ?? null };
    }
    const id = add(db, { ...child, title: text(args.title), parent: parent?.id ?? null });
    return { id, parent: parent?.id ?? null };
  },
  exit(db, args) {
    const row = ensureRow(db, who(args));
    const toUser = args.toUser === true;
    recordExit(db, row.id, args.summary, { toUser });
    // toUser を返すのは、印を付けたことを呼び出し元が確かめるため（前の版の一覧のマシンは印を黙って捨てる）。
    return { id: row.id, parent: row.parent, toUser };
  },
  'close-failed'(db, args) {
    const row = ensureRow(db, who(args));
    recordCloseFailed(db, row.id);
    return { id: row.id };
  },
  move(db, args) {
    return { id: move(db, { from: who(args.from), to: who(args.to) }) };
  },
  stop(db, args) {
    const row = findRow(db, who(args.target));
    if (!row) return { id: null };
    const by = hasRef(args.by) ? findRow(db, who(args.by)) : null;
    recordStop(db, row.id, by?.id ?? null);
    return { id: row.id, by: by?.id ?? null };
  },
  // 自分の行・親の行・親をたどった先頭の行（root。自分に親が無ければ自分）。行が無ければどれも null（親はユーザーとして扱う）。
  whoami(db, args) {
    const row = findRow(db, who(args));
    if (row && args.sid) syncSid(db, row.id, args.sid);
    const self = row ? getRow(db, row.id) : null;
    const parent = self?.parent != null ? getRow(db, self.parent) : null;
    let root = self;
    const visited = new Set();
    while (root?.parent != null && !visited.has(root.id)) {
      visited.add(root.id);
      root = getRow(db, root.parent);
    }
    return { self, parent, root };
  },
  children(db, args) {
    const row = findRow(db, who(args));
    return { self: row, children: row ? children(db, row.id) : [] };
  },
  snapshot(db) {
    return { rows: snapshot(db), notices: unseenNotices(db) };
  },
  notice(db, args) {
    return { id: addNotice(db, args) };
  },
  // 突き合わせの結果を書く。ensure は一覧に無い生きたセッション（親はユーザー）、reopen は消えたと記録した後に端末が見えた行と、別の端末へ移った行、sids は今のセッションIDの揃え、vanished は消えた行、seen は伝えた行、noticesSeen は伝えた知らせ。
  apply(db, args) {
    const ensured = (args.ensure ?? []).map((item) => ensureRow(db, who(item)).id);
    for (const item of args.reopen ?? []) reopen(db, item.id, who(item));
    for (const { id, sid } of args.sids ?? []) syncSid(db, id, sid);
    for (const id of args.vanished ?? []) recordVanished(db, id);
    markSeen(db, 'sessions', args.seen ?? []);
    markSeen(db, 'notices', args.noticesSeen ?? []);
    return { ensured };
  },
  list(db, args) {
    return { rows: list(db, { open: Boolean(args?.open), running: Boolean(args?.running) }) };
  },
  seen(db, args) {
    markSeen(db, 'sessions', args.ids ?? []);
    return { seen: (args.ids ?? []).length };
  },
  // 着手の印を付ける。ほかの行が持っていれば付けずに持ち主を返す。自分の行がもう持っていれば、付けた時刻はそのまま。
  claim(db, args) {
    const todo = todoOf(args);
    const caller = who(args);
    if (!caller.machine || !caller.terminal) throw new RefusedError('claim には machine と terminal が要る');
    return immediate(db, () => {
      const row = ensureRow(db, caller);
      // 最終報告・停止の後も同じ端末でセッションが動いていると、終わった行が返る。終わった行の印は数えないので、付けずに断る。
      if (!isOpenRow(row)) throw new RefusedError(`対象の行（${row.id}・端末 ${row.terminal}）は終わっている（最終報告か停止の後）`);
      const held = activeClaim(db, todo);
      if (held && held.id !== row.id) return { ok: false, todo, holder: holderOf(held) };
      if (!held) {
        db.prepare('INSERT INTO todo_claims (todo, session, claimed_at) VALUES (?, ?, ?) ON CONFLICT(todo) DO UPDATE SET session = excluded.session, claimed_at = excluded.claimed_at').run(todo, row.id, now());
      }
      return { ok: true, todo, id: row.id };
    });
  },
  // 自分の行が持つ印を外す。行を足さない。ほかの行が持っていれば外さずに持ち主を返す。
  release(db, args) {
    const todo = todoOf(args);
    return immediate(db, () => {
      const row = findRow(db, who(args));
      const held = activeClaim(db, todo);
      if (held && row && held.id === row.id) {
        db.prepare('DELETE FROM todo_claims WHERE todo = ?').run(todo);
        return { released: true, todo };
      }
      return held ? { released: false, todo, holder: holderOf(held) } : { released: false, todo };
    });
  },
  // 効いている印の一覧。呼び出し元が渡され、終わっていない行が引ければ、各項目に mine を付け、self にその行の番号を入れる。
  claims(db, args) {
    const caller = who(args);
    const row = hasRef(caller) ? findRow(db, caller) : null;
    const self = row && isOpenRow(row) ? row.id : null;
    const claims = activeClaims(db);
    return { claims: self == null ? claims : claims.map((claim) => ({ ...claim, mine: claim.id === self })), self };
  },
};

export const OP_NAMES = Object.keys(OPS);

export function applyOp(db, op, args = {}) {
  const fn = OPS[op];
  if (!fn) throw new RefusedError(`知らない操作: ${op}`);
  return fn(db, args ?? {});
}
