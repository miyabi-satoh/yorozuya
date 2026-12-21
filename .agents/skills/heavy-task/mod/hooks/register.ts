import type { EngineInterface, Register } from 'claude-code'
import { atom, read, update } from 'claude-code'

import type { HeavyWaitWaiting } from '../types'

// 止められた重い処理と、止められた時刻・理由（judge は判断が要る、memory はメモリが尽きかけている）・止められたときに見た一覧の id。
// 判断し直す材料が出るまで（動いていた処理が終わる・空く・メモリが戻る）、または30分たつまで持つ。
const waiting = atom({ plugin: 'heavy-wait', key: 'waiting' } as const, null as HeavyWaitWaiting)

const CHECK_EVERY_MS = 60 * 1000
// heavy-task skill の SKILL.md「重ねるかを決める」の、待ち続けるかをユーザーに聞くまでの長さと合わせる。
const GIVE_UP_AFTER_MS = 30 * 60 * 1000

// guard-heavy-commands.cjs の JUDGE_HEAD・MEMORY_HEAD。実物の結果の文には、頭に「PreToolUse:Bash hook error: 」が付く。
const DENY = /^(?:PreToolUse:\w+ hook error: )?(重い処理を始める前に判断が要るので、止めました|メモリが尽きかけているため、重い処理を止めました)/

export const denyKind = (text: unknown): 'judge' | 'memory' | null => {
  if (typeof text !== 'string') return null
  const match = DENY.exec(text)
  if (match === null) return null
  return match[1].startsWith('メモリ') ? 'memory' : 'judge'
}

export const isHeavyDeny = (text: unknown) => denyKind(text) !== null

