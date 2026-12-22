// Description:
//   Set one-off or recurring reminders for yourself or someone else. Times use your timezone
//   (see `hubot my timezone is`). Persists in the brain, survives restarts.
//
// Commands:
//   hubot remind me <when> <message> - Reminds you, e.g. in 10 minutes, tonight, at 3pm, tomorrow morning, next friday at 10:30, on dec 1.
//   hubot remind me <message> <when> - Same, time last, e.g. remind me to call mom in half an hour.
//   hubot remind <user> <when> <message> - Reminds <user> instead.
//   hubot remind me every <when> <message> - Recurring, e.g. every weekday at 9am, every morning, every 2 hours, on mondays, every month on the 1st.
//   hubot list reminders - Shows pending reminders in this room, numbered.
//   hubot my reminders - Shows your pending reminders in this room.
//   hubot cancel reminder <n> - Cancels reminder <n> from the list.
//   hubot snooze [<when>] - As a reply to a reminder: again later, e.g. snooze 2h, snooze until tomorrow at 9. An hour if you don't say.
//   hubot done - As a reply to a reminder: marks it done. `stop` ends a repeating one.
//

import type { Robot, Response } from 'hubot'

import { required } from './lib/match.ts'
import { mentionFor } from './lib/mention.ts'
import { editMessage, postFiles } from './lib/rooms.ts'
import * as anchors from './lib/anchors.ts'
import { addReactions, buttonRows, defineControls, installControls } from './lib/controls.ts'
import { randomId } from './lib/random.ts'
import { scheduler } from './lib/schedule.ts'
import type { Job } from './lib/schedule.ts'
import { DAY_MS, describeRepeat, formatWhen, HOUR_MS } from './lib/time.ts'
import type { When } from './lib/time.ts'
import { findWhen, parseDuration, parseWhen } from './lib/when.ts'
import { tzNote, userTz } from './lib/timezone.ts'
import { defineFeature } from './lib/features.ts'
import { peopleFor } from './lib/spaces.ts'
import { isOwner } from './lib/owner.ts'

defineFeature({ id: 'remind', label: 'Reminders', level: 'professional', help: ['hubot remind', 'hubot list reminders', 'hubot my reminders', 'hubot cancel reminder', 'hubot snooze', 'hubot done'] })

const LEGACY_KEY = 'reminders'

// keep one person, or one channel, from burying everyone in reminders
export const MAX_PER_PERSON = 25
export const MAX_PER_ROOM = 100
export const MIN_OTHERS_INTERVAL_MS = HOUR_MS
const MAX_MESSAGE_LENGTH = 500

interface Reminder {
  targetId?: string
  targetName: string
  room: string
  message: string
  byId?: string
}

// a delivered reminder, for snoozing
interface Fired extends Reminder {
  tz: string
  at: number
  // the repeating job it came from
  job?: string
  state?: 'done' | 'snoozed' | 'stopped'
}

const KIND = 'remind'
const FIRED_KEY = 'remind:fired'
export const MAX_FIRED = 300
export const SNOOZE_MS = HOUR_MS

// "2h", "for 2h", "until tomorrow at 9", nothing
export const snoozeAt = (text: string, tz: string, now = Date.now()): number | undefined => {
  const t = text.trim().replace(/^(?:for|until|till|to)\s+/i, '')
  if (!t) return now + SNOOZE_MS
  const ms = parseDuration(t)
  if (ms) return now + ms
  const when = parseWhen(t, tz, now)
  return when && !when.repeat ? when.at : undefined
}

interface LegacyReminder {
  id: string
  targetId?: string
  targetName: string
  room: string
  message: string
  dueAt: number
}

const EXAMPLES = 'Try `in 10 minutes`, `tonight`, `at 3pm`, `tomorrow morning`, `next friday at 10:30`, `on dec 1`, `every weekday at 9am` or `every 2 hours`.'

const NO_MESSAGE = '(no message)'

const mentionOf = (r: Reminder): string => mentionFor({ id: r.targetId, name: r.targetName })

interface Target {
  id?: string
  name: string
}

