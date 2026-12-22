// Description:
//   Session logs: open a log and everything you write in that channel is kept with timestamps
//   until you stop. For devlogs, research logs and trip reports.
//
// Commands:
//   hubot log start [title] - Starts logging what you write in this channel, or reopens a log with that title.
//   hubot log start in thread [title] - Same, in a new thread.
//   hubot log stop - Stops your log here.
//   hubot log pause - Pauses your log here; "log resume" picks it up again.
//   hubot log resume [title] - Reopens your latest log, or the one named, in this channel.
//   hubot log: <text> - Adds one entry to your open or latest log.
//   hubot log undo - Removes your last entry.
//   hubot log - Shows whether you have a log open here.
//   hubot logs - Lists your logs.
//   hubot logs for <user> - Lists someone's logs from this server.
//   hubot log show [title] [today|last N|all] [by <user>] - Shows a log's entries.
//   hubot log export [title] [md|txt|json] [by <user>] - Attaches a log as a file.
//   hubot log search <words> - Finds entries in your logs.
//   hubot log rename <title> to <new title> - Renames one of your logs.
//   hubot log delete <title> - Deletes one of your logs.
//
// Notes:
//   Only the author's own messages are kept, and only while their log is open. Messages to the
//   bot and lines starting with // stay out. Editing or deleting a message, or reacting ❌ to it,
//   updates the log. Logs are kept until their author deletes them, and anyone in the same server
//   can read them. In a DM with a log open, only "log" commands are treated as commands.
//

import type { Response, Robot } from 'hubot'

import { addressesBot } from './lib/address.ts'
import { rawMessageOf } from './lib/discordMessage.ts'
import { formatDuration } from './lib/duration.ts'
import { defineFeature } from './lib/features.ts'
import * as journal from './lib/journal.ts'
import type { Entry, Format, Log } from './lib/journal.ts'
import { code, plain } from './lib/markdown.ts'
import { required } from './lib/match.ts'
import { findUser } from './lib/mention.ts'
import { allowsRoom, policyFor } from './lib/policy.ts'
import type { RawLike } from './lib/policy.ts'
import { randomId } from './lib/random.ts'
import { postFiles, postToRoom } from './lib/rooms.ts'
import { scheduler } from './lib/schedule.ts'
import { membersOf, spaceOfRes } from './lib/spaces.ts'
import { HOUR_MS, dayKey, fromZoned, zonedParts } from './lib/time.ts'
import { userTz } from './lib/timezone.ts'

defineFeature({
  id: 'journal',
  label: 'Session logs',
  level: 'professional',
  stores: 'what you write in a channel while your own log is open there, until you delete the log',
  help: ['hubot log', 'hubot logs']
})

export const IDLE_MS = 12 * HOUR_MS
const ACTIVE_KEY = 'journal:active'
const SHOWN = 15
const FOUND = 10
// room for the fence and header
const SHOW_LIMIT = 1800
const ACK = '📝'
const REMOVE = new Set(['❌', '✖️', '✖'])

interface Session {
  log: string
  room: string
  user: string
  at: number
  paused?: boolean
  thread?: boolean
}

interface Thread {
  id: string
  send?: (text: string) => Promise<unknown>
}

interface Raw extends RawLike {
  editedTimestamp?: number | null
  createdTimestamp?: number
  reference?: { messageId?: string } | null
  attachments?: { values: () => Iterable<{ name?: string, url?: string }> }
  mentions?: { users?: Map<string, { username?: string, globalName?: string | null }> }
  member?: { displayName?: string } | null
  react?: (emoji: string) => Promise<unknown>
  startThread?: (options: { name: string, autoArchiveDuration?: number }) => Promise<Thread>
}

const DOWN = 'I can\'t reach the log storage right now.'

const sessionKey = (room: string, user: string): string => `${room}:${user}`