// 止めた理由の文にある、見た一覧の印（CLAUDE_HEAVY_SEEN=<id,…> か --seen <id,…>）。none は空の一覧。
export const seenIn = (text: string) => {
  const match = /(?:CLAUDE_HEAVY_SEEN=['"]?|--seen )([\w,-]+)/.exec(text)
  if (match === null || match[1] === 'none') return []
  return match[1].split(',').filter(Boolean)
}

const commandOf = (e: unknown) => {
  const { command, script } = e as { command?: unknown; script?: unknown }
  if (typeof command === 'string') return command
  return typeof script === 'string' ? 'Workflow' : '(コマンド不明)'
}

// 止められた処理を流し直したかを見る。同じコマンドのほか、強行の印（CLAUDE_FORCE_HEAVY=1）や見た一覧の印（CLAUDE_HEAVY_SEEN=…）を
// 頭に付けた形と、別の端末へ渡した形（run-in-tab.mjs … -- '<コマンド>'）も流し直しとみなす。止められた文を引数に含むだけのもの
// （echo・git commit -m・pnpm test:unit など）は数えない。待ちが解けて、知らせが出なくなるため。
export const rerunOf = (command: string, stopped: string) => {
  // 印と、末尾のリダイレクト（2>&1・> log）を外す。
  const strip = (text: string) =>
    text
      .trim()
      .replace(/^(?:(?:CLAUDE_FORCE_HEAVY=1|CLAUDE_HEAVY_SEEN=(['"]?)[\w,-]+\1)\s+)+/, '')
      .replace(/(?:\s+\d*>>?&?\s*\S+)+$/, '')
      .trim()
  const target = strip(stopped)
  if (target === '') return false
  if (strip(command) === target) return true
  const sent = command.match(/run-in-tab\.mjs\s(?:.*?\s)?--\s+'((?:[^']|'\\'')*)'/s)
  if (sent !== null && strip(sent[1].replace(/'\\''/g, "'")) === target) return true
  // cd web && CLAUDE_FORCE_HEAVY=1 pnpm test・pnpm test 2>&1 | tail のように、区切った1つのコマンドが同じもの。
  return !/[;&|\n]/.test(target) && command.split(/&&|\|\||[;|\n]/).some(part => strip(part) === target)
}

type Ready = { ids: string[]; roomy: boolean; critical: boolean; text: string }

// 止めた hook と同じ測り方で、今の材料を取る（このスキルの scripts/guard-heavy-commands.cjs を --ready で呼ぶ）。読めなければ null。
// mod のフォルダーは symlink で読み込まれることがあるので、実体のパスからスキルのフォルダーを割り出す。
async function measure($: EngineInterface): Promise<Ready | null> {
  const { realPath } = await $.fs.stat($.plugin.root, { resolve: true })
  const { exitCode, stdout } = await $.process.run(['node', `${realPath ?? $.plugin.root}/../scripts/guard-heavy-commands.cjs`, '--ready', await $.session.id()])
  if (exitCode !== 0) return null
  try {
    const { ids, roomy, critical, text } = JSON.parse(stdout) as Partial<Ready>
    if (!Array.isArray(ids) || typeof text !== 'string') return null
    return { ids: ids.filter((id): id is string => typeof id === 'string'), roomy: roomy === true, critical: critical === true, text }
  } catch {
    return null
  }
}

// 判断し直す材料が出たか。出たなら、何が変わったかの文。
// judge: 止められたときに見た処理のどれかが終わったか、実行中の処理が無く資源も空いた。memory: メモリが尽きかけていなくなった。
export function changeOf(current: NonNullable<HeavyWaitWaiting>, ready: Ready): string | null {
  if (current.kind === 'memory') return ready.critical ? null : 'メモリが尽きかけている状態を抜けた'
  // 前の版の mod が残した待ち（seen が無い）は、空の一覧を見たものとして扱う。
  const ended = (current.seen ?? []).filter(id => !ready.ids.includes(id))
  if (ended.length > 0) return `実行中だった重い処理のうち ${ended.length} 件が終わった`
  if (ready.ids.length === 0 && ready.roomy) return '実行中の重い処理がなく、資源も空いている'
  return null
}

async function check($: EngineInterface) {
  const current = await read($, waiting)
  if (current === null) return
  const ready = await measure($)
  if (ready === null) return
  const elapsed = (await $.clock.now()) - current.since
  const change = changeOf(current, ready)
  if (change !== null) {
    // まだ実行中の処理があるか、資源が空いていなければ、今の一覧で待ちを張り直す。セッションがまだ待つと決めても、次の変化を通知できるように。
    // 流し直せば（rerunOf）外れ、30分たっても変わらなければ、張り直した時刻から数えて通知する。
    const rearm = current.kind === 'judge' && (ready.ids.length > 0 || !ready.roomy)
    const now = await $.clock.now()
    // 測る間に流し直された（null）か、別の処理で止められ直した（command が違う）なら、そちらを残す。
    await update($, waiting, latest => (latest === null || latest.command !== current.command ? latest : rearm ? { ...latest, since: now, seen: ready.ids } : null))
    await $.prompt.submit({
      text: `[重い処理の待ち] ${change}。今の様子:\n${ready.text}\n止められた次の処理を、始めるか・軽い形にするか・まだ待つか判断し直す（heavy-task skill「重ねるかを決める」）。\n${current.command}`,
    })
  } else if (elapsed >= GIVE_UP_AFTER_MS) {
    await update($, waiting, () => null)
    await $.prompt.submit({
      text: `[重い処理の待ち] 30分たっても、判断し直す材料が出ない。今の様子:\n${ready.text}\nheavy-task skill「重ねるかを決める」のとおり、始めるか・軽い形にするかを決め、決められなければ待ち続けるかをユーザーに聞く。\n${current.command}`,
    })
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    $.clock.every(CHECK_EVERY_MS, () => {
      void check($)
    })
    return started
  })

  // 止めるのは hook。ここでは止められたのを見て、待ちを始める。止められ直したら、理由と見た一覧を新しくする（止められた時刻は保つ）。
  on('tool.call', { tool: /^(Bash|PowerShell|Workflow)$/ }, async ($, e, next) => {
    const result = await next(e)
    const kind = result.deny === undefined && result.isError === true ? denyKind(result.text) : null
    if (kind !== null) {
      const command = commandOf(e)
      const now = await $.clock.now()
      const seen = seenIn(String(result.text))
      await update($, waiting, current => ({ command, since: current?.since ?? now, kind, seen }))
    } else if (result.deny === undefined) {
      const command = commandOf(e)
      await update($, waiting, current => (current !== null && rerunOf(command, current.command) ? null : current))
    }
    return result
  })
}
