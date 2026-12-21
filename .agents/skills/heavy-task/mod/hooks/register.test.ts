import { describe, expect, mock, test } from 'claude-code/testing'

import { changeOf, denyKind, isHeavyDeny, rerunOf, seenIn } from './register'

const JUDGE =
  'PreToolUse:Bash hook error: 重い処理を始める前に判断が要るので、止めました（ほかの重い処理を 1 件実行中）。\nこのマシン: …\n始めると決めたら、コマンドの頭に CLAUDE_HEAVY_SEEN=ab12 を付けて実行し直します。'
const MEMORY = 'PreToolUse:Bash hook error: メモリが尽きかけているため、重い処理を止めました。どう判断しても、今は重ねません。'

type Ready = { ids: string[]; roomy: boolean; critical: boolean; text: string }

// hook に止められる重い処理と、--ready で取った材料を決め、セッションに届いた知らせを集める。
function setUp(on: any, readies: Ready[], deny = JUDGE, succeedsOnRetry = false) {
  const sent: string[] = []
  on('fs.stat', () => ({ value: { realPath: '/skills/heavy-task/mod' } }))
  let calls = 0
  on('tool.call', () => (succeedsOnRetry && ++calls > 1 ? { result: 'ok', text: 'ok', isError: false } : { result: deny, text: deny, isError: true }))
  const last = readies.at(-1)
  on('process.run', () => ({ value: { exitCode: 0, stdout: `${JSON.stringify(readies.length > 1 ? readies.shift() : last)}\n`, stderr: '' } }))
  on('session.id', () => ({ value: 'a' }))
  on('prompt.submit', (_$: any, e: any) => {
    sent.push(e.text)
    return { text: e.text }
  })
  on('session.start', () => ({ cwd: '/Users/me/Works/x' }))
  return sent
}

const busy: Ready = { ids: ['ab12'], roomy: true, critical: false, text: '実行中の重い処理（1件）' }
const ended: Ready = { ids: [], roomy: true, critical: false, text: '実行中の重い処理: なし' }

describe('止めた理由の見分け', () => {
  test('hook の理由だけを見分ける', () => {
    expect(denyKind(JUDGE)).toBe('judge')
    expect(denyKind(MEMORY)).toBe('memory')
    expect(isHeavyDeny('重い処理を始める前に判断が要るので、止めました（x）。')).toBe(true)
    expect(isHeavyDeny('echo "重い処理を始める前に判断が要るので、止めました"')).toBe(false)
    expect(isHeavyDeny('command not found')).toBe(false)
    expect(isHeavyDeny('PreToolUse:Bash hook error: 重い処理は、Herdr の別のタブで流してください。')).toBe(false)
  })
  test('見た一覧の印を読む', () => {
    expect(seenIn(JUDGE)).toEqual(['ab12'])
    expect(seenIn('… CLAUDE_HEAVY_SEEN=none を付けて')).toEqual([])
    expect(seenIn('… --seen ab12,cd34 を付けて')).toEqual(['ab12', 'cd34'])
  })
})

describe('rerunOf', () => {
  test('同じコマンド・印を付けた形・別の端末へ渡した形を、流し直しとみなす', () => {
    expect(rerunOf('pnpm test', 'pnpm test')).toBe(true)
    expect(rerunOf('CLAUDE_FORCE_HEAVY=1 pnpm test', 'pnpm test')).toBe(true)
    expect(rerunOf('CLAUDE_HEAVY_SEEN=ab12,cd34 pnpm test', 'pnpm test')).toBe(true)
    expect(rerunOf("CLAUDE_HEAVY_SEEN='ab12' pnpm test", 'pnpm test')).toBe(true)
    expect(rerunOf("$env:CLAUDE_HEAVY_SEEN='ab12'; pnpm test", 'pnpm test')).toBe(true)
    expect(rerunOf('CLAUDE_HEAVY_SEEN=none pnpm test', 'CLAUDE_HEAVY_SEEN=ab12 pnpm test')).toBe(true)
    expect(rerunOf('cd web && CLAUDE_FORCE_HEAVY=1 pnpm test', 'pnpm test')).toBe(true)
    expect(rerunOf('pnpm test 2>&1 | tail -20', 'pnpm test')).toBe(true)
    expect(rerunOf("node run-in-tab.mjs -- 'pnpm test' 2>&1 | tail", 'pnpm test')).toBe(true)
    expect(rerunOf("CLAUDE_HEAVY_SEEN=ab12 node run-in-tab.mjs --label t -- 'pnpm test'", "node run-in-tab.mjs --label t -- 'pnpm test'")).toBe(true)
    expect(rerunOf("node run-in-tab.mjs -- 'echo '\\''a'\\'' && pnpm test'", "echo 'a' && pnpm test")).toBe(true)
  })
  test('別のコマンドや、止められた文を含むだけのものは流し直しとみなさない', () => {
    expect(rerunOf('git status', 'pnpm test')).toBe(false)
    expect(rerunOf("echo 'pnpm test'", 'pnpm test')).toBe(false)
    expect(rerunOf('pnpm test:unit', 'pnpm test')).toBe(false)
    expect(rerunOf("node run-in-tab.mjs -- 'pnpm test:unit'", 'pnpm test')).toBe(false)
    expect(rerunOf('pnpm test', '')).toBe(false)
  })
})

