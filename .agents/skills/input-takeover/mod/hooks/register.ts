import type { EngineInterface, Register } from 'claude-code'

// キーボード・マウス・フォーカスを奪う操作。Bash はコマンドの位置、PowerShell は使う API で見分ける。
type SimpleCommand = { words: string[]; nested: boolean }
const basename = (word: string) => word.split(/[\\/]/).pop() ?? word
const INPUT_TOOLS = new Set(['osascript', 'cliclick', 'xdotool', 'ydotool', 'wtype'])
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'fish'])
const KEYWORDS = new Set(['then', 'do', 'else', 'elif', 'if', 'while', 'until', '!', '{'])
const WRAPPERS = new Set(['sudo', 'xargs', 'env', 'timeout', 'nohup', 'exec', 'time', 'command', 'doas', 'nice'])

// 頭の環境変数の割り当て（NAME=値）。
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/
// command -v・-V は、名前を調べるだけで流さない。
const LOOKUP_ONLY = /^-[a-zA-Z]*[vV]/

// 引用された引数は1語に保ち、コマンド置換は別のコマンドとして読む。
// シェルが値を入れる所（変数・コマンド置換）の前には EXPANDS を付け、語の中身がすべては見えないことを残す。
const EXPANDS = '\0'
const expandsAt = (source: string, i: number) => source[i] === '`' || (source[i] === '$' && /[A-Za-z0-9_{(@*]/.test(source[i + 1] ?? ''))
function simpleCommands(source: string): SimpleCommand[] {
  const commands: SimpleCommand[] = []
  let words: string[] = [], word = '', quoted = false
  const pushWord = () => { if (word || quoted) words.push(word); word = ''; quoted = false }
  const finish = () => { pushWord(); if (words.length) commands.push({ words, nested: false }); words = [] }
  for (let i = 0; i < source.length; i++) {
    const c = source[i]
    if (c === '\\' && source[i + 1] === '\n') { i++; continue }
    if (c === '\\' && i + 1 < source.length) { word += source[++i]; continue }
    if (c === '#' && !word && !quoted) {
      while (i < source.length && source[i] !== '\n') i++
      finish()
      continue
    }
    if (c === "'" || c === '"') {
      const quote = c; quoted = true
      let content = '', shown = ''
      while (++i < source.length && source[i] !== quote) {
        if (quote === '"' && source[i] === '\\' && i + 1 < source.length) i++
        else if (quote === '"' && expandsAt(source, i)) shown += EXPANDS
        content += source[i]
        shown += source[i]
      }
      if (quote === '"' && /\$\(|`/.test(content)) commands.push(...simpleCommands(`echo ${content}`).filter(cmd => cmd.nested))
      word += shown
      continue
    }
    if ((c === '$' && source[i + 1] === '(') || c === '`' || ((c === '<' || c === '>') && source[i + 1] === '(')) {
      const tick = c === '`', start = i + (tick ? 1 : 2)
      let depth = 1, j = start, quote = ''
      for (; j < source.length; j++) {
        const ch = source[j]
        if (ch === '\\') { j++; continue }
        if (quote) { if (ch === quote) quote = ''; continue }
        if (ch === "'" || ch === '"') { quote = ch; continue }
        if (tick ? ch === '`' : ch === ')') { if (--depth === 0) break }
        else if (!tick && ch === '(') depth++
      }
      commands.push(...simpleCommands(source.slice(start, j)).map(cmd => ({ ...cmd, nested: true })))
      word += `${EXPANDS}X`
      i = j
      continue
    }
    if (/\s/.test(c)) { pushWord(); if (c === '\n') finish(); continue }
    if (';&|()'.includes(c)) {
      // 2>&1 と >&- はリダイレクトで、コマンドの区切りではない。
      if (c === '&' && source[i - 1] === '>') { word += c; continue }
      finish(); continue
    }
    if (expandsAt(source, i)) word += EXPANDS
    word += c
  }
  finish()
  return commands
}

function commandWords(words: string[]) {
  const valueOptions: Record<string, string[]> = {
    sudo: ['-u', '-g', '-C', '-h', '-p', '-r', '-t', '-U', '-D', '--user', '--group', '--close-from', '--host', '--prompt', '--role', '--type', '--other-user', '--chdir'],
    xargs: ['-n', '-P', '-I', '-s', '-L', '-a', '-d', '-E', '--max-args', '--max-procs', '--max-chars', '--max-lines', '--arg-file', '--delimiter'],
    exec: ['-a'],
    nohup: [], command: [], time: [],
  }
  let i = 0
  while (i < words.length) {
    if (ASSIGNMENT.test(words[i])) { i++; continue }
    const name = basename(words[i])
    if (KEYWORDS.has(name)) { i++; continue }
    if (name === 'env') {
      i++
      while (i < words.length && (words[i].startsWith('-') || ASSIGNMENT.test(words[i]))) {
        if (['-u', '--unset', '-C', '--chdir'].includes(words[i])) i++
        i++
      }
      continue
    }
    if (name === 'timeout') {
      i++
      while (words[i]?.startsWith('-')) { if (['-s', '--signal', '-k', '--kill-after'].includes(words[i])) i++; i++ }
      i++; continue
    }
    if (Object.hasOwn(valueOptions, name)) {
      i++
      while (words[i]?.startsWith('-')) {
        if (name === 'command' && LOOKUP_ONLY.test(words[i])) return []
        if (valueOptions[name].includes(words[i])) i++
        i++
      }
      continue
    }
    break
  }
  return words.slice(i)
}

// 並んだコマンドの、最後のものの道具の名前。無ければ ''。
const lastTool = (commands: SimpleCommand[]) => basename(commandWords(commands[commands.length - 1]?.words ?? [])[0] ?? '')

// mod の実行環境は Node の Buffer を持たないので、PowerShell の UTF-16LE をここで読む。
function decodePowerShell(text: string) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  const bytes: number[] = []
  let bits = 0, value = 0
  for (const char of text.replace(/\s/g, '')) {
    if (char === '=') break
    const digit = alphabet.indexOf(char)
    if (digit < 0) return ''
    value = (value << 6) | digit
    bits += 6
    if (bits >= 8) { bits -= 8; bytes.push((value >> bits) & 255) }
  }
  let decoded = ''
  for (let i = 0; i + 1 < bytes.length; i += 2) decoded += String.fromCharCode(bytes[i] | (bytes[i + 1] << 8))
  return decoded
}

// heredoc の印（<<）が、シェルが heredoc として読む位置にあるか。読むなら、受け手のコマンドを読み始める位置を返す
// （引用の外なら行頭、"$(…)" のようなコマンド置換の中なら、その中身の頭）。引用の中・コメントの中なら null。
// 二重引用符の中のコマンド置換に入った heredoc（gh pr create --body "$(cat <<'EOF' … EOF)"）の本文を、コマンドとして読まないため。
function heredocStart(line: string, index: number): number | null {
  const stack: { kind: string; start: number }[] = []
  for (let j = 0; j < index; j++) {
    const c = line[j], top = stack[stack.length - 1]
    if (top?.kind === "'") { if (c === "'") stack.pop(); continue }
    if (c === '\\') { j++; continue }
    if (c === '$' && line[j + 1] === '(') { stack.push({ kind: '$(', start: j + 2 }); j++; continue }
    if (top?.kind === '"') { if (c === '"') stack.pop(); continue }
    if (c === '#' && (j === 0 || /[\s;&|()]/.test(line[j - 1]))) return null
    if (c === "'" || c === '"') { stack.push({ kind: c, start: j + 1 }); continue }
    if (c === ')' && top?.kind === '$(') stack.pop()
  }
  const top = stack[stack.length - 1]
  if (!top) return 0
  return top.kind === '$(' ? top.start : null
}

export const takesInputInBash = (command: string): boolean => {
  // heredoc は受け手が実行する場合だけ本文を見る。ファイルへ写す本文はコマンドではない。
  const lines = command.split('\n'), kept: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    kept.push(line)
    const heredocs = [...line.matchAll(/(?<!<)<<(?!<)(-?)\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/g)]
      .map(match => ({ match, start: heredocStart(line, match.index ?? 0) }))
      .filter(item => item.start !== null)
    for (const { match, start } of heredocs) {
      const receiver = lastTool(simpleCommands(line.slice(start ?? 0, match.index)))
      // 同じパイプの後続も本文を受け取る。;・&&・|| の後は別のコマンド。
      const suffix = line.slice((match.index ?? 0) + match[0].length)
      let pipelineEnd = suffix.length, pipe = -1, quote = ''
      for (let j = 0; j < suffix.length; j++) {
        const c = suffix[j]
        if (c === '\\' && quote !== "'") { j++; continue }
        if (quote) { if (c === quote) quote = ''; continue }
        if (c === "'" || c === '"') { quote = c; continue }
        if (c === '#' && (j === 0 || /[\s;&|()]/.test(suffix[j - 1]))) { pipelineEnd = j; break }
        if (c === '&' && (suffix[j - 1] === '>' || suffix[j + 1] === '>')) continue
        if (c === ';' || c === '&' || c === ')' || (c === '|' && suffix[j + 1] === '|')) { pipelineEnd = j; break }
        if (c === '|' && pipe < 0) pipe = j
      }
      const pipeline = suffix.slice(0, pipelineEnd)
      const downstream = pipe < 0 ? [] : simpleCommands(pipeline.slice(pipe + 1)).map(cmd => basename(commandWords(cmd.words)[0] ?? ''))
      const body: string[] = []
      while (++i < lines.length && (match[1] ? lines[i].replace(/^\t+/, '') : lines[i]) !== match[3]) body.push(lines[i])
      // 区切りを引用しない heredoc（<<EOF）は、本文のコマンド置換をシェルが実行する。引用した区切り（<<'EOF'）の本文は文字のまま。
      if (!match[2]) for (const sub of body.join('\n').match(/\$\([^)]*\)|`[^`]*`/g) ?? []) kept.push(`: ${sub}`)
      // コマンド置換の中の heredoc は、置換の結果を受けるコマンド（bash -c "$(cat <<'EOF' …)"・eval・ssh）が本文を実行することがある。
      const outer = lastTool(start ? simpleCommands(line.slice(0, Math.max(0, start - 2))) : [])
      const receivers = [receiver, ...downstream]
      if ([...receivers, outer].some(name => INPUT_TOOLS.has(name))) return true
      if ([...receivers, outer].some(name => SHELLS.has(name) || name === 'ssh' || name === 'eval') && takesInputInBash(body.join('\n'))) return true
    }
  }
  const cmds = simpleCommands(kept.join('\n'))
  let capture = false, open = false
  // 1つのコマンドを、コマンドの語と引数から見る。
  const check = (raw: string, args: string[], nested: boolean) => {
    const name = basename(raw).toLowerCase()
    if ((INPUT_TOOLS.has(name) && !(name === 'osascript' && readsWithoutInput(args))) || (name === 'hyprctl' && args[0] === 'dispatch')) return true
    if (name === 'open') open = true
    if (name === 'screencapture') {
      capture = true
      if (nested || !capturesWithoutInput(args.join(' '))) return true
    }
    const scriptFlag = args.findIndex(arg => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg))
    if ((SHELLS.has(name) || name === 'eval') && (name === 'eval' || scriptFlag >= 0)) {
      const inner = name === 'eval' ? args.join(' ') : args[scriptFlag + 1]
      if (inner && takesInputInBash(inner)) return true
    }
    if (/^(?:powershell|pwsh)(?:\.exe)?$/.test(name)) {
      const index = args.findIndex(arg => /^-(?:c|command|encodedcommand|enc|e)$/i.test(arg))
      if (index >= 0 && args[index + 1]) {
        const encoded = /^-(?:encodedcommand|enc|e)$/i.test(args[index])
        const inner = encoded ? decodePowerShell(args[index + 1]) : args.slice(index + 1).join(' ')
        if (takesInputInPowerShell(inner)) return true
      }
    }
    return false
  }
  for (const item of cmds) {
    const [raw = '', ...args] = commandWords(item.words)
    if (check(raw, args, item.nested)) return true
    // ラッパー（sudo・xargs など）の値を取る選択肢は覚えきれず、読み違えると後ろのコマンドを見落とす。
    // そこで、ラッパーの後ろの、- で始まらない語のそれぞれから始まるコマンドも同じ規則で見る（止める側に倒す）。
    // sudo grep osascript f のように、ラッパーの下のコマンドの引数に道具の名前があるだけの形も止まるが、まれで、鍵を求めるだけで済む。
    const first = item.words.findIndex(word => !ASSIGNMENT.test(word) && !KEYWORDS.has(word))
    const wrapper = first < 0 ? '' : basename(item.words[first])
    if (!WRAPPERS.has(wrapper) || (wrapper === 'command' && LOOKUP_ONLY.test(item.words[first + 1] ?? ''))) continue
    for (let j = first + 1; j < item.words.length; j++) {
      if (!item.words[j].startsWith('-') && check(item.words[j], item.words.slice(j + 1), item.nested)) return true
    }
  }
  return capture && (open || /[<>]\(/.test(command))
}

// osascript の JavaScript が、画面とアプリの情報を読むのに使う API の名前（$. の後ろ）。ここに無い名前は、何をするか分からないので止める。
const SCRIPT_READS =
  /^(?:kCG\w+|CGWindowList\w+|CGEventSource\w+|CGMainDisplayID|CGDisplay(?:Bounds|Copy\w+|Is\w+|Mode(?:Get\w+|Release)|(?:Model|Serial|Unit|Vendor)Number|(?:Mirrors|Primary)Display|Pixels\w+|Rotation|ScreenSize)|CGGet(?:Active|Online)DisplayList|CG(?:Rect|Point|Size)\w+|CGPreflight\w+|CGSessionCopyCurrentDictionary|CFRelease|CFBridgingRelease|AXIsProcessTrusted|NS(?:Event|Screen|Workspace|RunningApplication|ProcessInfo|String|MutableString|Array|Dictionary|Number|Date|URL|FileManager|FileHandle|UTF8StringEncoding|Make\w+)|exit)$/
// 読むのに使う API の先で、アプリを動かす・前に出す・終わらせる名前と、中身の見えないものを読み込む名前。
const SCRIPT_TAKES_INPUT =
  /\b(?:Application|Library|Automation|Function|eval)\b|activate|\b(?:un)?hide|open(?:URL|File|App|Untitled)|selectFile|showSearch|launchApp|[tT]erminate|perform(?:Selector|Action)/

// osascript が、画面やファイルの情報を読むだけか。内容を -e に書いた JavaScript で、上の読む API だけを使うものを通す。
// AppleScript（相手のアプリに頼んで動く）と、内容の見えないもの（ファイル・標準入力・変数）は、読むだけと言い切れないので止める。
function readsWithoutInput(args: string[]) {
  let language = '', source = ''
  let i = 0
  for (; i < args.length && args[i].startsWith('-'); i += 2) {
    if (args[i] === '-l') language = args[i + 1] ?? ''
    else if (args[i] === '-e') source += `${args[i + 1] ?? ''}\n`
    else return false
  }
  if (language !== 'JavaScript' || source.includes(EXPANDS) || SCRIPT_TAKES_INPUT.test(source)) return false
  // $ と ObjC は、名前がそのまま見える形（$.CGMainDisplayID・$(…)・テンプレートの ${…}）でだけ読む。別の名前に入れる・[ ] で引く形は止める。
  if (/\$(?![.({])/.test(source) || /\bObjC\b(?!\.(?:import|unwrap|deepUnwrap|wrap|castRefToObject|castObjectToRef)\b)/.test(source)) return false
  return source.includes('ObjC.import') && [...source.matchAll(/\$\.(\w*)/g)].every(([, name]) => SCRIPT_READS.test(name))
}

// screencapture -h の選択肢のうち、選ばせる（-i・-w・-s・-W・-J・-U）、撮った後に開く・画面を出す（-P・-B・-M・-u・-d）、
// 録画（-v。止めるまで画面を使い続ける）、利用者の既定の設定で撮る（-p。撮った後の小窓や開く先がその設定しだい）もの。
const CAPTURE_TAKES_FOCUS = /[iwsWJUPBMudvp]/
// 値を続けて書く選択肢（-l123・-R0,0,10,10・-tpng など）。そこから後の文字は値なので、選択肢として読まない。
// 値を取る -B・-J は、CAPTURE_TAKES_FOCUS で先に止まるので入れない。
const CAPTURE_WITH_VALUE = /[lRDtTVG]/

function capturesWithoutInput(args: string) {
  let target = false
  for (const word of args.split(/\s+/)) {
    if (!/^-[a-zA-Z]/.test(word)) continue
    for (const letter of word.slice(1)) {
      if (CAPTURE_TAKES_FOCUS.test(letter)) return false
      if (letter === 'l' || letter === 'R') target = true
      if (CAPTURE_WITH_VALUE.test(letter)) break
    }
  }
  return target
}
// キーとマウスを送る API（SendKeys・SendInput・keybd_event・mouse_event・SetCursorPos）、UI Automation、窓を前に出す API（AppActivate・SetForegroundWindow）。
const takesInputInPowerShell = (command: string) =>
  /SendKeys|SendInput|keybd_event|mouse_event|SetCursorPos|AppActivate|SetForegroundWindow|System\.Windows\.Automation|UIAutomation/i.test(command)

// 鍵は machine-locks skill の土台（scripts/locks.cjs）が、同じマシンのセッションどうしで取り合う「input」の鍵。
// 持ち主が外さずに落ちても、見込みの時刻（until）を過ぎるか、持ち主の Claude Code のプロセスが無くなれば外れたとみなす。
// mod の $.fs には、排他で作る API も消す API も無いので、置く・外すは土台のスクリプトに任せる。
type InputLock = { session: string; root: string; what: string; since?: number; until: number }
type LockState = 'free' | 'held' | 'expired' | 'dead'
type Status = { state: LockState; lock: InputLock | null; last: InputLock | null; alive: boolean | null }

const TOOL = 'mcp__input-takeover__input_takeover'

// 土台は同じリポジトリの隣の skill にある。mod のフォルダーは symlink で読み込まれることがあるので、実体のパスから割り出す。
// 呼ぶ側の時計（$.clock）を渡し、テストと実物で同じ時刻で決める。
async function locks($: EngineInterface, args: string[], session?: string) {
  const { realPath } = await $.fs.stat($.plugin.root, { resolve: true })
  const cli = `${realPath ?? $.plugin.root}/../../machine-locks/scripts/locks.cjs`
  const argv = ['node', cli, ...args, '--now', String(await $.clock.now()), '--session', session ?? (await $.session.id()), '--root', await $.session.root()]
  const { exitCode, stdout, stderr } = await $.process.run(argv)
  if (exitCode !== 0) throw new Error(`鍵の土台（machine-locks skill の scripts/locks.cjs）が ${exitCode} で終わった: ${stderr.trim()}`)
  return JSON.parse(stdout) as unknown
}

// 鍵を扱えなかったときに、直すために見る所。
const LOCKS_HINT = 'yorozuya を pull し直すか、machine-locks skill が input-takeover skill の隣にあるかを確かめ'

const lockStatus = async ($: EngineInterface) => (await locks($, ['status', 'input'])) as Status
const effectiveLock = async ($: EngineInterface) => (await lockStatus($)).lock ?? undefined

// 鍵を置く前に、ユーザーに AskUserQuestion のダイアログで了承を取る（input-takeover skill の手順1）。画面とフォーカスを奪うので、ユーザーが手を離せる時機をユーザーが決める。
// 返答の文で問うのでなくダイアログにするのは、答えを mod が自分で受け取れるため（セッションが了承を得たと言うだけでは確かめられない）と、ダイアログなら通知が飛び、席を外していても気づけるため。
// 問いは start の中で出すので、伝えた操作（what）と了承がずれず、ほかのセッションの知らせを了承と取り違えることもない。
// 了承の要る start は、何をするかと注意（briefing）を問いの文に入れたダイアログを、その場で出す。
// ADR: 何に了承するかは、セッションの地の文でなく問いの文に入れる。ターンの途中でセッションが道具の前に書いた長い文は、Claude Code が短い要約に置き換えて表示し、ユーザーに届かないため。注意が多いとスマホの画面で選択肢が下へ押し出されるが、何に了承するかを欠かせないので受け入れる。$.ui.ask は AskUserQuestion の呼び出しとして PreToolUse の hook を通るので、問いの形を絞る hook を置くなら、見出し「入力の占有」と選択肢「始める」「やめる」でこのダイアログを見分けて通す。
const APPROVE = '始める'
const HEADER = '入力の占有'
const ASK_LINE = '画面・キーボード・マウスを使い始めてよいですか？'

// 了承してから始まるまでの間。ダイアログに答えた手を離す時間を取る。
// $.clock の待ちは hook の持ち時間（10秒）に数えられ、超えると start が打ち切られるので、それより短くする。
const GRACE_MS = 5000
// 了承は、セッションごとに了承した時から10分続け、その間に自分の鍵が効いていれば、別の what に移る start も問わない（notes のある別の what は除く。使い続けても延ばさない）。
// 1つの作業で鍵を持ったまま別の操作に移るたびに問うと、了承が多すぎるため。「やめる」は続けない（次の start でまた問う）。
// ADR: 鍵が効いていない start（end で返した後・見込みの時間を過ぎて切れた後）は、10分のうちでも問う。どちらも mod がユーザーに使ってよいと知らせており、手元の操作に戻ったユーザーから黙って取り直すと、いつ触ってよいかが分からなくなるため。
const APPROVAL_TTL_MS = 10 * 60 * 1000

type Platform = 'macos' | 'windows' | 'wsl' | 'linux' | 'unknown'
// 占有の間にユーザーがしてよいこと・いけないこと（user）と、自動操作をするセッションへの注意（agent）。マシンや入力の共有の仕方で変わるので、環境ごとに書く。
// ADR: 環境ごとの注意は、ホームの下の設定ファイル（RULES_FILE）から読む。どの環境でも使える作りは公開し、環境に固有の並び（キーボードとマウスをほかのマシンと共有しているなど）は利用者が持つため。
type MachineRules = { machine: string; user: string[]; agent: string[] }
const RULES_FILE = 'input-takeover-rules.json'
const DEFAULT_RULES: MachineRules = { machine: 'このマシンの', user: ['このマシンのキーボードとマウスに触れない'], agent: [] }

// 1要素が改行の無い1行の文字列の配列か。改行を通すと、行頭の「・」を偽った行を足せてしまう。
const isLines = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(line => typeof line === 'string' && line !== '' && !/[\r\n\v\f\u0085\u2028\u2029]/.test(line))

// 設定が無い・読めない・形が違うときは、既定の注意だけを出す（読めないことはセッションに伝える）。
async function machineRules($: EngineInterface, platform: Platform): Promise<{ rules: MachineRules; problem?: string }> {
  const path = `${await homeDir($)}/.claude/${RULES_FILE}`
  if (!(await $.fs.exists(path))) return { rules: DEFAULT_RULES }
  try {
    const all = JSON.parse((await $.fs.read(path)) as string) as Record<string, unknown>
    const entry = (all?.[platform] ?? all?.['default']) as Partial<MachineRules> | undefined
    if (entry === undefined) return { rules: DEFAULT_RULES }
    const user = entry.user ?? DEFAULT_RULES.user
    const agent = entry.agent ?? []
    if (typeof entry.machine !== 'string' || !isLines(user) || !isLines(agent)) throw new Error('machine は文字列、user と agent は1行ずつの文字列の配列で書く')
    return { rules: { machine: entry.machine, user, agent } }
  } catch (error) {
    return { rules: DEFAULT_RULES, problem: `~/.claude/${RULES_FILE} を読めなかったので、既定の注意だけを出した（${String(error)}）。` }
  }
}

const briefing = (what: string, minutes: number, rules: MachineRules, notes: string[]) =>
  [
    `「${what}」で、${rules.machine}画面・キーボード・マウスを${minutes}分ほど使います（了承から${GRACE_MS / 1000}秒後に始めます）。その間:`,
    ...[...rules.user, ...notes].map(rule => `・${rule}`),
    `了承から${APPROVAL_TTL_MS / 60000}分は、別の操作に移るときも聞きません。`,
    ASK_LINE,
  ].join('\n')

async function platformOf($: EngineInterface): Promise<Platform> {
  try {
    return (await $.session.info()).platform ?? 'unknown'
  } catch {
    return 'unknown'
  }
}
const declined = (answer: string) =>
  answer === ''
    ? 'ダイアログが空の答えを返したので、鍵を置きませんでした。始めずに、ユーザーの指示を待ってください。'
    : `ユーザーが「${APPROVE}」を選ばなかったので、鍵を置きませんでした。始めずに、ユーザーの指示を待ってください（答えに時機や条件があれば、それに従う）。ユーザーの答え: ${answer}`
// ダイアログが答えのないまま終わったとき。ユーザーが閉じたときと、hook などに断られて出なかったとき（-p で動いているときも）は、どちらも $.ui.ask が例外になるので、理由をそのまま渡して見分けさせる。
const notAnswered = (reason: string) =>
  `了承のダイアログが答えのないまま終わったので、鍵を置きませんでした。ユーザーがダイアログを閉じたときも、hook などに断られてダイアログが出なかったときも、問える人のいない -p で動いているときも、こうなります。理由: ${reason}。理由がユーザーの閉じたことを示していなければ、ダイアログは出ていないので、この理由をユーザーに伝えて指示を待ってください。閉じられたのなら、始めずにユーザーの指示を待ってください。`

// Windows は USERPROFILE を先に見る。Git Bash から継いだ HOME は /c/Users/... の形で、そのままでは開けない。
async function homeDir($: EngineInterface) {
  const home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME')) || ''
  return home.replace(/\\/g, '/').replace(/\/+$/, '')
}

// 効いている鍵のファイル（土台が置く）。
const lockPath = async ($: EngineInterface) => `${await homeDir($)}/.claude/locks/input.json`

// 鍵の隣に置く、この mod だけが使う記録（了承・終わったセッションの鍵）と、土台が書く知らせの札（claims）。
// 了承・終わりの記録は、読んでから書くまでにほかのセッションに消されても、問い直すか、終わりの hook の書き直しで済む。
async function recordPath($: EngineInterface, name: 'approved' | 'ended' | 'claims') {
  return `${await homeDir($)}/.claude/locks/input.${name}.json`
}

// 読めない・壊れているときは空とみなす。
async function readRecord<T>($: EngineInterface, path: string): Promise<Record<string, T>> {
  if (!(await $.fs.exists(path))) return {}
  try {
    const parsed = JSON.parse((await $.fs.read(path)) as string)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, T>) : {}
  } catch {
    return {}
  }
}

// 時計が戻って未来の時刻が残っても、了承と見なさない。
const isFresh = (approvedAt: unknown, now: number) => typeof approvedAt === 'number' && now - approvedAt >= 0 && now - approvedAt < APPROVAL_TTL_MS

async function isApproved($: EngineInterface, session: string) {
  return isFresh((await readRecord<number>($, await recordPath($, 'approved')))[session], await $.clock.now())
}

// 期限を過ぎた分は書くときに落とし、ファイルが膨らまないようにする。
// 書けなくても鍵は置く。次の start でまた問うだけになる。
async function recordApproval($: EngineInterface, session: string, approvedAt: number) {
  try {
    const now = await $.clock.now()
    const path = await recordPath($, 'approved')
    const kept = Object.fromEntries(Object.entries(await readRecord<number>($, path)).filter(([, at]) => isFresh(at, now)))
    await $.fs.write(path, JSON.stringify({ ...kept, [session]: approvedAt }))
  } catch {
    // 上のとおり。
  }
}

// 鍵が外れたら・切れたら、すぐユーザーに知らせる。ユーザーは、いつ手元の操作に戻ってよいかを自分では知れないため。
// 会話の1行に加え、toast と OS の通知も出す。自動操作の間、ユーザーはそのペインを見ていない・席を外していることが多いため。
// 書く文は、skill に頼らず mod が出す（外す経路のどれでも漏れないように）。
const NOTICE_TITLE = 'キーボードとマウス'
const RETURNED = 'キーボードとマウスを返しました。もう使って大丈夫です。'
const minutesLeft = (lock: InputLock, now: number) => Math.ceil((lock.until - now) / 60000)
// 返した後に、ほかのセッションがもう鍵を置いていれば、使ってよいとは言わず、その操作の途中だと伝える。
const inUseBy = (lock: InputLock, now: number) =>
  `キーボードとマウスは、いま ${lock.root} の「${lock.what}」が使っています（あと${minutesLeft(lock, now)}分の見込み）。`
async function afterReturn($: EngineInterface, session: string) {
  const held = await effectiveLock($)
  return held === undefined || held.session === session ? RETURNED : inUseBy(held, await $.clock.now())
}
const returnedNotice = (what: string, after: string) => `「${what}」が終わりました。${after}`
const sessionEndedNotice = (what: string, root: string, after: string) => `${root} のセッションが終わったので、「${what}」の鍵を外しました。${after}`
const expiredNotice = (what: string, root: string) =>
  `${root} の「${what}」の鍵が、外されないまま見込みの時間を過ぎて切れました。キーボードとマウスは使えますが、操作が続いていることもあるので、画面が止まっているのを見てから使ってください。`

// 続けてよい失敗は、デバッグのログにだけ残す。
const debug = ($: EngineInterface, text: string) => $.ui.log(`input-takeover: ${text}`, { to: 'debug' })

async function announce($: EngineInterface, text: string) {
  $.ui.log(text)
  $.ui.toast(text, { timeoutMs: 15000 })
  // 通知が切ってある・出せない環境では、会話と toast だけになる。
  await $.ui.notify(text, { title: NOTICE_TITLE }).catch(() => undefined)
}

// 持ち主が見ていられない終わり方（セッションの終わり・落ちた・見込みの時間切れ）は、同じマシンのセッションが鍵を見張って知らせる。
// セッションが終わるときは通知を出せず（$.ui.notify が exiting で出ない）、落ちたときは終わりの hook も走らないため。
// 持ち主が生きていれば、時間切れは持ち主がすぐ知らせ、ほかのセッションは OTHERS_WAIT_MS 待ってから知らせる（持ち主のペインに出るほうが分かりやすい）。
// NOTICE_WINDOW_MS より古いものは知らせない（しばらく誰もいなかった後に立ち上がったセッションが、古い話を出さないように）。
const WATCH_MS = 15 * 1000
const OTHERS_WAIT_MS = 60 * 1000
const NOTICE_WINDOW_MS = 10 * 60 * 1000

// 記録の時刻が、まだ知らせてよい間にあるか。
const isRecent = (at: unknown, now: number) => typeof at === 'number' && now - at < NOTICE_WINDOW_MS

// NOTICE_WINDOW_MS を過ぎた分は書くときに落とし、ファイルが膨らまないようにする。
const keepFresh = <T extends { at: number }>(record: Record<string, T>, now: number) =>
  Object.fromEntries(Object.entries(record).filter(([, r]) => isRecent(r?.at, now)))

// セッションが終わって外した鍵。キーは終わったセッション。until はその鍵の見込みの時刻で、どの鍵の終わりかを見分ける。
// 同時に終わったセッションの書き込みで消えたら、一度だけ書き直す。
type Ended = { root: string; what: string; until: number; at: number }
async function recordEnded($: EngineInterface, lock: InputLock) {
  const path = await recordPath($, 'ended')
  for (let i = 0; i < 2; i++) {
    const now = await $.clock.now()
    await $.fs.write(path, JSON.stringify({ ...keepFresh(await readRecord<Ended>($, path), now), [lock.session]: { root: lock.root, what: lock.what, until: lock.until, at: now } }))
    if ((await readRecord<Ended>($, path))[lock.session]?.until === lock.until) return
  }
  debug($, `終わった鍵の記録を書けなかった（${lock.what}）`)
}

// 同じ知らせを出すのは1つのセッションだけにする。札は土台が取り合いの順番の中で取るので、同時に取りに来ても1つだけが取れる。
// 取った札は NOTICE_WINDOW_MS のあいだ覚える。取られた札は、土台を呼ばずにファイルで見て済ませる（見張りは15秒ごとに走るため）。
async function claimNotice($: EngineInterface, key: string, session: string) {
  if (await hasNoticed($, key)) return false
  const { claimed } = (await locks($, ['claim', 'input', '--key', key, '--keep-ms', String(NOTICE_WINDOW_MS)], session)) as { claimed: boolean }
  return claimed
}

const expiredKey = (lock: InputLock) => `expired:${lock.session}:${lock.until}`
// 返したことを知らせた鍵。二度目の end やセッションの終わりで、また知らせないよう覚える。
const returnedKey = (lock: InputLock) => `returned:${lock.session}:${lock.until}`
// 持ち主のセッションが終わった鍵。終わりの hook が記録したものも、落ちて見つかったものも、同じ鍵で一度だけ知らせる。
const endedKey = (lock: { until: number }, session: string) => `ended:${session}:${lock.until}`
// 札の記録には古いものが残りうる（書くときにしか落とさない）ので、NOTICE_WINDOW_MS より古い札は取られていないものとみなす（土台と同じ）。
const hasNoticed = async ($: EngineInterface, key: string) => {
  const at = (await readRecord<{ at?: unknown }>($, await recordPath($, 'claims')))[key]?.at
  return isRecent(at, await $.clock.now())
}

// 外されないまま見込みの時間を過ぎた鍵を知らせる。
// hasWaited は、ほかのセッションの時間切れを待たずに知らせるか。start が上書きする前は、待つと知らせが消えるので待たない。
async function noticeExpired($: EngineInterface, lock: InputLock, options: { hasWaited?: boolean } = {}) {
  const now = await $.clock.now()
  const session = await $.session.id()
  const late = now - lock.until
  if (late < 0 || late >= NOTICE_WINDOW_MS) return
  if (lock.session !== session && late < OTHERS_WAIT_MS && !options.hasWaited) return
  // 持ち主のセッションが終わっていれば、時間切れでなく終わったことを知らせる（下の watch）。
  if ((await readRecord<Ended>($, await recordPath($, 'ended')))[lock.session]?.until === lock.until) return
  if (await claimNotice($, expiredKey(lock), session)) await announce($, expiredNotice(lock.what, lock.root))
}

// 持ち主のセッション（owner）が終わった鍵を知らせる。
async function noticeEnded($: EngineInterface, lock: { what: string; root: string; until: number }, owner: string) {
  const session = await $.session.id()
  if (await claimNotice($, endedKey(lock, owner), session)) await announce($, sessionEndedNotice(lock.what, lock.root, await afterReturn($, session)))
}

// 置かれたままの鍵（切れたもの・持ち主が落ちたもの）の終わりを知らせ、終わりを知らせ終えたものは片付ける。
// 切れた鍵は、持ち主が生きている間は残す。時間切れ（操作が続いているかもしれない）の後に、持ち主が終わったことを知らせるため（終わりの hook が記録するか、落ちたのを見つける）。
async function noticeLast($: EngineInterface, status: Status, options: { hasWaited?: boolean } = {}) {
  const last = status.last
  if (last === null || (status.state !== 'expired' && status.state !== 'dead')) return
  const late = (await $.clock.now()) - last.until
  if (status.alive === false) {
    // 時間切れを知らせる前に落ちていたら、終わったことだけを知らせる（同じ出来事を2つ続けて知らせないため）。
    if (status.state === 'expired') await claimNotice($, expiredKey(last), await $.session.id())
    // 落ちたのがここで見つかるのは、終わりの hook が走らなかったときだけ。
    // 切れてから NOTICE_WINDOW_MS を過ぎて落ちたものは、古い話なので知らせずに片付ける。
    if (status.state === 'dead' || late < NOTICE_WINDOW_MS) await noticeEnded($, last, last.session)
  } else if (status.state === 'expired') {
    await noticeExpired($, last, options)
  }
  // 片付けると見張りが土台を呼ばずに済む（見張りは鍵のファイルがあるときだけ土台を呼ぶ）。知らせた鍵だけを消す。
  if (status.alive === false || late >= NOTICE_WINDOW_MS) await locks($, ['clear', 'input', '--holder', last.session, '--until', String(last.until)])
}

async function watch($: EngineInterface) {
  const now = await $.clock.now()
  for (const [ended, lock] of Object.entries(await readRecord<Ended>($, await recordPath($, 'ended')))) {
    if (!isRecent(lock?.at, now)) continue
    await noticeEnded($, lock, ended)
  }
  // 鍵のファイルが無いときは、土台を呼ばない（見張りは15秒ごとに、同じマシンのセッションの数だけ走るため）。
  if (await $.fs.exists(await lockPath($))) await noticeLast($, await lockStatus($))
}

// 同じフォルダのセッションの鍵は、立ち上がり直す前の自分のものとみなし、start と end で引き継がせる。
// 立ち上がり直すとセッションの id が変わり、前身の鍵を外すことも延ばすこともできなくなるため。
const isOwn = (lock: InputLock, session: string, root: string) => lock.session === session || lock.root === root

const START_FIRST = `キーボード・マウス・フォーカスを奪う操作です。input-takeover skill を読み、${TOOL} を { action: "start", what: 何をするか, minutes: 見込みの分 } で呼んで鍵を置いてから、もう一度実行してください（自分の鍵の見込みの時間を過ぎたときも置き直します）。`

// ほかのセッションの鍵の持ち主と残りの分。
async function describeLock($: EngineInterface, lock: InputLock) {
  return `${lock.root} の「${lock.what}」、あと${minutesLeft(lock, await $.clock.now())}分の見込み`
}

async function heldByMessage($: EngineInterface, lock: InputLock) {
  const held = await describeLock($, lock)
  if (lock.root === (await $.session.root())) {
    if ((await lockStatus($)).alive === true) return `同じフォルダの別のセッションが操作中です（${held}）。鍵が外れてから流し直してください。`
    return `このフォルダのセッションが置いた鍵が効いています（${held}）。立ち上がり直す前の自分の鍵なら、${TOOL} の start を呼び直して引き継いでから、流し直してください。`
  }
  return `ほかのセッションが、入力を奪う操作の途中です（${held}）。同時に動かすと、クリックや入力が互いの窓に入って両方とも失敗します。鍵が外れるか見込みの時間を過ぎてから、${TOOL} の start で鍵を置いて流し直してください。`
}

// 自分の鍵が効いていれば通す。土台を呼べなければ止める（鍵を確かめられないまま入力を奪わない）。
async function checkInputTakeover($: EngineInterface) {
  let lock: InputLock | undefined
  try {
    lock = await effectiveLock($)
  } catch (error) {
    return `入力の鍵を確かめられないので止めました。${String(error)}。${LOCKS_HINT}てください。`
  }
  if (lock === undefined) return START_FIRST
  return lock.session === (await $.session.id()) ? undefined : heldByMessage($, lock)
}

async function start($: EngineInterface, input: { what?: unknown; minutes?: unknown; notes?: unknown }, signal: AbortSignal | undefined) {
  const { what, minutes, notes } = input
  const session = await $.session.id()
  const root = await $.session.root()
  if (typeof what !== 'string' || what === '' || typeof minutes !== 'number' || !Number.isFinite(minutes) || !(minutes > 0)) {
    return { deny: 'start には what（何をするか）と minutes（見込みの分、正の数）が要ります。' }
  }
  if (notes !== undefined && !isLines(notes)) return { deny: 'notes は、ユーザーに伝える文に足す注意の文の配列です（1つの要素が改行の無い1行）。' }
  const hasNotes = Array.isArray(notes) && notes.length > 0
  const status = await lockStatus($)
  const held = status.lock ?? undefined
  if (held !== undefined && (!isOwn(held, session, root) || (held.session !== session && status.alive === true))) return { deny: await heldByMessage($, held) }
  // 問わないのは、このセッションの鍵が効いているときだけ。同じ what の置き直しは、了承を受けた操作が延びたときなので問わない。別の what は、了承から APPROVAL_TTL_MS のうちなら問わない。
  // 効いている鍵が無ければ（end で返した後・切れた後）、了承のうちでも問う（上の APPROVAL_TTL_MS の ADR）。了承の記録は消さず、この条件で問い直させる。
  // 同じフォルダのほかのセッションの鍵（立ち上がり直す前の自分か、同じフォルダで動くほかのセッション）の引き継ぎには、了承のうちでも取り直す。そのセッションのユーザーの操作の最中かもしれないため。
  const takesOver = held !== undefined && held.session !== session
  // notes のある別の what は、了承のうちでも問う。作業に限った注意は、問わなければユーザーに届かないため。
  const asks = takesOver || held === undefined || (held.what !== what && (hasNotes || !(await isApproved($, session))))
  const { rules, problem } = await machineRules($, await platformOf($))
  let approvedAt = 0
  if (asks) {
    const text = briefing(what, minutes, rules, (notes as string[] | undefined) ?? [])
    let answer: string
    try {
      answer = await $.ui.ask(text, { options: [APPROVE, 'やめる'], header: HEADER })
    } catch (error) {
      debug($, `了承のダイアログが答えのないまま終わった: ${String(error)}`)
      return { deny: notAnswered(String(error)) }
    }
    if (answer !== APPROVE) return { deny: declined(answer) }
    approvedAt = await $.clock.now()
  }
  // 待つ間もほかのセッションに始めさせないよう、鍵は待つ前に置き、待つ分だけ長く取る。
  const grace = asks ? GRACE_MS : 0
  if (!Number.isFinite(grace + minutes * 60000 + (await $.clock.now()))) return { deny: 'minutes が大きすぎます。' }
  // 上書きすると、見張りがまだ知らせていない前の鍵の終わりが消えるので、先に知らせる。知らせは鍵を置くのを妨げない。
  await noticeLast($, await lockStatus($), { hasWaited: true }).catch(error => debug($, `前の鍵の終わりを知らせられなかった: ${String(error)}`))
  // 答えを待つ間にほかのセッションが鍵を置いていれば、置けずにその鍵が返る。
  const placed = (await locks($, ['acquire', 'input', '--what', what, '--ms', String(grace + minutes * 60000), '--same-root'])) as { ok: boolean; heldBy?: InputLock }
  if (!placed.ok) return { deny: placed.heldBy === undefined ? '鍵を置けなかった。start を呼び直し、続くならユーザーに知らせる。' : await heldByMessage($, placed.heldBy) }
  // 待つ間にユーザーが中断したら、鍵を外して断る。了承した後でも、始める前の中断はやめる合図なので。
  if (grace > 0) {
    const aborted = await $.clock.sleep(grace, { signal }).then(
      () => false,
      () => true,
    )
    if (aborted) {
      await locks($, ['release', 'input', '--same-root'])
      return { deny: '始める前の待ちが中断されたので、鍵を外しました。始めずに、ユーザーの指示を待ってください。' }
    }
    // 了承を記録するのは、待ちを中断されずに始めたときだけ。中断は了承を取り下げる合図なので（中断の後は鍵も無いので、次の start は問う）。10分は答えた時から数える。
    await recordApproval($, session, approvedAt)
  }
  const cautions = rules.agent.length > 0 ? `この環境の注意: ${rules.agent.join(' ')}` : ''
  return {
    result: [
      `鍵を置いた（${minutes}分）。操作を始める前に、地の文に「いまからキーボードとマウスを使います。触らないでください」と一文で書く。終わったら、途中でやめたときも、end で外す。延びるときは start を呼び直す。`,
      cautions,
      problem ?? '',
    ]
      .filter(Boolean)
      .join('\n'),
  }
}

async function end($: EngineInterface) {
  const session = await $.session.id()
  const { released } = (await locks($, ['release', 'input', '--same-root'])) as { released: InputLock | null }
  if (released !== null) {
    const notice = returnedNotice(released.what, await afterReturn($, session))
    if (await claimNotice($, returnedKey(released), session)) {
      // 時間切れ・終わりをまだ知らせていなければ、ほかのセッションが後から出さないよう、知らせたことにする。
      await claimNotice($, expiredKey(released), session)
      await claimNotice($, endedKey(released, released.session), session)
      await announce($, notice)
    }
    return {
      result: `鍵を外し、ユーザーに「${notice}」と知らせた（会話・toast・通知。同じ鍵をもう知らせていれば出さない）。返答の文にも、この知らせのとおりに、キーボードとマウスを返したことと、もう使ってよいか（ほかのセッションが使っていればそのこと）を書く。次の start は、了承のうちでも取り直す。`,
    }
  }
  const held = await effectiveLock($)
  return {
    result:
      held === undefined
        ? '外す鍵は無かった（置いていないか、見込みの時間を過ぎていた）。鍵を置いて操作していたなら、返答の文で、キーボードとマウスをもう使ってよいことを書く。'
        : `外す鍵は無かった。効いているのはほかのセッションの鍵（${await describeLock($, held)}）。`,
  }
}

export const register: Register = on => {
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    if (takesInputInBash(e.command)) {
      const reason = await checkInputTakeover($)
      if (reason !== undefined) return { deny: reason }
    }
    return next(e)
  })

  // PowerShell のツールは Windows でだけ登録されるので、ほかの OS の型には無い。
  on('tool.call', { tool: /^PowerShell$/ }, async ($, e, next) => {
    const { command } = e as { command?: unknown }
    if (typeof command === 'string' && takesInputInPowerShell(command)) {
      const reason = await checkInputTakeover($)
      if (reason !== undefined) return { deny: reason }
    }
    return next(e)
  })

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    // 読み込み直すと every は止まり、session.start がまた走るので、ここで張り直せば1本のままになる。
    // 人のいないセッション（-p・SDK）は見張らない。知らせを引き受けると、誰にも見えないまま済んだことになるため。
    if (e.isInteractive) {
      $.clock.every(WATCH_MS, () => {
        watch($).catch(error => debug($, `入力の鍵の見張りが失敗した: ${String(error)}`))
      })
    }
    await $.tool.register({
      name: 'input_takeover',
      isDeferred: false,
      description:
        'キーボード・マウス・フォーカスを奪う操作（osascript・cliclick・screencapture（窓か範囲を指して撮るだけのものを除く）・xdotool・SendKeys・UI Automation、それらを中で使うスクリプト）の鍵を、同じマシンのセッションどうしで取り合う。input-takeover skill の手順で使う。start は、ユーザーにダイアログで了承を取ってから鍵を置く。了承の要る start は、何をするか・見込みの分・ユーザーへの注意を問いの文に入れたダイアログを出し、「始める」なら鍵を置く。伝える文をセッションが地の文に書く必要はない（了承から10分のうちは、同じフォルダのほかのセッションの鍵の引き継ぎと、notes のある別の what を除いて問わない。鍵が効いていない start（end で返した後・時間切れの後）は、10分のうちでも問う。ほかのセッションの鍵が効いていれば断る）。end は自分の鍵を外す。始めたことと返したことは、セッションが返答の文に書く（mod も、鍵が外れたら会話・toast・通知で知らせる）。',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['start', 'end'] },
          what: { type: 'string', description: 'start: 何をするか（ほかのセッションに見せる。例: アプリの画面の確かめ）' },
          minutes: { type: 'number', description: 'start: 終わるまでの見込みの分。過ぎると鍵は無いものとみなされる' },
          notes: {
            type: 'array',
            items: { type: 'string' },
            description:
              'start: ユーザーに伝える文に足す、この作業に限った注意（ユーザーがしてよいこと・いけないこと。1つの要素が1行）。マシンや入力の共有の仕方から決まる注意は mod が設定から出すので、それ以外のときだけ渡す',
          },
        },
        required: ['action'],
      },
    })
    return started
  })

  // 自分で登録したツールは、読み込まれて型が作り直されるまで型に無いので、正規表現で当てる。
  on('tool.call', { tool: new RegExp(`^${TOOL}$`) }, async ($, e, next) => {
    const input = e as { action?: unknown; what?: unknown; minutes?: unknown; notes?: unknown }
    try {
      if (input.action === 'end') return await end($)
      if (input.action === 'start') return await start($, input, next.signal)
      return { deny: 'action は start か end です。' }
    } catch (error) {
      return { deny: `入力の鍵を扱えなかった: ${String(error)}。${LOCKS_HINT}、続くならユーザーに知らせる。` }
    }
  })

  // 外したことは、記録を見たほかのセッションの見張り（watch）が知らせる。終わっていくセッションからは通知を出せないため。
  on('session.end', async ($, e, next) => {
    // 見込みの時間を過ぎた鍵も外して記録する。時間切れの知らせ（操作が続いているかもしれない）の後に、終わったことを伝えるため。
    // 鍵を扱えなくても、終わりの処理（next）は続ける（外せなかった鍵は、持ち主が落ちたものとして見張りが見つける）。
    // 終わりの処理は Claude Code が短い時間で打ち切るので、記録を先に書いてから土台を呼んで外す。外した後に記録すると、
    // 打ち切られたときに鍵も記録も無くなり、返した知らせがどこにも出ないため。外せずに打ち切られても、記録があれば知らせは出る。
    try {
      // 切れてから NOTICE_WINDOW_MS を過ぎた鍵は記録しない。とうに使えるようになっていて、知らせると古い話になるため。
      // end で返したと知らせた鍵も記録しない。
      const worthRecording = async (lock: InputLock) =>
        (await $.clock.now()) - lock.until < NOTICE_WINDOW_MS && !(await hasNoticed($, returnedKey(lock)))
      const held = (await readRecord<unknown>($, await lockPath($))) as Partial<InputLock>
      const mine = held.session === e.sessionId && typeof held.until === 'number' ? (held as InputLock) : null
      if (mine !== null && (await worthRecording(mine))) await recordEnded($, mine)
      const { released } = (await locks($, ['release', 'input'], e.sessionId)) as { released: InputLock | null }
      // 土台は、同じフォルダーの落ちたセッションの鍵も外す。それは読んだ鍵と違うので、外した後に記録する。
      if (released !== null && released.session !== mine?.session && (await worthRecording(released))) await recordEnded($, released)
    } catch (error) {
      debug($, `終わるときに入力の鍵を外せなかった: ${String(error)}`)
    }
    return next(e)
  })
}
