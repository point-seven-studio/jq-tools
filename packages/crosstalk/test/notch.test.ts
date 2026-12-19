/**
 * `crosstalk notch`: the lines as functions, then the command for real against a
 * throwaway mailbox.
 */
import { execFileSync } from 'child_process'
import { mkdtempSync, readFileSync, statSync } from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'
import { beforeAll, describe, expect, it } from 'vitest'
import type { Message } from '../src/board.js'
import { ackLines, notchFeed, timerLines, unreadLines } from '../src/notch.js'
import type { Timer } from '../src/timers.js'

const NOW = Date.parse('2026-01-01T12:00:00Z')

let n = 0
function msg(over: Partial<Message>): Message {
  n++
  return { id: `api/m${n}.md`, filename: `m${n}.md`, from_session: 'web', to_session: 'api', subject: 'Secret plan', sent_at: '2026-01-01T10:00:00Z', acked: false, ...over }
}
function timer(over: Partial<Timer>): Timer {
  return { filename: 't1.md', from: 'web', to: 'api', subject: 'Weekly audit', kind: 'brief', due: '2026-01-01T12:03:00Z', every: '', thread: '', reply_to: '', body: '', ...over }
}

describe('unread lines', () => {
  it('gives one line per inbox, with the count and who the oldest is from', () => {
    const lines = unreadLines([
      msg({ sent_at: '2026-01-01T11:00:00Z', from_session: 'ops' }),
      msg({ sent_at: '2026-01-01T09:00:00Z', from_session: 'web' }),
      msg({ to_session: 'web', from_session: 'api', sent_at: '2026-01-01T08:00:00Z' }),
    ])
    expect(lines).toEqual([
      { id: 'unread:web', text: 'web: 1 unread, from api', since: '2026-01-01T08:00:00.000Z' },
      { id: 'unread:api', text: 'api: 2 unread, oldest from web', since: '2026-01-01T09:00:00.000Z' },
    ])
  })

  it('leaves out acknowledged mail and board mail', () => {
    expect(unreadLines([msg({ acked: true }), msg({ to_session: 'board' })])).toEqual([])
  })

  it('leaves the subject out unless asked, and cuts a long one', () => {
    expect(unreadLines([msg({})])[0].text).not.toContain('Secret')
    expect(unreadLines([msg({})], { subjects: true })[0].text).toBe('api: 1 unread, from web: Secret plan')
    const long = unreadLines([msg({ subject: 'x'.repeat(200) })], { subjects: true })[0].text
    expect(long.length).toBeLessThan(100)
    expect(long.endsWith('…')).toBe(true)
  })

  it('can be kept to named inboxes', () => {
    const all = [msg({}), msg({ to_session: 'web' })]
    expect(unreadLines(all, { inboxes: ['web'] }).map((l) => l.id)).toEqual(['unread:web'])
  })

  it('gives no age to mail with no readable date, and sorts it last', () => {
    const lines = unreadLines([msg({ sent_at: null }), msg({ to_session: 'web' })])
    expect(lines.map((l) => l.id)).toEqual(['unread:web', 'unread:api'])
    expect(lines[1].since).toBeUndefined()
  })
})

describe('timer lines', () => {
  it('shows a timer in its last five minutes, in whole minutes rounded up', () => {
    expect(timerLines([timer({})], NOW)).toEqual([{ id: 'timer:t1.md', text: 'timer to api in 3 min' }])
    expect(timerLines([timer({ due: '2026-01-01T12:00:10Z' })], NOW)[0].text).toBe('timer to api in 1 min')
  })

  it('shows neither a timer further off nor one already due', () => {
    expect(timerLines([timer({ due: '2026-01-01T12:06:00Z' }), timer({ due: '2026-01-01T11:59:00Z' }), timer({ due: '2026-01-01T12:00:00Z' })], NOW)).toEqual([])
  })

  it('adds the subject only when asked', () => {
    expect(timerLines([timer({})], NOW, { subjects: true })[0].text).toBe('timer to api in 3 min: Weekly audit')
  })
})

describe('ack lines', () => {
  const acked = msg({ acked: true, from_session: 'human' })
  const at = new Map([[acked.id, NOW - 60_000]])

  it('says nothing unless a sender is named', () => {
    expect(ackLines([acked], at, NOW)).toEqual([])
  })

  it('shows mail from a named sender acknowledged in the last ten minutes', () => {
    expect(ackLines([acked], at, NOW, { acksFrom: ['human'] })).toEqual([{ id: `ack:${acked.id}`, text: 'api acked mail from human', since: '2026-01-01T11:59:00.000Z' }])
  })

  it('leaves out an older ack, one from another sender, one with no time, and unread mail', () => {
    const old = msg({ acked: true, from_session: 'human' })
    const other = msg({ acked: true, from_session: 'web' })
    const untimed = msg({ acked: true, from_session: 'human' })
    const unread = msg({ from_session: 'human' })
    const times = new Map([[old.id, NOW - 11 * 60_000], [other.id, NOW], [unread.id, NOW]])
    expect(ackLines([old, other, untimed, unread], times, NOW, { acksFrom: ['human'] })).toEqual([])
  })
})

describe('the file', () => {
  it('is dated and empty when there is nothing to say', () => {
    expect(notchFeed({ messages: [], timers: [], ackedAt: new Map(), now: NOW })).toEqual({ v: 1, updated_at: '2026-01-01T12:00:00.000Z', ttl_s: 180, lines: [] })
  })

  it('puts timers first, then acks, then unread', () => {
    const a = msg({ acked: true, from_session: 'human' })
    const feed = notchFeed({ messages: [msg({}), a], timers: [timer({})], ackedAt: new Map([[a.id, NOW]]), now: NOW }, { acksFrom: ['human'] })
    expect(feed.lines.map((l) => l.id.split(':')[0])).toEqual(['timer', 'ack', 'unread'])
  })
})

describe('the command', () => {
  const HERE = path.dirname(fileURLToPath(import.meta.url))
  const TOOL = path.join(HERE, '../bin/crosstalk')
  let box: string
  const ct = (args: string[], self?: string) =>
    execFileSync('bash', [TOOL, ...args], { env: { PATH: process.env.PATH ?? '', CROSSTALK_DIR: box, ...(self ? { CROSSTALK_SELF: self } : {}) }, input: 'body', encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim()

  beforeAll(() => {
    execFileSync('bash', [path.join(HERE, '../build.sh')], { stdio: 'pipe' })
    box = path.join(mkdtempSync(path.join(os.tmpdir(), 'ct-notch-')), 'mb')
    execFileSync('bash', [TOOL, 'init', box, 'api', 'web'], { stdio: 'pipe' })
  })

  it('writes a file only its owner can read, and reports an ack', () => {
    const sent = ct(['send', 'api', 'Private words'], 'web')
    const out = path.join(path.dirname(box), 'out', 'crosstalk.json')
    expect(ct(['notch', '--out', out])).toContain('1 line')
    const first = JSON.parse(readFileSync(out, 'utf8'))
    expect(first.lines.map((l: any) => l.text)).toEqual(['api: 1 unread, from web'])
    expect(statSync(out).mode & 0o777).toBe(0o600)

    ct(['ack', sent.split('\n').pop()!])
    const after = JSON.parse(ct(['notch', '--print', '--acks-from', 'web', '--subjects']))
    expect(after.lines.map((l: any) => l.text)).toEqual(['api acked mail from web: Private words'])
  })

  it('refuses an option it does not know', () => {
    expect(() => ct(['notch', '--everything'])).toThrow()
  })
})