// me, or someone known here
const resolveTarget = (robot: Robot, res: Response, who: string): Target => {
  const trimmed = who.trim()
  if (!trimmed || trimmed.toLowerCase() === 'me') {
    return { id: res.message.user.id, name: res.message.user.name }
  }

  const mentionMatch = trimmed.match(/^<@!?(\d+)>$/)
  if (mentionMatch) {
    const mentionedId = required(mentionMatch, 1)
    const user = robot.brain.userForId(mentionedId)
    return { id: mentionedId, name: (user && user.name) || trimmed }
  }

  const name = trimmed.replace(/^@/, '')
  const users = peopleFor(robot, res, name)
  const sole = users.length === 1 ? users[0] : undefined
  return sole ? { id: sole.id, name: sole.name } : { name }
}

interface Parsed {
  when: When
  whenText: string
  message: string
}

// time first or last, any connector: "tonight that I owe bob £5", "to call mom at 3pm", "at 11pm I owe bob"
export const parseRequest = (body: string, tz: string, now = Date.now()): Parsed | undefined => {
  const found = findWhen(body, tz, now)
  if (!found) return undefined
  const message = found.rest.replace(/^(?:[:\-–—]\s*)?(?:(?:to|that|of)\s+)?/i, '').trim()
  return { when: found.when, whenText: found.phrase, message }
}

const describeWhen = (when: When, whenText: string, tz: string): string => {
  if (when.repeat?.kind === 'interval') {
    // "every other day at 8am" keeps its clock
    const daily = when.repeat.everyMs % DAY_MS === 0 && !/^\s*every \S+ \S+\s*$/i.test(whenText)
    return daily ? `${describeRepeat(when.repeat)}, starting ${formatWhen(when.at, tz)}${tzNote(tz)}` : describeRepeat(when.repeat)
  }
  if (when.repeat) return `${describeRepeat(when.repeat)}${tzNote(tz)}`
  if (/^\s*in \D/i.test(whenText) || /^\s*in \d+\s*[a-z]/i.test(whenText)) return whenText.trim().toLowerCase()
  return `${formatWhen(when.at, tz)}${tzNote(tz)}`
}

const roomJobs = (jobs: Job<Reminder>[], room: string): Job<Reminder>[] =>
  jobs.filter(j => j.data.room === room).sort((a, b) => a.at - b.at)

const listLine = (job: Job<Reminder>, n: number): string => {
  const due = formatWhen(job.at, job.tz)
  const repeat = job.repeat ? `, ${describeRepeat(job.repeat)}` : ''
  return `${n}. ${due}${repeat} for ${mentionOf(job.data)}: ${job.data.message || NO_MESSAGE}`
}

