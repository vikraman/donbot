import { cmd } from './redis.ts'
import type { SpaceId } from './spaces.ts'
import { dayKey, zonedParts } from './time.ts'

// session logs, in redis beside the brain

export const MAX_ENTRY = 2000
export const MAX_ENTRIES = 5000
export const MAX_LOGS = 50
export const MAX_TITLE = 80

export interface Log {
  // <owner>:<n>
  id: string
  n: number
  owner: string
  name: string
  space: SpaceId
  room: string
  title: string
  tz: string
  startedAt: number
  // last opened or closed
  at: number
  stoppedAt?: number
}

export interface Entry {
  // discord message id
  id: string
  ts: number
  text: string
  edited?: boolean
  // attachment names
  files?: string[]
  // replied-to message id
  reply?: string
}

const prefix = (): string => process.env.JOURNAL_REDIS_PREFIX || 'journal'
const k = (...parts: (string | number)[]): string => [prefix(), ...parts].join(':')
const logKey = (id: string): string => k('log', id)

const toLog = (id: string, flat: string[]): Log | undefined => {
  const h: Record<string, string> = {}
  for (let i = 0; i + 1 < flat.length; i += 2) h[flat[i]!] = flat[i + 1]!
  if (!h.owner || h.title === undefined) return undefined
  return {
    id,
    n: Number(id.slice(id.lastIndexOf(':') + 1)),
    owner: h.owner,
    name: h.name ?? '',
    space: h.space ?? '',
    room: h.room ?? '',
    title: h.title,
    tz: h.tz ?? 'UTC',
    startedAt: Number(h.startedAt),
    at: Number(h.at ?? h.startedAt),
    ...h.stoppedAt ? { stoppedAt: Number(h.stoppedAt) } : {}
  }
}

export const getLog = async (id: string): Promise<Log | undefined> => toLog(id, await cmd<string[]>(['HGETALL', logKey(id)]))

// newest activity first
export const logsOf = async (owner: string): Promise<Log[]> => {
  const ns = await cmd<string[]>(['ZRANGE', k('logs', owner), '0', '-1'])
  const logs = await Promise.all(ns.map(n => getLog(`${owner}:${n}`)))
  return logs.filter((l): l is Log => Boolean(l)).sort((a, b) => b.at - a.at || b.n - a.n)
}

export const createLog = async (log: Omit<Log, 'id' | 'n' | 'at'>): Promise<Log | undefined> => {
  if (await cmd<number>(['ZCARD', k('logs', log.owner)]) >= MAX_LOGS) return undefined
  const n = await cmd<number>(['INCR', k('next', log.owner)])
  const id = `${log.owner}:${n}`
  const full: Log = { ...log, id, n, at: log.startedAt }
  await cmd(['HSET', logKey(id), 'owner', full.owner, 'name', full.name, 'space', full.space, 'room', full.room, 'title', full.title, 'tz', full.tz, 'startedAt', String(full.startedAt), 'at', String(full.at)])
  await cmd(['ZADD', k('logs', log.owner), String(full.startedAt), String(n)])
  return full
}

// undefined clears a field
export const updateLog = async (id: string, fields: Partial<Record<'title' | 'room' | 'name' | 'at' | 'stoppedAt', string | number | undefined>>) => {
  const set = Object.entries(fields).filter(([, v]) => v !== undefined).flatMap(([f, v]) => [f, String(v)])
  const clear = Object.entries(fields).filter(([, v]) => v === undefined).map(([f]) => f)
  if (set.length) await cmd(['HSET', logKey(id), ...set])
  if (clear.length) await cmd(['HDEL', logKey(id), ...clear])
}

export const deleteLog = async (log: Log) => {
  const ids = await cmd<string[]>(['HKEYS', `${logKey(log.id)}:entries`])
  for (let i = 0; i < ids.length; i += 500) await cmd(['HDEL', k('msg'), ...ids.slice(i, i + 500)])
  await cmd(['DEL', logKey(log.id), `${logKey(log.id)}:entries`, `${logKey(log.id)}:order`])
  await cmd(['ZREM', k('logs', log.owner), String(log.n)])
}

export const countEntries = (id: string): Promise<number> => cmd<number>(['ZCARD', `${logKey(id)}:order`])

