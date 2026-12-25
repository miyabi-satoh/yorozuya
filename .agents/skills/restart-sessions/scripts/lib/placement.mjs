// launch.mjs の `--on auto`: リポジトリを置くマシンから、混み具合で起動先を選ぶ。
// 置き場所と既定の順は、config.local.json の placement が指す Markdown の表から読む（形は sessions.md「起動する」）。
// 同じリポジトリのセッションを1つのマシンに並べてよいかも、同じ Markdown の表から決める（`--on` の渡し方によらない）。
// 測るのは読むだけのシェルで、選び違えても、起動するマシンが変わるだけ。

import { readFileSync } from 'node:fs';
import os from 'node:os';

import { canonicalHost } from './registry.mjs';

const GIB = 1024 ** 3;

// ADR: 新しいセッションのビルドやテストの分として、3割の余裕を残す。
// 5分の平均を見るのは、1分は一つのビルドで跳ね、15分は今の混み具合に遅れるため。
export const CPU_BUSY = 0.7;
// ADR: 空きメモリの下限は、新しいセッションが使う分（claude 自身の約 0.4 GiB と、e2e などの重い処理1つの 1〜2 GB）が空いているかで決める。
// 総メモリやふだんの空きから決めると、メモリの多いマシンほど下限が高くなり、十分に空いていても混んでいると判定されるため。
// 重い処理は heavy-task の列でマシンに2つまでしか動かないので、セッションの数だけは見込まない。
// マシンの表の「空きメモリの下限」の列に値があれば、そのマシンではこの既定の代わりに使う。
// 総メモリが 20 GiB を超える Linux では、この既定は Claude Code がバックグラウンドの処理を打ち切りうる空き（heavy-task の SKILL.md「Claude Code では」）を下回るので、打ち切りを止めていなければ、列に高い値を書く。
export const MEMORY_MIN = 2 * GIB;
// ADR: セッションごとに、ビルドやテストで2コアほどを使う見込み。
const CORES_PER_SESSION = 2;