export default async (robot: Robot) => {
  const fired = (): Record<string, Fired> => robot.brain.get<Record<string, Fired>>(FIRED_KEY) ?? {}
  const saveFired = (ref: string, f: Fired) => {
    const all = { ...fired(), [ref]: f }
    const refs = Object.keys(all)
    for (const old of refs.sort((x, y) => all[x]!.at - all[y]!.at).slice(0, Math.max(0, refs.length - MAX_FIRED))) delete all[old]
    robot.brain.set(FIRED_KEY, all)
  }

  const textOf = (r: Reminder): string =>
    `${mentionOf(r)} ${r.message ? `reminder: ${r.message}` : 'here is the reminder you asked for.'}`

  const reminders = scheduler<Reminder>(robot, 'remind', async job => {
    const ref = randomId()
    const once = !job.repeat
    const hint = once ? '↩️ Reply `snooze 2h` or `done`.' : '↩️ Reply `snooze 2h`, or `stop` to end it.'
    const sent = await postFiles(robot, job.data.room, `${textOf(job.data)}\n${hint}`, [], {
      feature: 'remind',
      pings: job.data.targetId ? [job.data.targetId] : [],
      components: once ? buttonRows(KIND) : []
    })
    if (anchors.anchorSent(robot, sent, { kind: KIND, ref, room: job.data.room }).length === 0) return
    saveFired(ref, { ...job.data, tz: job.tz, at: Date.now(), ...once ? {} : { job: job.id } })
    if (once) void addReactions(sent, KIND)
  })

  type How = 'done' | 'stop' | { at: number }

  // done, stopped or again later
  const settle = async (ref: string, messageId: string | undefined, userId: string, how: How, owner = false): Promise<string> => {
    const f = fired()[ref]
    if (!f) return "I've lost track of that reminder."
    if (f.targetId && ![f.targetId, f.byId].includes(userId) && !owner) return "That reminder isn't yours."
    if (f.state) return `That one is already ${f.state}.`
    const redraw = (mark: string, note = '') => {
      if (messageId) void editMessage(robot, f.room, messageId, `${mark} ${textOf(f)}${note}`, { components: [] })
    }
    if (how === 'done') {
      saveFired(ref, { ...f, state: 'done' })
      redraw('✅')
      return 'Done ✅'
    }
    if (how === 'stop') {
      if (!f.job) return "That one doesn't repeat. `done` marks it done."
      reminders.remove(f.job)
      saveFired(ref, { ...f, state: 'stopped' })
      redraw('🛑', ' (stopped)')
      return `Stopped: ${f.message || NO_MESSAGE}`
    }
    const tz = userTz(robot, userId)
    const { tz: _, at: __, job: ___, state: ____, ...data } = f
    reminders.add({ at: how.at, tz, data })
    saveFired(ref, { ...f, state: 'snoozed' })
    const again = `${formatWhen(how.at, tz)}${tzNote(tz)}`
    redraw('💤', ` (again ${again})`)
    return `Ok, again ${again}${f.message ? `: ${f.message}` : '.'}`
  }

  defineControls({
    kind: KIND,
    feature: 'remind',
    controls: [
      { id: 'done', label: 'Done', emoji: '✅', style: 'success', reaction: true, run: async ctx => { const said = await settle(ctx.anchor.ref, ctx.messageId, ctx.userId, 'done'); return ctx.via === 'reaction' && said.startsWith('Done') ? undefined : said } },
      { id: 'hour', label: '+1h', emoji: '💤', reaction: true, run: ctx => settle(ctx.anchor.ref, ctx.messageId, ctx.userId, { at: Date.now() + SNOOZE_MS }) },
      { id: 'day', label: 'Tomorrow', run: ctx => settle(ctx.anchor.ref, ctx.messageId, ctx.userId, { at: Date.now() + DAY_MS }) }
    ]
  })
  installControls(robot)
  anchors.hearReplies(robot, KIND, /^\s*(snooze|done|stop)\b/i)

  // the reminder replied to, else your latest here
  const about = (res: Response): { ref: string, messageId?: string } | undefined => {
    const replied = anchors.replyAnchor(robot, res, KIND)
    if (replied) return { ref: replied.ref, messageId: anchors.repliedTo(res) }
    const mine = Object.entries(fired())
      .filter(([, f]) => f.room === res.message.room && !f.state && [f.targetId, f.byId].includes(res.message.user.id))
      .sort(([, x], [, y]) => y.at - x.at)[0]
    return mine ? { ref: mine[0] } : undefined
  }

  robot.respond(/snooze(?: (.+?))?[.!]?$/i, { id: 'remind.snooze' }, async res => {
    const target = about(res)
    if (!target) {
      await res.send('Reply to a reminder to snooze it.')
      return
    }
    const at = snoozeAt(res.match[1] ?? '', userTz(robot, res.message.user.id))
    if (!at || at <= Date.now()) {
      await res.send("I couldn't read that time. Try `snooze 2h` or `snooze until tomorrow at 9`.")
      return
    }
    await res.send(await settle(target.ref, target.messageId, res.message.user.id, { at }, isOwner(res)))
  })

  // only as replies, other features hear these too
  robot.respond(/(done|stop)[.!]?$/i, { id: 'remind.settle' }, async res => {
    const replied = anchors.replyAnchor(robot, res, KIND)
    if (!replied) return
    await res.send(await settle(replied.ref, anchors.repliedTo(res), res.message.user.id, required(res.match, 1).toLowerCase() as 'done' | 'stop', isOwner(res)))
  })

  // pre-scheduler reminders
  robot.brain.on('connected', () => {
    const legacy = robot.brain.get<LegacyReminder[]>(LEGACY_KEY)
    if (!Array.isArray(legacy)) return
    for (const r of legacy) {
      if (typeof r?.dueAt !== 'number') continue
      reminders.add({ id: r.id, at: r.dueAt, tz: userTz(robot, r.targetId), data: { targetId: r.targetId, targetName: r.targetName, room: r.room, message: r.message } })
    }
    robot.brain.remove(LEGACY_KEY)
  })

  const handleList = async (res: Response, mineOnly: boolean) => {
    const requester = res.message.user.id
    const lines = roomJobs(reminders.list(), res.message.room)
      .map((job, i) => ({ job, n: i + 1 }))
      .filter(({ job }) => !mineOnly || job.data.targetId === requester)
      .map(({ job, n }) => listLine(job, n))
    if (lines.length === 0) {
      await res.send(mineOnly ? "You don't have any pending reminders." : 'No pending reminders in this room.')
      return
    }
    await res.send(lines.join('\n'))
  }

  robot.respond(/(?:list reminders|reminders)$/i, { id: 'remind.list' }, async res => { await handleList(res, false) })

  robot.respond(/my reminders$/i, { id: 'remind.mine' }, async res => { await handleList(res, true) })

  robot.respond(/(?:cancel|forget|delete|remove) reminder #?(\d+)$/i, { id: 'remind.cancel' }, async res => {
    const n = Number(required(res.match, 1))
    const job = roomJobs(reminders.list(), res.message.room)[n - 1]
    if (!job) {
      await res.send(`There's no reminder ${n} here. \`${robot.name} list reminders\` shows the numbers.`)
      return
    }
    const userId = res.message.user.id
    const allowed = [job.data.byId, job.data.targetId].includes(userId) || isOwner(res)
    if (!allowed) {
      await res.send('Only the person who set that reminder, or the person it is for, can cancel it.')
      return
    }
    reminders.remove(job.id)
    await res.send(`Cancelled reminder for ${mentionOf(job.data)}: ${job.data.message}`)
  })

  robot.respond(/(?:(?:can|could|would) you |please |pls )*remind (\S+) (.+?)[.!]?$/i, { id: 'remind.add' }, async res => {
    const tz = userTz(robot, res.message.user.id)
    const parsed = parseRequest(required(res.match, 2), tz)
    if (!parsed) {
      await res.send(`I couldn't find a time in that. Put it at the start or the end, like \`remind me tomorrow at 9 to call bob\`. ${EXAMPLES}`)
      return
    }

    const target = resolveTarget(robot, res, required(res.match, 1))
    const byId = res.message.user.id
    if (!isOwner(res)) {
      const all = reminders.list()
      if (all.filter(j => j.data.byId === byId).length >= MAX_PER_PERSON) {
        await res.send(`You already have ${MAX_PER_PERSON} reminders set. Cancel some first (\`${robot.name} list reminders\`).`)
        return
      }
      if (roomJobs(all, res.message.room).length >= MAX_PER_ROOM) {
        await res.send(`This channel already has ${MAX_PER_ROOM} reminders. Cancel some first.`)
        return
      }
      const repeat = parsed.when.repeat
      if (target.id !== byId && repeat?.kind === 'interval' && repeat.everyMs < MIN_OTHERS_INTERVAL_MS) {
        await res.send('Repeating reminders for someone else can be at most hourly.')
        return
      }
    }
    const data: Reminder = { targetId: target.id, targetName: target.name, room: res.message.room, message: parsed.message.trim().slice(0, MAX_MESSAGE_LENGTH), byId }
    reminders.add({ at: parsed.when.at, tz, repeat: parsed.when.repeat, data })

    const whom = target.id === res.message.user.id ? 'you' : mentionOf(data)
    const what = data.message ? `: ${data.message}` : '.'
    await res.send(`Ok, I'll remind ${whom} ${describeWhen(parsed.when, parsed.whenText, tz)}${what}`)
  })
}