const cleanTitle = (title: string): string => title.replace(/[`\n\r]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, journal.MAX_TITLE)

const sameTitle = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

const entries = (n: number): string => `${n} ${n === 1 ? 'entry' : 'entries'}`

const FORMATS: Record<string, Format> = { md: 'md', markdown: 'md', txt: 'txt', text: 'txt', json: 'json' }

interface Window {
  since?: 'today'
  last?: number
  all?: boolean
}

interface Args {
  title: string
  by?: string
  format?: Format
  window: Window
}

// title, then trailing options in any order
export const parseArgs = (text: string, isUser: (who: string) => boolean): Args => {
  let rest = text.trim()
  const args: Args = { title: '', window: {} }
  const by = rest.match(/^(.*?)(?:^|\s+)by\s+(\S.*)$/i)
  if (by && isUser(by[2]!.trim())) {
    args.by = by[2]!.trim()
    rest = by[1]!.trim()
  }
  for (;;) {
    const m = rest.match(/^(.*?)(?:^|\s+)(today|all|last\s+(\d+)|md|markdown|txt|text|json)$/i)
    if (!m) break
    const word = m[2]!.toLowerCase()
    if (FORMATS[word]) args.format ??= FORMATS[word]
    else if (word === 'today') args.window.since = 'today'
    else if (word === 'all') args.window.all = true
    else args.window.last = Math.max(1, Number(m[3]))
    rest = m[1]!.trim()
  }
  args.title = rest
  return args
}

export default async (robot: Robot) => {
  const policy = policyFor(robot)
  const name = robot.name

  const sessions = (): Record<string, Session> => {
    const stored = robot.brain.get<Record<string, Session>>(ACTIVE_KEY)
    return stored && typeof stored === 'object' ? stored : {}
  }
  const sessionAt = (room: string, user: string): Session | undefined => sessions()[sessionKey(room, user)]
  const sessionFor = (logId: string): Session | undefined => Object.values(sessions()).find(s => s.log === logId)
  const putSession = (s: Session) => robot.brain.set(ACTIVE_KEY, { ...sessions(), [sessionKey(s.room, s.user)]: s })
  const dropSession = (s: Session) => {
    const { [sessionKey(s.room, s.user)]: _gone, ...rest } = sessions()
    robot.brain.set(ACTIVE_KEY, rest)
  }

  const isDm = (res: Response): boolean => policy.scopeOf(res.message.room, rawMessageOf(res) as RawLike | undefined).kind === 'dm'

  const displayName = (res: Response): string => {
    const raw = rawMessageOf(res) as Raw | undefined
    const id = res.message.user.id
    return raw?.member?.displayName ?? membersOf(robot, spaceOfRes(robot, res))[id]?.name ?? res.message.user.name ?? 'someone'
  }

  // closes a log's session, if any
  const close = async (s: Session, now = Date.now()) => {
    dropSession(s)
    idle.remove(sessionKey(s.room, s.user))
    await journal.updateLog(s.log, { at: now, stoppedAt: now })
  }

  // closes sessions left idle
  const idle = scheduler<{ room: string, user: string }>(robot, 'journal', async job => {
    const s = sessionAt(job.data.room, job.data.user)
    if (!s) return
    const last = Math.max(s.at, await journal.lastEntryAt(s.log) ?? 0)
    if (last + IDLE_MS > Date.now()) {
      idle.add({ id: job.id, at: last + IDLE_MS, tz: job.tz, data: job.data })
      return
    }
    const log = await journal.getLog(s.log)
    await close(s)
    if (!log) return
    const n = await journal.countEntries(log.id)
    await postToRoom(robot, s.room, `${ACK} Closed ${plain(log.name)}'s log **${plain(log.title)}** after ${formatDuration(IDLE_MS)} of quiet (${entries(n)}). \`${name} log resume\` reopens it.`, 'journal')
  })

  const open = (log: Log, room: string, thread: boolean, now: number) => {
    putSession({ log: log.id, room, user: log.owner, at: now, ...thread ? { thread } : {} })
    idle.add({ id: sessionKey(room, log.owner), at: now + IDLE_MS, tz: log.tz, data: { room, user: log.owner } })
  }

  // logs the viewer may see here
  const visible = async (res: Response, owner: string): Promise<Log[]> => {
    const logs = await journal.logsOf(owner)
    if (isDm(res)) return owner === res.message.user.id ? logs : []
    const space = spaceOfRes(robot, res)
    return logs.filter(l => l.space === space)
  }

  // by number or title, else the open or latest log
  const pick = (res: Response, logs: Log[], title: string): Log | string => {
    if (!logs.length) return 'No logs yet.'
    if (!title) {
      const here = sessionAt(res.message.room, logs[0]!.owner)
      return logs.find(l => l.id === here?.log) ?? logs[0]!
    }
    const number = title.match(/^#?(\d+)$/)
    const numbered = number && logs.find(l => l.n === Number(number[1]))
    if (numbered) return numbered
    const exact = logs.find(l => sameTitle(l.title, title))
    if (exact) return exact
    const lower = title.toLowerCase()
    const starts = logs.filter(l => l.title.toLowerCase().startsWith(lower))
    const found = starts.length ? starts : logs.filter(l => l.title.toLowerCase().includes(lower))
    if (found.length === 1) return found[0]!
    return found.length ? `Be more specific, that matches ${found.map(l => code(l.title)).join(', ')}.` : `No log called ${code(title)}.`
  }

  const isUser = (res: Response) => (who: string): boolean => typeof findUser(robot, spaceOfRes(robot, res), who) !== 'string'

  // the log a show/export names
  const select = async (res: Response, text: string): Promise<{ log: Log, args: Args } | string> => {
    const args = parseArgs(text, isUser(res))
    const who = args.by ? findUser(robot, spaceOfRes(robot, res), args.by) : { id: res.message.user.id }
    if (typeof who === 'string') return who
    const log = pick(res, await visible(res, who.id), args.title)
    return typeof log === 'string' ? log : { log, args }
  }

  const windowed = (log: Log, w: Window, fallback?: number): Promise<Entry[]> => {
    if (w.since) {
      const p = zonedParts(Date.now(), log.tz)
      return journal.entriesOf(log.id, { since: fromZoned(p.year, p.month, p.day, 0, 0, log.tz) })
    }
    const last = w.last ?? (w.all ? undefined : fallback)
    return journal.entriesOf(log.id, last ? { last } : {})
  }

  // storage errors become one reply
  const guarded = (handler: (res: Response) => Promise<unknown>) => async (res: Response) => {
    try {
      await handler(res)
    } catch (error) {
      robot.logger.error(`journal: ${error instanceof Error ? error.message : String(error)}`)
      await res.send(DOWN)
    }
  }

  const mentionNames = (res: Response, text: string): string => {
    const raw = rawMessageOf(res) as Raw | undefined
    const members = membersOf(robot, spaceOfRes(robot, res))
    return text.replace(/<@!?(\d+)>/g, (whole, id: string) => {
      const user = raw?.mentions?.users?.get(id)
      const found = user?.globalName ?? user?.username ?? members[id]?.name
      return found ? `@${found}` : whole
    })
  }

  // entry for a message, or nothing worth keeping
  const entryOf = (res: Response, text: string): Entry | undefined => {
    const raw = rawMessageOf(res) as Raw | undefined
    const kept = mentionNames(res, text.split('\n').filter(line => !line.trimStart().startsWith('//')).join('\n')).trim()
    const files = [...raw?.attachments?.values() ?? []].map(a => a.name ?? a.url?.split('?')[0]?.split('/').pop() ?? 'file')
    if (!kept && !files.length) return undefined
    return {
      id: String(res.message.id ?? `x${randomId()}`),
      ts: raw?.createdTimestamp ?? Date.now(),
      text: kept,
      ...files.length ? { files } : {},
      ...raw?.reference?.messageId ? { reply: raw.reference.messageId } : {}
    }
  }

  const ack = async (res: Response) => {
    try {
      await (rawMessageOf(res) as Raw | undefined)?.react?.(ACK)
    } catch {}
  }

  const strip = (text: string): string => addressesBot(robot, text) ? text.replace(/^\s*@?\S+[:,]?\s*/, '') : text

  const LOG_COMMAND = new RegExp(`^\\s*@?(?:${[robot.name, robot.alias].filter(Boolean).map(n => String(n).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})[:,]?\\s*logs?(?:\\b|:)`, 'i')

  // dm lines are entries unless a log command
  robot.receiveMiddleware(async ({ response }) => {
    const { room, user, text } = response.message
    if (typeof text !== 'string' || !user) return true
    const s = sessionAt(room, user.id)
    if (s && !s.paused && isDm(response) && !LOG_COMMAND.test(text)) response.message.text = strip(text)
    return true
  })

  robot.hear(/[\s\S]*/, { id: 'journal.capture' }, async res => {
    const { room, user } = res.message
    const raw = rawMessageOf(res) as Raw | undefined
    const found = sessionAt(room, user.id)
    const s = found && !found.paused ? found : undefined
    const edited = Boolean(raw?.editedTimestamp)
    if (!s && !edited) return
    let text = res.message.text ?? ''
    if (!s && isDm(res)) text = strip(text)
    else if (addressesBot(robot, text)) return
    try {
      const entry = entryOf(res, text)
      if (!entry) {
        if (edited && res.message.id !== undefined) await journal.removeEntry(String(res.message.id))
        return
      }
      const known = edited ? await journal.logOfMessage(entry.id) : undefined
      // edits only touch the author's own entries
      if (edited && !known?.startsWith(`${user.id}:`)) return
      const saved = await journal.saveEntry(s?.log, entry)
      if (saved === 'added') await ack(res)
      if (saved === 'full' && s) {
        await close(s)
        await res.send(`${ACK} That log is full (${journal.MAX_ENTRIES} entries), so I've closed it. \`${name} log start <title>\` begins a new one.`)
      }
    } catch (error) {
      robot.logger.error(`journal capture: ${error instanceof Error ? error.message : String(error)}`)
    }
  })

  robot.respond(/log(?:\s+status)?$/i, { id: 'journal.status' }, guarded(async res => {
    const s = sessionAt(res.message.room, res.message.user.id)
    const log = s && await journal.getLog(s.log)
    if (!s || !log) {
      await res.send(`You have no log open here. \`${name} log start [title]\` opens one, \`${name} logs\` lists yours.`)
      return
    }
    const n = await journal.countEntries(log.id)
    await res.send(`${ACK} ${s.paused ? 'Paused' : 'Logging'} **${plain(log.title)}** here, ${entries(n)} so far. \`${name} log ${s.paused ? 'resume' : 'stop'}\` ${s.paused ? 'continues' : 'ends'} it.`)
  }))

  const begin = async (res: Response, wanted: string | undefined, inThread: boolean, mustExist: boolean) => {
    const me = res.message.user.id
    const raw = rawMessageOf(res) as Raw | undefined
    const now = Date.now()
    const here = sessionAt(res.message.room, me)
    if (here && !inThread) {
      const log = await journal.getLog(here.log)
      await res.send(`You're already logging **${plain(log?.title ?? 'a log')}** here. \`${name} log stop\` ends it.`)
      return
    }
    const space = spaceOfRes(robot, res)
    const mine = (await journal.logsOf(me)).filter(l => l.space === space)
    const tz = userTz(robot, me)
    let log: Log | undefined
    let created = false
    if (mustExist) {
      const found = pick(res, mine, wanted ?? '')
      if (typeof found === 'string') {
        await res.send(found)
        return
      }
      log = found
    } else {
      const title = cleanTitle(wanted ?? '') || dayKey(now, tz)
      log = mine.find(l => sameTitle(l.title, title))
      if (!log && /^#?\d+$/.test(title)) {
        await res.send('A title that is only a number would be confused with a log\'s number. Try another.')
        return
      }
      if (!log) {
        log = await journal.createLog({ owner: me, name: displayName(res), space, room: res.message.room, title, tz, startedAt: now })
        if (!log) {
          await res.send(`You have ${journal.MAX_LOGS} logs, which is the limit. \`${name} log delete <title>\` makes room.`)
          return
        }
        created = true
      }
    }
    const elsewhere = sessionFor(log.id)
    if (elsewhere) {
      await res.send(`**${plain(log.title)}** is already open in <#${elsewhere.room}>. \`${name} log stop\` there first.`)
      return
    }
    const resumed = !created
    let room = res.message.room
    let thread: Thread | undefined
    let note = ''
    const threaded = Boolean(raw?.channel?.isThread?.())
    if (inThread && !threaded) {
      try {
        thread = await raw?.startThread?.({ name: log.title.slice(0, 100), autoArchiveDuration: 10080 })
      } catch (error) {
        robot.logger.warn(`journal: couldn't start a thread in ${room}: ${String(error)}`)
      }
      if (thread) room = thread.id
      else note = ' I couldn\'t make a thread here (I need Create Public Threads), so it\'s in this channel.'
    }
    if (sessionAt(room, me)) {
      await res.send(`You already have a log open here. \`${name} log stop\` ends it.`)
      return
    }
    await journal.updateLog(log.id, { room, at: now, name: displayName(res), stoppedAt: undefined })
    open(log, room, Boolean(thread) || threaded, now)
    const count = resumed ? ` It has ${entries(await journal.countEntries(log.id))}.` : ''
    const where = thread ? 'in this thread' : 'here'
    const text = `${ACK} ${resumed ? 'Reopened' : 'Logging'} **${plain(log.title)}**.${count} Everything you write ${where} is an entry until \`${name} log stop\`; start a line with \`//\` to keep it out.${note}`
    if (thread?.send) await thread.send(text)
    else await res.send(text)
  }

  robot.respond(/log\s+start(?:\s+([\s\S]+))?$/i, { id: 'journal.start' }, guarded(async res => {
    const rest = (res.match[1] ?? '').trim()
    const thread = rest.match(/^in\s+(?:a\s+)?(?:new\s+)?thread\b[:,]?\s*([\s\S]*)$/i)
    await begin(res, thread ? thread[1] : rest, Boolean(thread), false)
  }))

  robot.respond(/log\s+resume(?:\s+([\s\S]+))?$/i, { id: 'journal.resume' }, guarded(async res => {
    const s = sessionAt(res.message.room, res.message.user.id)
    const wanted = res.match[1]?.trim()
    if (s?.paused && !wanted) {
      putSession({ ...s, paused: false, at: Date.now() })
      const log = await journal.getLog(s.log)
      await res.send(`${ACK} Logging **${plain(log?.title ?? 'your log')}** again.`)
      return
    }
    await begin(res, wanted, false, true)
  }))

  robot.respond(/log\s+(?:stop|end|done|finish|close)$/i, { id: 'journal.stop' }, guarded(async res => {
    const s = sessionAt(res.message.room, res.message.user.id)
    if (!s) {
      await res.send('You have no log open here.')
      return
    }
    const log = await journal.getLog(s.log)
    await close(s)
    const n = await journal.countEntries(s.log)
    await res.send(`${ACK} Stopped **${plain(log?.title ?? 'your log')}** with ${entries(n)}. \`${name} log export\` downloads it, \`${name} log resume\` continues it.`)
  }))

  robot.respond(/log\s+pause$/i, { id: 'journal.pause' }, guarded(async res => {
    const s = sessionAt(res.message.room, res.message.user.id)
    if (!s || s.paused) {
      await res.send(s ? 'Your log here is already paused.' : 'You have no log open here.')
      return
    }
    putSession({ ...s, paused: true })
    await res.send(`⏸️ Paused. \`${name} log resume\` continues it.`)
  }))

  robot.respond(/log:\s*([\s\S]+)$/i, { id: 'journal.add' }, guarded(async res => {
    const me = res.message.user.id
    const s = sessionAt(res.message.room, me)
    const space = spaceOfRes(robot, res)
    const log = s ? await journal.getLog(s.log) : (await journal.logsOf(me)).find(l => l.space === space)
    if (!log) {
      await res.send(`You have no log here yet. \`${name} log start [title]\` opens one.`)
      return
    }
    const entry = entryOf(res, required(res.match, 1))
    if (!entry) return
    const saved = await journal.saveEntry(log.id, entry)
    if (saved === 'full') await res.send(`**${plain(log.title)}** is full (${journal.MAX_ENTRIES} entries).`)
    else if ((rawMessageOf(res) as Raw | undefined)?.react) await ack(res)
    else await res.send(`${ACK} Added to **${plain(log.title)}**.`)
  }))

  robot.respond(/log\s+undo$/i, { id: 'journal.undo' }, guarded(async res => {
    const me = res.message.user.id
    const s = sessionAt(res.message.room, me)
    const space = spaceOfRes(robot, res)
    const log = s ? await journal.getLog(s.log) : (await journal.logsOf(me)).find(l => l.space === space)
    const [last] = log ? await journal.entriesOf(log.id, { last: 1 }) : []
    if (!log || !last) {
      await res.send('There\'s nothing to undo.')
      return
    }
    await journal.removeEntry(last.id)
    await res.send(`Removed from **${plain(log.title)}**: ${plain(last.text.slice(0, 120)) || '(a file)'}`)
  }))

  robot.respond(/(?:logs|log\s+list)(?:\s+(?:for|by|of)\s+(.+?))?\s*$/i, { id: 'journal.list' }, guarded(async res => {
    const who = res.match[1] ? findUser(robot, spaceOfRes(robot, res), res.match[1]) : { id: res.message.user.id }
    if (typeof who === 'string') {
      await res.send(who)
      return
    }
    const own = who.id === res.message.user.id
    const logs = await visible(res, who.id)
    if (!logs.length) {
      await res.send(own ? `You have no logs here. \`${name} log start [title]\` opens one.` : 'They have no logs here.')
      return
    }
    const here = spaceOfRes(robot, res)
    const rows = await Promise.all(logs.map(async l => {
      const n = await journal.countEntries(l.id)
      const last = await journal.lastEntryAt(l.id) ?? l.startedAt
      const first = journal.dayLabel(await journal.firstEntryAt(l.id) ?? l.startedAt, l.tz)
      const days = first === journal.dayLabel(last, l.tz) ? first : `${first} – ${journal.dayLabel(last, l.tz)}`
      const s = sessionFor(l.id)
      const marks = [s ? (s.paused ? 'paused' : 'open') : '', l.space !== here ? (l.space.startsWith('dm:') ? 'dm' : 'another server') : ''].filter(Boolean)
      return `\`#${l.n}\` **${plain(l.title)}** · ${days} · ${entries(n)}${marks.length ? ` · ${marks.join(', ')}` : ''}`
    }))
    await res.send(`${own ? 'Your logs' : `${plain(logs[0]!.name)}'s logs`}:\n${rows.join('\n')}`)
  }))

  robot.respond(/log\s+show(?:\s+(.+?))?\s*$/i, { id: 'journal.show' }, guarded(async res => {
    const picked = await select(res, res.match[1] ?? '')
    if (typeof picked === 'string') {
      await res.send(picked)
      return
    }
    const { log, args } = picked
    const total = await journal.countEntries(log.id)
    const list = await windowed(log, args.window, SHOWN)
    if (!list.length) {
      await res.send(`**${plain(log.title)}** has no entries${args.window.since ? ' today' : ''}.`)
      return
    }
    const head = `**${plain(log.title)}** by ${plain(log.name)}, ${list.length === total ? entries(total) : `${list.length} of ${entries(total)}`}`
    const body = journal.renderText(log, list, { header: false }).replace(/```/g, "'''")
    if (body.length <= SHOW_LIMIT) await res.send(`${head}\n\`\`\`\n${body}\`\`\``)
    else await postFiles(robot, res.message.room, `${head} (too long to show here)`, [{ data: Buffer.from(journal.renderText(log, list)), name: `${journal.slug(log.title)}.txt` }], { feature: 'journal' })
  }))

  robot.respond(/log\s+(?:export|download)(?:\s+(.+?))?\s*$/i, { id: 'journal.export' }, guarded(async res => {
    const picked = await select(res, res.match[1] ?? '')
    if (typeof picked === 'string') {
      await res.send(picked)
      return
    }
    const { log, args } = picked
    const list = await windowed(log, args.window)
    if (!list.length) {
      await res.send(`**${plain(log.title)}** has no entries${args.window.since ? ' today' : ''}.`)
      return
    }
    const format = args.format ?? 'md'
    await postFiles(robot, res.message.room, `**${plain(log.title)}** by ${plain(log.name)}, ${entries(list.length)}`, [{ data: Buffer.from(journal.render(format, log, list)), name: `${journal.slug(log.title)}.${format}` }], { feature: 'journal' })
  }))

  robot.respond(/log\s+search\s+(.+?)\s*$/i, { id: 'journal.search' }, guarded(async res => {
    const words = required(res.match, 1).toLowerCase().split(/\s+/)
    const logs = await visible(res, res.message.user.id)
    const hits: { log: Log, entry: Entry }[] = []
    for (const log of logs) {
      for (const entry of await journal.entriesOf(log.id)) {
        const text = entry.text.toLowerCase()
        if (words.every(w => text.includes(w))) hits.push({ log, entry })
      }
    }
    if (!hits.length) {
      await res.send('Nothing in your logs matches that.')
      return
    }
    hits.sort((a, b) => b.entry.ts - a.entry.ts)
    const rows = hits.slice(0, FOUND).map(({ log, entry }) =>
      `**${plain(log.title)}** · ${journal.dayLabel(entry.ts, log.tz)} ${journal.clockLabel(entry.ts, log.tz)} · ${plain(entry.text.length > 160 ? `${entry.text.slice(0, 160)}…` : entry.text)}`)
    await res.send(`${rows.join('\n')}${hits.length > FOUND ? `\n…and ${hits.length - FOUND} more.` : ''}`)
  }))

  robot.respond(/log\s+rename\s+(.+?)\s+to\s+(.+?)\s*$/i, { id: 'journal.rename' }, guarded(async res => {
    const logs = await visible(res, res.message.user.id)
    const log = pick(res, logs, required(res.match, 1).trim())
    if (typeof log === 'string') {
      await res.send(log)
      return
    }
    const title = cleanTitle(required(res.match, 2))
    if (!title || /^#?\d+$/.test(title) || logs.some(l => l.id !== log.id && sameTitle(l.title, title))) {
      await res.send(title && !/^#?\d+$/.test(title) ? `You already have a log called ${code(title)}.` : 'That title won\'t work. Try another.')
      return
    }
    await journal.updateLog(log.id, { title })
    await res.send(`Renamed **${plain(log.title)}** to **${plain(title)}**.`)
  }))

  robot.respond(/log\s+delete\s+(.+?)(\s+confirm)?\s*$/i, { id: 'journal.delete' }, guarded(async res => {
    const log = pick(res, await visible(res, res.message.user.id), required(res.match, 1).trim())
    if (typeof log === 'string') {
      await res.send(log)
      return
    }
    const n = await journal.countEntries(log.id)
    if (!res.match[2]) {
      await res.send(`That deletes **${plain(log.title)}** and its ${entries(n)} for good. \`${name} log delete #${log.n} confirm\` to go ahead.`)
      return
    }
    const s = sessionFor(log.id)
    if (s) await close(s)
    await journal.deleteLog(log)
    await res.send(`Deleted **${plain(log.title)}** (${entries(n)}).`)
  }))

  const client = robot.adapter?.client
  if (!client || typeof client.on !== 'function') return

  // the author's ❌ takes an entry out
  client.on('messageReactionAdd', (reaction, user) => {
    void (async () => {
      try {
        const emoji = reaction.emoji?.name
        const message = reaction.message
        if (!emoji || !REMOVE.has(emoji) || user.bot || !message?.id) return
        if (!allowsRoom(robot, message.channelId, 'journal')) return
        const logId = await journal.logOfMessage(message.id)
        if (!logId?.startsWith(`${user.id}:`)) return
        await journal.removeEntry(message.id)
        const mine = message.reactions?.cache?.get(ACK) as { users?: { remove?: (id?: string) => Promise<unknown> } } | undefined
        await mine?.users?.remove?.(client.user?.id)
      } catch (error) {
        robot.logger.warn(`journal reaction: ${String(error)}`)
      }
    })()
  })

  client.on('messageDelete', (...args: unknown[]) => {
    const id = (args[0] as { id?: string } | undefined)?.id
    if (id) journal.removeEntry(id).catch((error: unknown) => robot.logger.warn(`journal delete: ${String(error)}`))
  })

  // an archived thread ends its logs
  client.on('threadUpdate', (...args: unknown[]) => {
    const thread = args[1] as { id?: string, archived?: boolean } | undefined
    if (!thread?.id || !thread.archived) return
    for (const s of Object.values(sessions()).filter(s => s.room === thread.id)) {
      close(s).catch((error: unknown) => robot.logger.warn(`journal thread: ${String(error)}`))
    }
  })
}