const cellsOf = (line) =>
  line
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((cell) => cell.trim());
const isTableLine = (line) => /^\s*\|.*\|\s*$/.test(line);
const isRule = (cells) => cells.every((cell) => /^:?-+:?$/.test(cell));
const ticked = (cell) => cell.match(/`([^`]+)`/)?.[1] ?? '';

// リポジトリの表の1列目のリポジトリ名（小文字）。無ければ ''。
const repoOf = (row) => ticked(row[0] ?? '').toLowerCase();

// Markdown の表を { header, rows } の配列で返す。
function tablesOf(markdown) {
  const tables = [];
  let current = null;
  for (const line of String(markdown).split(/\r?\n/)) {
    if (!isTableLine(line)) {
      current = null;
      continue;
    }
    const cells = cellsOf(line);
    if (!current) tables.push((current = { header: cells, rows: [] }));
    else if (!isRule(cells)) current.rows.push(cells);
  }
  return tables;
}

// 「2 GiB」の形を bytes で返す。読めなければ null（既定の MEMORY_MIN を使う）。
export function gibOf(cell) {
  const value = Number(String(cell ?? '').match(/^\s*([0-9]+(?:\.[0-9]+)?)\s*GiB\s*$/)?.[1]);
  return Number.isFinite(value) && value > 0 ? value * GIB : null;
}

// リポジトリの表（見出しが「リポジトリ | 置くマシン」）と、マシンの表（見出しが「マシン | hostname」。行の順が既定の順）を読む。
// マシンの表に「空きメモリの下限」の列があれば、その値を memoryMin（bytes。空なら null）にする。空でなく読めない値は badMemoryMin に残す。
// 同じマシンに並べてよいリポジトリの表（1列目の見出しが「同じマシンに並べてよいリポジトリ」）があれば、その名前（小文字）を alongside にする。
// 返すのは { repos: Map<小文字のリポジトリ名, ラベル[]>, machines: [{ label, host, memoryMin, badMemoryMin? }], alongside: Set か null }。表が無ければその分が空（alongside は null）。
export function parsePlacement(markdown) {
  const repos = new Map();
  const machines = [];
  let alongside = null;
  for (const { header, rows } of tablesOf(markdown)) {
    if (header[0] === '同じマシンに並べてよいリポジトリ') {
      alongside ??= new Set();
      for (const row of rows) {
        const repo = repoOf(row);
        if (repo) alongside.add(repo);
      }
    } else if (header[0] === 'リポジトリ' && header[1] === '置くマシン') {
      for (const row of rows) {
        const repo = repoOf(row);
        if (repo) repos.set(repo, (row[1] ?? '').split('・').map((s) => s.trim()).filter(Boolean));
      }
    } else if (header[0] === 'マシン' && header[1] === 'hostname') {
      const memoryAt = header.findIndex((h) => /^空きメモリの下限\s*(?:[（(][^）)]*[）)])?$/.test(h));
      for (const row of rows) {
        const host = ticked(row[1] ?? '');
        if (!row[0] || !host) continue;
        const cell = memoryAt < 0 ? '' : (row[memoryAt] ?? '').trim();
        const memoryMin = gibOf(cell);
        machines.push({ label: row[0], host: canonicalHost(host), memoryMin, ...(cell && memoryMin == null ? { badMemoryMin: cell } : {}) });
      }
    }
  }
  return { repos, machines, alongside };
}

// そのリポジトリの候補を、マシンの表の順で返す。返すのは { hosts, memoryMin: Map<host, bytes か null>, badMemoryMin: Map<host, 読めない値> } か { error }。
export function candidatesFor(placement, repo) {
  const labels = placement.repos.get(String(repo).toLowerCase());
  if (!labels) return { error: `置き場所の表に ${repo} が無い` };
  const unknown = labels.filter((label) => !placement.machines.some((m) => m.label === label));
  if (unknown.length) return { error: `マシンの表に ${unknown.join('・')} が無い` };
  const picked = placement.machines.filter((m) => labels.includes(m.label));
  return {
    hosts: picked.map((m) => m.host),
    memoryMin: new Map(picked.map((m) => [m.host, m.memoryMin])),
    badMemoryMin: new Map(picked.filter((m) => m.badMemoryMin).map((m) => [m.host, m.badMemoryMin])),
  };
}

// 同じリポジトリのセッションを、1つのマシンに1つだけにするか。表に無いリポジトリが当たる。表そのものが無ければ、どのリポジトリも並べてよい。
// ADR: 並べてよいほうを表に書く。worktree ごとに依存とビルドの成果物を持つリポジトリが並ぶとディスクの空きがすぐ尽きるので、書き忘れたリポジトリは並べない側に倒すため。
export function oneSessionPerMachine(placement, repo) {
  return Boolean(placement?.alongside) && !placement.alongside.has(String(repo).toLowerCase());
}

// 1つのマシンに1つだけのリポジトリを host で起動できない理由。起動できれば ''。others は同じリポジトリのほかのセッション、self は呼び出し元が同じリポジトリのセッションならその端末（どちらも { machine } を持つ）。
// ADR: 呼び出し元だけがいるときは、--alongside で通す。呼び出し元が結果を待つか終わるだけなら、ビルドするセッションは1つのままのため。
export function sameMachineBlocker({ host, others, self, alongside }) {
  const there = others.filter((t) => t.machine === host);
  if (there.length) return `同じリポジトリのセッションが動いている（${there.map((t) => t.title || t.address).join('・')}）`;
  if (self?.machine === host && !alongside) return '呼び出し元が同じリポジトリのセッション';
  return '';
}

// 読めない空きメモリの下限の、候補から外す理由。そのマシンだけを外し、ほかの候補からは選ぶ。
export function badMemoryMinReason(cell) {
  return `空きメモリの下限「${cell}」を読めない（0 より大きい数を「2 GiB」の形で書く）`;
}

// config の placement（Markdown のパス。~ は手元のホーム）を読む。返すのは { placement } か { error }。
export function loadPlacement(file) {
  if (typeof file !== 'string' || !file) return { error: 'config.local.json に placement（置き場所の表の Markdown のパス）が無い' };
  const path = file.replace(/^~(?=$|[\\/])/, os.homedir());
  try {
    return { placement: parsePlacement(readFileSync(path, 'utf8')) };
  } catch (error) {
    return { error: `placement の ${path} を読めない: ${error.message}` };
  }
}

// 測るシェル。どちらも `key value` の行を出す。git は --cwd の作業フォルダーで見る。
// ADR: 変更は追跡しているファイルだけを数える（-uno）。gitignore の漏れや書き出しの残りなどの未追跡ファイルで、そのマシンをずっと外さないため。
// 未追跡のファイルを作っている途中のセッションが実行中なら、同じリポジトリのセッションの確かめ（launch.mjs の 1）で止まる。
// 終わったセッションの残した未追跡のファイルは、新しいセッションの git status に出るので、そのセッションが扱う。
// macOS の hc exec は PATH に /usr/sbin が無いので、sysctl・memory_pressure はパスで呼ぶ。負荷は uptime でなく sysctl で読む（uptime は小数点の形がロケールで変わる）。
// Windows の LoadPercentage は瞬間の値で、平均ではない。平均を出すパフォーマンスカウンターは名前が表示の言語で変わるので使わない。
export const PROBE_SCRIPT = {
  sh: [
    'echo "load $(cat /proc/loadavg 2>/dev/null || /usr/sbin/sysctl -n vm.loadavg 2>/dev/null || sysctl -n vm.loadavg 2>/dev/null)"',
    'echo "cpus $(getconf _NPROCESSORS_ONLN 2>/dev/null)"',
    'if [ -r /proc/meminfo ]; then',
    '  echo "memtotalkb $(sed -n "s/^MemTotal: *\\([0-9]*\\).*/\\1/p" /proc/meminfo)"',
    '  echo "memavailkb $(sed -n "s/^MemAvailable: *\\([0-9]*\\).*/\\1/p" /proc/meminfo)"',
    'else',
    '  echo "memtotal $(/usr/sbin/sysctl -n hw.memsize 2>/dev/null)"',
    '  echo "mempct $(/usr/bin/memory_pressure -Q 2>/dev/null | sed -n "s/.*free percentage: *\\([0-9]*\\)%.*/\\1/p")"',
    'fi',
    'echo "branch $(git rev-parse --abbrev-ref HEAD 2>/dev/null)"',
    'echo "default $(git symbolic-ref --short -q refs/remotes/origin/HEAD 2>/dev/null)"',
    'echo "dirty $(git status --porcelain -uno 2>/dev/null | wc -l)"',
  ].join('\n'),
  ps: [
    'try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}',
    '"cpupct " + (Get-CimInstance Win32_Processor | Measure-Object LoadPercentage -Average).Average',
    '"cpus " + [Environment]::ProcessorCount',
    '$o = Get-CimInstance Win32_OperatingSystem',
    '"memtotalkb " + $o.TotalVisibleMemorySize',
    '"memavailkb " + $o.FreePhysicalMemory',
    '"branch " + (git rev-parse --abbrev-ref HEAD 2>$null)',
    '"default " + (git symbolic-ref --short -q refs/remotes/origin/HEAD 2>$null)',
    '"dirty " + @(git status --porcelain -uno 2>$null).Count',
  ].join('; '),
};

const num = (text) => {
  const value = Number(String(text ?? '').trim());
  return text != null && String(text).trim() !== '' && Number.isFinite(value) ? value : null;
};

// 5分の平均。/proc/loadavg（「0.70 0.50 0.40 1/100 123」）と macOS の sysctl vm.loadavg（「{ 3.33 6.88 8.15 }」）。
export function loadOf(text) {
  return num(String(text ?? '').replace(/[{}]/g, ' ').trim().split(/\s+/)[1]);
}

// PROBE_SCRIPT の出力を読む。読めない値は null。
export function parseProbe(text) {
  const kv = new Map();
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const at = line.indexOf(' ');
    const key = at < 0 ? line.trim() : line.slice(0, at);
    if (key) kv.set(key, at < 0 ? '' : line.slice(at + 1).trim());
  }
  const cpus = num(kv.get('cpus'));
  let cpuRatio = null;
  if (kv.has('cpupct')) {
    const pct = num(kv.get('cpupct'));
    cpuRatio = pct == null ? null : pct / 100;
  } else {
    const load = loadOf(kv.get('load'));
    cpuRatio = load != null && cpus ? load / cpus : null;
  }
  let memTotal = null;
  let memAvailable = null;
  if (kv.has('memtotalkb')) {
    const total = num(kv.get('memtotalkb'));
    const avail = num(kv.get('memavailkb'));
    memTotal = total == null ? null : total * 1024;
    memAvailable = avail == null ? null : avail * 1024;
  } else {
    memTotal = num(kv.get('memtotal'));
    const pct = num(kv.get('mempct'));
    memAvailable = memTotal != null && pct != null ? (memTotal * pct) / 100 : null;
  }
  const dirty = num(kv.get('dirty'));
  return {
    cpuRatio,
    cpus,
    memAvailable,
    memTotal,
    branch: kv.get('branch') || null,
    defaultBranch: (kv.get('default') || '').replace(/^origin\//, '') || null,
    dirty,
  };
}

const pct = (ratio) => `${Math.round(ratio * 100)}%`;
const gib = (bytes) => `${(bytes / GIB).toFixed(1)} GiB`;

// 混んでいる理由を [{ kind: 'cpu'|'memory'|'sessions', text }] で返す。空なら混んでいない。測れなかった値では混んでいるとしない。
// memoryMin はそのマシンの空きメモリの下限（bytes）。null なら MEMORY_MIN。
export function judge(measure, sessions, memoryMin = null) {
  const busy = [];
  const floor = memoryMin ?? MEMORY_MIN;
  if (measure.cpuRatio != null && measure.cpuRatio >= CPU_BUSY) busy.push({ kind: 'cpu', text: `CPU ${pct(measure.cpuRatio)}` });
  if (measure.memAvailable != null && measure.memAvailable < floor)
    busy.push({ kind: 'memory', text: `空きメモリ ${gib(measure.memAvailable)}` });
  if (measure.cpus && sessions * CORES_PER_SESSION >= measure.cpus) busy.push({ kind: 'sessions', text: `セッション ${sessions}` });
  return busy;
}

// 作業フォルダーの git が、選んでよい状態か。worktree はそれ自身のブランチにいるのが当たり前なので見ない。返すのは外す理由か ''。
export function gitBlocker(measure, cwd) {
  if (/[\\/]\.claude[\\/]worktrees[\\/]/.test(cwd)) return '';
  // origin/HEAD が無い clone（remote を後から足したものなど）は、既定のブランチを main か master とみなす。
  const defaults = measure.defaultBranch ? [measure.defaultBranch] : ['main', 'master'];
  if (measure.branch && !defaults.includes(measure.branch)) return `${measure.branch} にいる（${defaults.join('・')} でない）`;
  if (measure.dirty) return `コミットしていない変更が ${measure.dirty} 件`;
  return '';
}

function describe(measure, sessions, memoryMin) {
  const cpu = measure.cpuRatio == null ? 'CPU 不明' : `CPU ${pct(measure.cpuRatio)}`;
  const cpus = measure.cpus ? `（${measure.cpus} 論理 CPU）` : '';
  const floor = `（下限 ${gib(memoryMin ?? MEMORY_MIN)}）`;
  const mem = measure.memAvailable == null ? `空きメモリ 不明${floor}` : `空きメモリ ${gib(measure.memAvailable)}${floor}`;
  return `${cpu}${cpus}・${mem}・セッション ${sessions}`;
}

// 候補（順に { host, skip } か { host, measure, sessions, memoryMin }）から選ぶ。
// 混んでいない最初のもの。どれも混んでいれば、メモリが足りている最初のもの（CPU の取り合いは遅くなるだけだが、メモリが足りないと打ち切られるため）。
// 返すのは { chosen: host か null, lines: 人が読む行 }。
export function choose(candidates) {
  const judged = candidates.map((c) => (c.skip ? c : { ...c, busy: judge(c.measure, c.sessions, c.memoryMin) }));
  const free = judged.find((c) => !c.skip && c.busy.length === 0);
  const fallback = free ? null : judged.find((c) => !c.skip && !c.busy.some((b) => b.kind === 'memory'));
  const chosen = free ?? fallback ?? null;
  const lines = judged.map((c) => {
    if (c.skip) return `${c.host}: とばした（${c.skip}）`;
    const why = c.busy.length ? `混んでいる（${c.busy.map((b) => b.text).join('・')}）` : '空いている';
    return `${c.host}: ${describe(c.measure, c.sessions, c.memoryMin)} → ${c === chosen ? (fallback ? `${why}が、メモリが足りているので選んだ` : '選んだ') : why}`;
  });
  if (fallback) lines.push('どのマシンも混んでいるので、メモリが足りている最初のマシンを選んだ');
  return { chosen: chosen?.host ?? null, lines };
}