// log id holding a message
export const logOfMessage = async (messageId: string): Promise<string | undefined> =>
  await cmd<string | null>(['HGET', k('msg'), messageId]) ?? undefined

export type Saved = 'added' | 'updated' | 'full' | 'none'

// update in place, else append
export const saveEntry = async (logId: string | undefined, entry: Entry): Promise<Saved> => {
  const text = entry.text.slice(0, MAX_ENTRY)
  const known = await logOfMessage(entry.id)
  if (known) {
    const old = await cmd<string | null>(['HGET', `${logKey(known)}:entries`, entry.id])
    const before = old ? JSON.parse(old) as Entry : undefined
    if (before && before.text === text && String(before.files) === String(entry.files)) return 'none'
    await cmd(['HSET', `${logKey(known)}:entries`, entry.id, JSON.stringify({ ...entry, text, ts: before?.ts ?? entry.ts, ...before ? { edited: true } : {} })])
    return 'updated'
  }
  if (!logId) return 'none'
  if (await countEntries(logId) >= MAX_ENTRIES) return 'full'
  await cmd(['HSET', `${logKey(logId)}:entries`, entry.id, JSON.stringify({ ...entry, text })])
  await cmd(['ZADD', `${logKey(logId)}:order`, String(entry.ts), entry.id])
  await cmd(['HSET', k('msg'), entry.id, logId])
  return 'added'
}

// the log it was in
export const removeEntry = async (messageId: string): Promise<string | undefined> => {
  const logId = await logOfMessage(messageId)
  if (!logId) return undefined
  await cmd(['HDEL', `${logKey(logId)}:entries`, messageId])
  await cmd(['ZREM', `${logKey(logId)}:order`, messageId])
  await cmd(['HDEL', k('msg'), messageId])
  return logId
}

export interface Range {
  since?: number
  // newest n
  last?: number
}

// oldest first
export const entriesOf = async (id: string, { since, last }: Range = {}): Promise<Entry[]> => {
  const order = `${logKey(id)}:order`
  const ids = since !== undefined
    ? await cmd<string[]>(['ZRANGEBYSCORE', order, String(since), '+inf'])
    : await cmd<string[]>(['ZRANGE', order, last ? String(-last) : '0', '-1'])
  const picked = last ? ids.slice(-last) : ids
  if (!picked.length) return []
  const raw = await cmd<(string | null)[]>(['HMGET', `${logKey(id)}:entries`, ...picked])
  return raw.filter((r): r is string => typeof r === 'string').map(r => JSON.parse(r) as Entry)
}

export const lastEntryAt = async (id: string): Promise<number | undefined> => {
  const top = await cmd<string[]>(['ZRANGE', `${logKey(id)}:order`, '-1', '-1', 'WITHSCORES'])
  return top.length === 2 ? Number(top[1]) : undefined
}

export const firstEntryAt = async (id: string): Promise<number | undefined> => {
  const top = await cmd<string[]>(['ZRANGE', `${logKey(id)}:order`, '0', '0', 'WITHSCORES'])
  return top.length === 2 ? Number(top[1]) : undefined
}

// every key under the prefix, for tests
export const wipeJournal = async () => {
  const keys = await cmd<string[]>(['KEYS', `${prefix()}:*`])
  for (let i = 0; i < keys.length; i += 500) await cmd(['DEL', ...keys.slice(i, i + 500)])
}

// rendering

export type Format = 'md' | 'txt' | 'json'

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const two = (n: number): string => String(n).padStart(2, '0')

export const dayLabel = (ms: number, tz: string): string => {
  const p = zonedParts(ms, tz)
  return `${WEEKDAYS[p.weekday]} ${p.day} ${MONTHS[p.month - 1]} ${p.year}`
}

export const clockLabel = (ms: number, tz: string): string => {
  const p = zonedParts(ms, tz)
  return `${two(p.hour)}:${two(p.minute)}`
}