describe('changeOf', () => {
  const judge = { command: 'just ci', since: 0, kind: 'judge' as const, seen: ['ab12'] }
  test('見た処理が終わったら知らせ、増えただけなら知らせない', () => {
    expect(changeOf(judge, busy)).toBe(null)
    expect(changeOf(judge, { ...busy, ids: ['ab12', 'ff00'] })).toBe(null)
    expect(changeOf(judge, { ...busy, ids: ['ff00'] })).toContain('1 件が終わった')
  })
  test('資源で止められたときは、実行中の処理が無く空いたら知らせる', () => {
    const resources = { ...judge, seen: [] }
    expect(changeOf(resources, { ...ended, roomy: false })).toBe(null)
    expect(changeOf(resources, ended)).toContain('資源も空いている')
  })
  test('メモリで止められたときは、尽きかけた状態を抜けたら知らせる', () => {
    const memory = { ...judge, kind: 'memory' as const, seen: [] }
    expect(changeOf(memory, { ...busy, critical: true })).toBe(null)
    expect(changeOf(memory, busy)).toContain('抜けた')
  })
})

describe('待ち', () => {
  test('止められた処理を流し直したら、後から知らせない', async ($, on) => {
    const sent = setUp(on, [ended], JUDGE, true)
    const clock = mock.clock(on, { now: 0 })
    await ($.session as any).start({ source: 'startup', cwd: '/Users/me/Works/x' })
    await $.tool.call({ tool: 'Bash', command: 'just ci' })
    await $.tool.call({ tool: 'Bash', command: 'CLAUDE_HEAVY_SEEN=ab12 just ci' })
    await clock.advance(60_000)
    expect(sent).toEqual([])
  })

  test('見た処理が終わったら、材料を添えて知らせる', async ($, on) => {
    const sent = setUp(on, [busy, ended])
    const clock = mock.clock(on, { now: 0 })
    await ($.session as any).start({ source: 'startup', cwd: '/Users/me/Works/x' })
    await $.tool.call({ tool: 'Bash', command: 'just ci' })
    await clock.advance(60 * 1000)
    expect(sent).toEqual([])
    await clock.advance(60 * 1000)
    expect(sent.length).toBe(1)
    expect(sent[0]).toContain('1 件が終わった')
    expect(sent[0]).toContain('実行中の重い処理: なし')
    expect(sent[0]).toContain('just ci')
  })

  test('見た処理が終わってもほかの処理が実行中なら、待ちを張り直して次の終わりも知らせる', async ($, on) => {
    const one: Ready = { ids: ['cd34'], roomy: true, critical: false, text: '1件' }
    const deny = JUDGE.replace('CLAUDE_HEAVY_SEEN=ab12', 'CLAUDE_HEAVY_SEEN=ab12,cd34')
    const sent = setUp(on, [one, one, ended], deny)
    const clock = mock.clock(on, { now: 0 })
    await ($.session as any).start({ source: 'startup', cwd: '/Users/me/Works/x' })
    await $.tool.call({ tool: 'Bash', command: 'just ci' })
    await clock.advance(60 * 1000)
    expect(sent.length).toBe(1)
    await clock.advance(60 * 1000)
    expect(sent.length).toBe(1)
    await clock.advance(60 * 1000)
    expect(sent.length).toBe(2)
    expect(sent[1]).toContain('1 件が終わった')
  })

  test('メモリで止められたら、戻ったときに知らせる', async ($, on) => {
    const sent = setUp(on, [{ ...ended, critical: true }, ended], MEMORY)
    const clock = mock.clock(on, { now: 0 })
    await ($.session as any).start({ source: 'startup', cwd: '/Users/me/Works/x' })
    await $.tool.call({ tool: 'Bash', command: 'just ci' })
    await clock.advance(60 * 1000)
    expect(sent).toEqual([])
    await clock.advance(60 * 1000)
    expect(sent.length).toBe(1)
    expect(sent[0]).toContain('メモリが尽きかけている状態を抜けた')
  })

  test('30分たっても変わらなければ、判断し直すよう知らせる', async ($, on) => {
    const sent = setUp(on, [busy])
    const clock = mock.clock(on, { now: 0 })
    await ($.session as any).start({ source: 'startup', cwd: '/Users/me/Works/x' })
    await $.tool.call({ tool: 'Bash', command: 'just ci' })
    for (let i = 0; i < 29; i++) await clock.advance(60 * 1000)
    expect(sent).toEqual([])
    await clock.advance(60 * 1000)
    expect(sent.length).toBe(1)
    expect(sent[0]).toContain('30分たっても')
  })
})

describe('hook の止め方', () => {
  test('PreToolUse の hook が止めた形でも、待ちが始まる', async ($, on) => {
    const sent: string[] = []
    on('fs.stat', () => ({ value: { realPath: '/skills/heavy-task/mod' } }))
    const clock = mock.clock(on, { now: 0 })
    on('classic.PreToolUse', () => ({ deny: JUDGE }))
    on('process.run', () => ({ value: { exitCode: 0, stdout: `${JSON.stringify(ended)}\n`, stderr: '' } }))
    on('session.id', () => ({ value: 'a' }))
    on('prompt.submit', (_$: any, e: any) => {
      sent.push(e.text)
      return { text: e.text }
    })
    on('session.start', () => ({ cwd: '/Users/me/Works/x' }))
    await ($.session as any).start({ source: 'startup', cwd: '/Users/me/Works/x' })
    await $.tool.call({ tool: 'Bash', command: 'just ci' })
    await clock.advance(60 * 1000)
    expect(sent.length).toBe(1)
  })
})
