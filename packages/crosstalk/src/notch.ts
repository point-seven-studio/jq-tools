/**
 * `crosstalk notch`: a few short lines about the mailbox, as a small JSON file a status
 * display can read. Pure, except `writeNotchFile`.
 *
 *     ~/.jq/notch/crosstalk.json
 *     { "v": 1, "updated_at": "…", "ttl_s": 180,
 *       "lines": [ { "id": "…", "text": "api: 3 unread, oldest from web", "since": "…" } ] }
 *
 * The format belongs to no display: one file per program, ignored by a reader once it is
 * older than `ttl_s`, each text one plain line. This package writes the file and knows
 * nothing about what reads it.
 *
 * A subject can carry private words and the line may be on a screen someone else can
 * see, so subjects are left out unless asked for.
 */
import { mkdirSync, renameSync, writeFileSync } from 'fs'
import path from 'path'
import { BOARD, type Message } from './board.js'
import type { Timer } from './timers.js'

export const NOTCH_TTL_S = 180
/** A timer shows this long before it is delivered. */
export const TIMER_SOON_MS = 5 * 60_000
/** An acknowledgement shows this long after it happened. */
export const ACK_RECENT_MS = 10 * 60_000
const MAX_SUBJECT = 60

export interface NotchLine {
  id: string
  text: string
  since?: string
}

export interface NotchFeed {
  v: 1
  updated_at: string
  ttl_s: number
  lines: NotchLine[]
}

export interface NotchOptions {
  /** Include subjects. Off unless asked for. */
  subjects?: boolean
  /** Only these inboxes. Empty or absent: every inbox. */
  inboxes?: string[]
  /** Say when mail from these senders is acknowledged. Empty or absent: no such lines. */
  acksFrom?: string[]
}

/** When an acknowledged message was acknowledged, by message id. The caller reads it from the files. */
export type AckTimes = Map<string, number>

function subjectOf(s: string | null | undefined): string {
  const flat = (s ?? '').replace(/\s+/g, ' ').trim()
  return flat.length > MAX_SUBJECT ? `${flat.slice(0, MAX_SUBJECT - 1)}…` : flat
}

const time = (m: Message) => (m.sent_at ? Date.parse(m.sent_at) : NaN)

/** One line per inbox with unread mail, the inbox with the oldest message first. */
export function unreadLines(messages: Message[], opts: NotchOptions = {}): NotchLine[] {
  const only = new Set(opts.inboxes ?? [])
  const byInbox = new Map<string, Message[]>()
  for (const m of messages) {
    // Board mail is nobody's unread: it is open until its asker closes it.
    if (m.acked || m.to_session === BOARD) continue
    if (only.size && !only.has(m.to_session)) continue
    byInbox.set(m.to_session, [...(byInbox.get(m.to_session) ?? []), m])
  }
  const rows = [...byInbox.entries()].map(([inbox, list]) => {
    // A message with no readable date sorts last: it cannot be called the oldest.
    list.sort((a, b) => (Number.isNaN(time(a)) ? Infinity : time(a)) - (Number.isNaN(time(b)) ? Infinity : time(b)) || a.id.localeCompare(b.id))
    const oldest = list[0]
    const dated = !Number.isNaN(time(oldest))
    const subject = opts.subjects ? subjectOf(oldest.subject) : ''
    const from = list.length === 1 ? `from ${oldest.from_session}` : `oldest from ${oldest.from_session}`
    const line: NotchLine = { id: `unread:${inbox}`, text: `${inbox}: ${list.length} unread, ${from}${subject ? `: ${subject}` : ''}` }
    if (dated) line.since = new Date(time(oldest)).toISOString()
    return { line, at: dated ? time(oldest) : Infinity, inbox }
  })
  rows.sort((a, b) => a.at - b.at || a.inbox.localeCompare(b.inbox))
  return rows.map((r) => r.line)
}

/** A line for each timer that will be delivered within five minutes. One already due is left to `crosstalk due`. */
export function timerLines(timers: Timer[], now: number, opts: NotchOptions = {}): NotchLine[] {
  return timers
    .map((t) => ({ t, due: Date.parse(t.due) }))
    .filter(({ due }) => due > now && due - now <= TIMER_SOON_MS)
    .sort((a, b) => a.due - b.due || a.t.filename.localeCompare(b.t.filename))
    .map(({ t, due }) => {
      const subject = opts.subjects ? subjectOf(t.subject) : ''
      return { id: `timer:${t.filename}`, text: `timer to ${t.to} in ${Math.ceil((due - now) / 60_000)} min${subject ? `: ${subject}` : ''}` }
    })
}

/** A line for each message from a named sender that was acknowledged in the last ten minutes, newest first. */
export function ackLines(messages: Message[], ackedAt: AckTimes, now: number, opts: NotchOptions = {}): NotchLine[] {
  const senders = new Set(opts.acksFrom ?? [])
  if (!senders.size) return []
  return messages
    .filter((m) => m.acked && m.to_session !== BOARD && senders.has(m.from_session))
    .map((m) => ({ m, at: ackedAt.get(m.id) ?? NaN }))
    .filter(({ at }) => at <= now && now - at <= ACK_RECENT_MS)
    .sort((a, b) => b.at - a.at || a.m.id.localeCompare(b.m.id))
    .map(({ m, at }) => {
      const subject = opts.subjects ? subjectOf(m.subject) : ''
      return { id: `ack:${m.id}`, text: `${m.to_session} acked mail from ${m.from_session}${subject ? `: ${subject}` : ''}`, since: new Date(at).toISOString() }
    })
}

/** The whole file. With nothing to say it still has a date and no lines, so a reader can tell "nothing" from "the writer died". */
export function notchFeed(input: { messages: Message[]; timers: Timer[]; ackedAt: AckTimes; now: number }, opts: NotchOptions = {}): NotchFeed {
  return {
    v: 1,
    updated_at: new Date(input.now).toISOString(),
    ttl_s: NOTCH_TTL_S,
    // What is about to happen, then what just happened, then what is waiting.
    lines: [...timerLines(input.timers, input.now, opts), ...ackLines(input.messages, input.ackedAt, input.now, opts), ...unreadLines(input.messages, opts)],
  }
}

/** Write the file whole: a temporary file beside it, then a rename, so a reader never sees half of one. Only its owner may read it. */
export function writeNotchFile(file: string, feed: NotchFeed): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(feed, null, 2)}\n`, { mode: 0o600 })
  renameSync(tmp, file)
}