const TAG = /(?<![\w/&#])#(\p{L}[\p{L}\p{N}_-]*)/gu

// distinct, in order of first use
export const tagsOf = (entries: readonly Entry[]): string[] => {
  const seen = new Map<string, string>()
  for (const e of entries) for (const m of e.text.matchAll(TAG)) if (!seen.has(m[1]!.toLowerCase())) seen.set(m[1]!.toLowerCase(), m[1]!)
  return [...seen.values()]
}

export const messageLink = (log: Pick<Log, 'space' | 'room'>, id: string): string | undefined => {
  if (!/^\d+$/.test(id) || !/^\d+$/.test(log.room)) return undefined
  if (log.space.startsWith('g:')) return `https://discord.com/channels/${log.space.slice(2)}/${log.room}/${id}`
  return log.space.startsWith('dm:') ? `https://discord.com/channels/@me/${log.room}/${id}` : undefined
}

// consecutive entries on the same local day
const byDay = (entries: readonly Entry[], tz: string): [string, Entry[]][] => {
  const days: [string, Entry[]][] = []
  let key = ''
  for (const e of entries) {
    const next = dayKey(e.ts, tz)
    if (next !== key) days.push([dayLabel(e.ts, tz), []])
    key = next
    days.at(-1)![1].push(e)
  }
  return days
}

const span = (log: Log, entries: readonly Entry[]): string => {
  const first = dayLabel(entries[0]?.ts ?? log.startedAt, log.tz)
  const last = dayLabel(entries.at(-1)?.ts ?? log.startedAt, log.tz)
  return first === last ? first : `${first} – ${last}`
}

const count = (n: number): string => `${n} ${n === 1 ? 'entry' : 'entries'}`

export const renderMarkdown = (log: Log, entries: readonly Entry[]): string => {
  const tags = tagsOf(entries)
  const out = [`# ${log.title}`, '', `*${[log.name, span(log, entries), log.tz, count(entries.length)].filter(Boolean).join(' · ')}*`, '']
  if (tags.length) out.push(`Tags: ${tags.map(t => `#${t}`).join(' ')}`, '')
  for (const [day, list] of byDay(entries, log.tz)) {
    out.push(`## ${day}`, '')
    for (const e of list) {
      const link = messageLink(log, e.id)
      const files = (e.files ?? []).map(f => link ? `[${f}](${link})` : `\`${f}\``)
      const lines = [...e.text ? e.text.split('\n') : [], ...files]
      out.push(`- **${clockLabel(e.ts, log.tz)}** ${lines[0] ?? ''}`.trimEnd(), ...lines.slice(1).map(l => `  ${l}`.trimEnd()))
    }
    out.push('')
  }
  return out.join('\n')
}

export const renderText = (log: Log, entries: readonly Entry[], { header = true } = {}): string => {
  const out = header ? [`${log.title} — ${[log.name, count(entries.length)].filter(Boolean).join(', ')}`, ''] : []
  for (const [day, list] of byDay(entries, log.tz)) {
    out.push(day)
    for (const e of list) {
      const lines = [...e.text ? e.text.split('\n') : [], ...(e.files ?? []).map(f => `[file: ${f}]`)]
      out.push(`${clockLabel(e.ts, log.tz)}  ${lines[0] ?? ''}`.trimEnd(), ...lines.slice(1).map(l => `       ${l}`.trimEnd()))
    }
    out.push('')
  }
  return out.join('\n').trimEnd() + '\n'
}

export const renderJson = (log: Log, entries: readonly Entry[]): string => JSON.stringify({
  title: log.title,
  author: log.name,
  timezone: log.tz,
  started: new Date(log.startedAt).toISOString(),
  ...log.stoppedAt ? { stopped: new Date(log.stoppedAt).toISOString() } : {},
  tags: tagsOf(entries),
  entries: entries.map(e => ({
    id: e.id,
    at: new Date(e.ts).toISOString(),
    text: e.text,
    ...e.edited ? { edited: true } : {},
    ...e.files?.length ? { files: e.files } : {},
    ...e.reply ? { reply: e.reply } : {},
    ...messageLink(log, e.id) ? { link: messageLink(log, e.id) } : {}
  }))
}, null, 2) + '\n'

export const render = (format: Format, log: Log, entries: readonly Entry[]): string =>
  format === 'json' ? renderJson(log, entries) : format === 'txt' ? renderText(log, entries) : renderMarkdown(log, entries)

// safe file stem
export const slug = (title: string): string =>
  title.normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').toLowerCase().slice(0, 60) || 'log'
