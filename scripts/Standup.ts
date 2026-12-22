// Description:
//   Async weekly standups. The bot asks at a set time, people check in with DONE / NEXT /
//   BLOCKERS / DISCUSS whenever suits them, and a summary follows (a day later by default) with
//   blockers and topics rolled up. A round stays open until the next prompt, so late check-ins still count.
//   Shortly before the summary, it pings last round's people who haven't checked in yet.
//
// Commands:
//   hubot standup every <days> at <time> [, summary after <N> <unit>] - (Manage Channels) Schedules this channel's standup, e.g. "every monday at 10am" or "every friday at 2pm, summary after 3 hours".
//   hubot standup skip - (Manage Channels) Skips the next standup (holidays, offsites); streaks are paused, not broken.
//   hubot standup unskip - (Manage Channels) Undoes a skip.
//   hubot standup off - (Manage Channels) Stops this channel's standup.
//   hubot standup - Shows the schedule and who has checked in this round.
//   hubot standup summary - Shows this round's summary now.
//   standup: DONE: <..> NEXT: <..> BLOCKERS: <..> DISCUSS: <..> - Checks in, one section per line or inline. Re-posting replaces your check-in.
//
// Notes:
//   A plain reply to the standup prompt checks in too, no `standup:` needed, and the prompt has a Check in form.
//   Replying `skip` (or the 🏖️ button) sits this round out: no ping, and your streak is paused.
//   The schedule uses the timezone of whoever set it (see `my timezone is`). Streaks count weeks.
//

import type { Robot, Response, TextMessage } from 'hubot'

import { formatDuration } from './lib/duration.ts'
import { logEvent } from './lib/eventLog.ts'
import { defineLines } from './lib/lines.ts'
import { required } from './lib/match.ts'
import { mentionFor } from './lib/mention.ts'
import { canManage, MANAGE_ONLY } from './lib/permissions.ts'
import { postFiles, postToRoom } from './lib/rooms.ts'
import * as anchors from './lib/anchors.ts'
import { buttonRows, defineControls, installControls } from './lib/controls.ts'
import { scheduler } from './lib/schedule.ts'
import { freezeStreak, recordStreak } from './lib/streak.ts'
import { DAY_MS, describeRepeat, formatWhen, HOUR_MS, MINUTE_MS } from './lib/time.ts'
import { parseDuration, parseWhen } from './lib/when.ts'
import { tzNote, userTz } from './lib/timezone.ts'
import { defineFeature } from './lib/features.ts'
import { spaceOf, spaceOfRes } from './lib/spaces.ts'

defineFeature({ id: 'standup', label: 'Standups', level: 'professional', help: ['hubot standup', 'standup:'] })

export const SUMMARY_DELAY_MS = DAY_MS
const MIN_SUMMARY_DELAY_MS = 15 * MINUTE_MS
const MAX_SUMMARY_DELAY_MS = 6 * DAY_MS
// nudge lead time, halved for short rounds
export const REMINDER_LEAD_MS = 2 * HOUR_MS
// rounds without a schedule start over after this
export const ADHOC_ROUND_MS = 7 * DAY_MS
const MAX_LENGTH = 1000

interface CheckIn {
  userId: string
  text: string
  ts: number
}

// from one prompt to the next
interface Round {
  startedAt: number
  checkIns: CheckIn[]
  summarized?: boolean
  // ad-hoc rounds start at the first check-in, not a prompt
  prompted?: boolean
  // last round's people, pinged if they haven't checked in
  expected?: string[]
}

interface StandupJob {
  room: string
  summaryMs?: number
  // the next prompt is skipped, once
  skip?: boolean
}

const KIND = 'standup'

const roundKey = (room: string): string => `standup:round:${room}`
// pre-round daily state
const LEGACY_DAY_PREFIX = 'standup:day:'

const prompt = defineLines('standup.prompt', {
  fallback: [
    '📋 Weekly standup!',
    '☕ Standup time, how did the week go?',
    '🗓️ Weekly check-in.',
    '📋 It\'s standup o\'clock.',
    '🛰️ Weekly status ping. Report in, crew.',
    '🧭 Time to look back and look ahead.',
    '📬 The weekly standup has arrived. No stamp required.',
    '🔔 Ding! Standup time.',
    '🧾 Weekly receipts, please: what got done, what\'s next.',
    '🌤️ Happy {weekday}! Standup time.',
    '🗞️ Hot off the press: it\'s standup.',
    '🎙️ The floor is yours. Weekly standup.'
  ],
  rare: [
    '🦉 The Standup Owl has landed. It demands updates. It accepts snacks.',
    '📜 By ancient decree, the weekly standup is now in session.',
    '🛸 Greetings, earthlings. Please report your weekly progress to the mothership.'
  ],
  ai: { about: 'a short opener announcing the team\'s weekly async standup check-in' }
})

const thanks = defineLines('standup.thanks', {
  fallback: [
    '✅ Thanks {who}!',
    '✅ Got it, {who}.',
    '✅ Noted, {who}.',
    '✅ Filed under "excellent", {who}.',
    '✅ Thanks for checking in, {who}.',
    '✅ Received loud and clear, {who}.',
    '✅ {who} has reported for duty.',
    '✅ Logged, {who}. Very professional.',
    '✅ Cheers, {who}.',
    '✅ That\'s the stuff, {who}.',
    '✅ One more for the summary. Thanks, {who}.',
    '✅ Appreciated, {who}.'
  ],
  rare: ['✅ {who}, your check-in has been laminated and framed.', '✅ {who} checked in faster than I could say "standup". Impressive.']
})

const reminder = defineLines('standup.reminder', {
  fallback: [
    '⏰ Standup summary{when}. Still waiting on {missing}',
    '⏰ Summary goes out{when}. Haven\'t heard from {missing} yet',
    '⏰ Last call for standup! Summary{when}. Missing: {missing}',
    '⏰ {missing}: the standup misses you. Summary{when}'
  ]
})

const emptyRound = defineLines('standup.empty', {
  professional: ['📋 Standup summary: nobody checked in this round.'],
  fallback: [
    '📋 Standup summary: nobody checked in this round.',
    '📋 Standup summary: crickets this round. 🦗',
    '📋 Standup summary: zero check-ins. Everyone must be very, very busy.'
  ]
})

export const SECTIONS = ['done', 'next', 'blockers', 'discuss'] as const
export type Section = typeof SECTIONS[number]
export type Report = Partial<Record<Section, string>>

const TEMPLATE = '```\nstandup:\nDONE: what you finished\nNEXT: what you\'re on next\nBLOCKERS: anything in your way\nDISCUSS: anything to talk through\n```'

const ALIASES: Record<string, Section> = {
  done: 'done', did: 'done', shipped: 'done', yesterday: 'done',
  next: 'next', today: 'next', doing: 'next', todo: 'next', plan: 'next', planned: 'next',
  blocker: 'blockers', blockers: 'blockers', blocked: 'blockers', blocking: 'blockers', stuck: 'blockers',
  discuss: 'discuss', discussion: 'discuss', question: 'discuss', questions: 'discuss', topics: 'discuss'
}

// labels need a colon
const LABEL = new RegExp(`(?:^|(?<=[\\s/;|]))(${Object.keys(ALIASES).join('|')})\\s*:\\s*`, 'gi')

// "none", "n/a", "-" mean nothing to report
const EMPTY = /^(?:no(?:ne|thing|pe)?(?: (?:yet|really))?|n\/?a|nada|nil|-+|—)[.!]*$/i

const clean = (text: string): string => text.replace(/[\s/;|]+$/, '').replace(/\s*\n\s*/g, ' ').trim()

// text before the first label counts as done
export const parseReport = (text: string): Report => {
  const report: Report = {}
  const marks = [...text.matchAll(LABEL)]
  const add = (section: Section, value: string) => {
    const v = clean(value)
    if (!v || EMPTY.test(v)) return
    report[section] = report[section] ? `${report[section]}; ${v}` : v
  }
  add('done', text.slice(0, marks[0]?.index ?? text.length))
  marks.forEach((m, i) => {
    add(ALIASES[m[1]!.toLowerCase()]!, text.slice(m.index + m[0].length, marks[i + 1]?.index ?? text.length))
  })
  return report
}

export default async (robot: Robot) => {
  const readRound = (room: string): Round | undefined => {
    const stored = robot.brain.get(roundKey(room))
    return typeof stored === 'object' && stored !== null && Array.isArray((stored as Round).checkIns) ? stored as Round : undefined
  }

  robot.brain.on('connected', () => {
    for (const key of Object.keys(robot.brain.data._private || {})) {
      if (key.startsWith(LEGACY_DAY_PREFIX)) robot.brain.remove(key)
    }
  })

  const summaryText = (round: Round, room: string): string => {
    if (round.checkIns.length === 0) return emptyRound({}, { room })
    const reports = round.checkIns.map(c => [mentionFor({ id: c.userId }), parseReport(c.text)] as const)
    const people = reports.map(([who, r]) =>
      [who, `  **DONE:** ${r.done ?? '—'}`, `  **NEXT:** ${r.next ?? '—'}`].join('\n'))
    const rollup = (section: Section) => reports.filter(([, r]) => r[section]).map(([who, r]) => `• ${who}: ${r[section]}`)
    const blockers = rollup('blockers')
    const discuss = rollup('discuss')
    const count = round.checkIns.length
    return [
      `📋 Standup summary (${count} ${count === 1 ? 'check-in' : 'check-ins'})`,
      people.join('\n'),
      blockers.length ? `🚧 **BLOCKERS**\n${blockers.join('\n')}` : '🚧 No blockers. 🎉',
      ...(discuss.length ? [`💬 **DISCUSS**\n${discuss.join('\n')}`] : [])
    ].join('\n\n')
  }

  const summarize = async (room: string) => {
    const round = readRound(room)
    if (!round || round.summarized) return
    robot.brain.set(roundKey(room), { ...round, summarized: true })
    await postToRoom(robot, room, summaryText(round, room), 'standup')
  }

  // prompts take replies and buttons
  const ask = async (room: string, text: string, pings: string[] = []) => {
    const sent = await postFiles(robot, room, text, [], { feature: 'standup', pings, components: buttonRows(KIND) })
    anchors.anchorSent(robot, sent, { kind: KIND, ref: room, room })
  }

  const summaries = scheduler<StandupJob>(robot, 'standup-summary', async job => { await summarize(job.data.room) })

  const reminders = scheduler<StandupJob>(robot, 'standup-reminder', async job => {
    const room = job.data.room
    const round = readRound(room)
    if (!round || round.summarized) return
    const checked = new Set(round.checkIns.map(c => c.userId))
    const missing = (round.expected ?? []).filter(id => !checked.has(id))
    if (missing.length === 0) return
    const summary = summaries.get(`summary:${room}`)
    const when = summary ? ` in ${formatDuration(summary.at - Date.now(), { round: Math.ceil })}` : ' soon'
    const nag = reminder({ when, missing: missing.map(id => mentionFor({ id })).join(', ') }, { room, tz: job.tz })
    await ask(room, `${nag}: reply here, or \`standup: DONE: … NEXT: …\``, missing)
  })

  const prompts = scheduler<StandupJob>(robot, 'standup', async job => {
    const room = job.data.room
    // unsent summary first
    const previous = readRound(room)
    if (previous && !previous.summarized && previous.checkIns.length > 0) await summarize(room)
    if (job.data.skip) {
      // job already moved on; clear the next one's flag
      const next = prompts.get(job.id)
      if (next) prompts.add({ ...next, data: { ...next.data, skip: false } })
      const people = previous ? [...new Set(previous.checkIns.map(c => c.userId))] : []
      for (const userId of people) freezeStreak(robot, spaceOf(robot, room), 'standup', userId)
      await postToRoom(robot, room, '🏖️ No standup this week. Streaks are paused, not broken.', 'standup')
      return
    }
    const expected = previous ? [...new Set(previous.checkIns.map(c => c.userId))] : []
    const now = Date.now()
    robot.brain.set(roundKey(room), { startedAt: now, checkIns: [], prompted: true, expected } satisfies Round)
    const delay = job.data.summaryMs ?? SUMMARY_DELAY_MS
    summaries.add({ id: `summary:${room}`, at: now + delay, tz: job.tz, data: { room } })
    if (expected.length) {
      reminders.add({ id: `reminder:${room}`, at: now + delay - Math.min(REMINDER_LEAD_MS, delay / 2), tz: job.tz, data: { room } })
    }
    await ask(room, `${prompt({}, { room, tz: job.tz })} Check in any time, summary ${formatWhen(now + delay, job.tz)}. Reply to this message, or post:\n${TEMPLATE}`)
  }, {
    // missed prompts go out late, within a day
    missedGraceMs: DAY_MS,
    // skips missed while down are used up
    onMissed: job => {
      if (!job.data.skip) return job
      const previous = readRound(job.data.room)
      for (const userId of new Set(previous?.checkIns.map(c => c.userId))) freezeStreak(robot, spaceOf(robot, job.data.room), 'standup', userId)
      return { ...job, data: { ...job.data, skip: false } }
    }
  })

  const promptId = (room: string): string => `standup:${room}`

  robot.respond(/standup (every .+?)(?:,? (?:and )?summary (?:after|in) (.+))?$/i, { id: 'standup.every' }, async res => {
    if (!canManage(res, 'channel')) {
      await res.send(MANAGE_ONLY.channel)
      return
    }
    const room = res.message.room
    const tz = userTz(robot, res.message.user.id)
    const when = parseWhen(required(res.match, 1), tz)
    if (!when?.repeat || when.repeat.kind !== 'weekly') {
      await res.send('Try something like `standup every monday at 10am` or `standup every friday at 2pm, summary after 3 hours`.')
      return
    }
    let summaryMs = SUMMARY_DELAY_MS
    if (res.match[2]) {
      summaryMs = parseDuration(res.match[2]) ?? NaN
      if (!(summaryMs >= MIN_SUMMARY_DELAY_MS && summaryMs <= MAX_SUMMARY_DELAY_MS)) {
        await res.send('The summary can come between 15 minutes and 6 days after the prompt.')
        return
      }
    }
    prompts.add({ id: promptId(room), at: when.at, tz, repeat: when.repeat, data: { room, summaryMs } })
    await res.send(`Standup set for ${describeRepeat(when.repeat)}${tzNote(tz)}, summary ${formatDuration(summaryMs)} later. First one is ${formatWhen(when.at, tz)}.`)
  })

  robot.respond(/standup (skip|unskip)(?: (?:next|this week|next week))?$/i, { id: 'standup.skip' }, async res => {
    if (!canManage(res, 'channel')) {
      await res.send(MANAGE_ONLY.channel)
      return
    }
    const room = res.message.room
    const job = prompts.get(promptId(room))
    if (!job) {
      await res.send('This channel has no standup scheduled.')
      return
    }
    const skip = required(res.match, 1).toLowerCase() === 'skip'
    prompts.add({ ...job, data: { ...job.data, skip } })
    await res.send(skip
      ? `Skipping the standup on ${formatWhen(job.at, job.tz)}. Streaks will be paused, not broken. \`${robot.name} standup unskip\` undoes it.`
      : `The standup on ${formatWhen(job.at, job.tz)} is back on.`)
  })

  robot.respond(/standup off$/i, { id: 'standup.off' }, async res => {
    if (!canManage(res, 'channel')) {
      await res.send(MANAGE_ONLY.channel)
      return
    }
    const room = res.message.room
    const removed = prompts.remove(promptId(room))
    summaries.remove(`summary:${room}`)
    reminders.remove(`reminder:${room}`)
    await res.send(removed ? 'Standup stopped for this channel.' : 'This channel has no standup scheduled.')
  })

  robot.respond(/standup$/i, { id: 'standup.show' }, async res => {
    const room = res.message.room
    const job = prompts.get(promptId(room))
    const round = readRound(room)
    const schedule = job?.repeat
      ? `Standup runs ${describeRepeat(job.repeat)}${tzNote(job.tz)}, next ${formatWhen(job.at, job.tz)}${job.data.skip ? ' (skipped)' : ''}.`
      : `No standup scheduled here. \`${robot.name} standup every monday at 10am\` sets one up.`
    const pending = summaries.get(`summary:${room}`)
    const due = pending && !round?.summarized ? ` Summary ${formatWhen(pending.at, pending.tz)}.` : ''
    const checked = round ? round.checkIns.map(c => mentionFor({ id: c.userId })) : []
    const so = round ? ` ${checked.length} checked in this round${checked.length ? `: ${checked.join(', ')}` : ''}.` : ''
    await res.send(`${schedule}${so}${due}`)
  })

  robot.respond(/standup summary$/i, { id: 'standup.summary' }, async res => {
    const round = readRound(res.message.room)
    if (!round) {
      await res.send('No standup has run here yet.')
      return
    }
    await res.send(summaryText(round, res.message.room))
  })

  interface Who { id: string, name?: string }

  // stores a check-in, returns what to say
  const record = (room: string, who: Who, text: string, space = spaceOf(robot, room)): string => {
    const report = parseReport(text)
    if (!report.done && !report.next && !report.blockers && !report.discuss) return `Use the four sections, e.g.\n${TEMPLATE}`
    const userId = who.id
    const existing = readRound(room)
    const stale = existing && !existing.prompted && Date.now() - existing.startedAt > ADHOC_ROUND_MS
    const round: Round = existing && !stale ? existing : { startedAt: Date.now(), checkIns: [] }
    const replacing = round.checkIns.some(c => c.userId === userId)
    const checkIns = [...round.checkIns.filter(c => c.userId !== userId), { userId, text: text.slice(0, MAX_LENGTH), ts: Date.now() }]
    robot.brain.set(roundKey(room), { ...round, checkIns })
    const late = round.summarized ? ' The summary already went out; `standup summary` shows it with yours.' : ''
    if (replacing) return `Updated your check-in.${late}`
    logEvent(robot, 'standup', { room, space, userId })
    robot.emit('market:check', 'standup', space)
    // by round week, so streaks survive week boundaries
    const streak = recordStreak(robot, space, 'standup', userId, round.startedAt)
    const missing = (['done', 'next'] as const).filter(s => !report[s]).map(s => s.toUpperCase())
    const notes = [
      report.blockers && 'Sorry about the blocker, it\'ll be in the summary.',
      report.discuss && 'Added to the discussion list.',
      missing.length && `No ${missing.join(' or ')}? Re-post to add it.`
    ].filter(Boolean).join(' ')
    const thank = thanks({ who: mentionFor(who) }, { room, tz: userTz(robot, userId) })
    return `${thank}${notes ? ` ${notes}` : ''}${late}${streak ? `\n${streak}` : ''}`
  }

  const checkIn = async (res: Response, text: string) => {
    await res.send(record(res.message.room, { id: res.message.user.id, name: res.message.user.name }, text, spaceOfRes(robot, res)))
  }

  // away this round, no nag, streak kept
  const sitOut = (room: string, userId: string): string => {
    const round = readRound(room)
    if (!round || round.summarized) return 'No standup is waiting on you here.'
    if (round.checkIns.some(c => c.userId === userId)) return "You've already checked in this round."
    robot.brain.set(roundKey(room), { ...round, expected: (round.expected ?? []).filter(id => id !== userId) })
    freezeStreak(robot, spaceOf(robot, room), 'standup', userId)
    return `🏖️ Sitting this one out, ${mentionFor({ id: userId })}. Your streak is paused, not broken.`
  }

  const FIELDS = [
    { id: 'done', label: 'DONE: what you finished' },
    { id: 'next', label: "NEXT: what you're on next" },
    { id: 'blockers', label: 'BLOCKERS: anything in your way' },
    { id: 'discuss', label: 'DISCUSS: anything to talk through' }
  ]

  defineControls({
    kind: KIND,
    feature: 'standup',
    controls: [
      {
        id: 'checkin',
        label: 'Check in',
        emoji: '📋',
        style: 'primary',
        form: { title: 'Standup check-in', fields: FIELDS },
        run: async ctx => {
          const lines = FIELDS.flatMap(f => ctx.values[f.id] ? [`${f.id.toUpperCase()}: ${ctx.values[f.id]}`] : [])
          if (lines.length === 0) return 'Nothing to check in, every section was empty.'
          const said = record(ctx.room, { id: ctx.userId, name: ctx.userName }, lines.join('\n'))
          // the form is private, the check-in is not
          await anchors.postAnchored(robot, ctx.room, `📋 ${mentionFor({ id: ctx.userId, name: ctx.userName })} checked in:\n${lines.join('\n')}`, { kind: KIND, ref: ctx.room, replyTo: ctx.messageId, feature: 'standup' })
          return said
        }
      },
      { id: 'skip', label: 'Sit this one out', emoji: '🏖️', reaction: true, run: ctx => sitOut(ctx.room, ctx.userId) }
    ]
  })
  installControls(robot)
  anchors.hearReplies(robot, KIND, /^\s*skip[.!]?\s*$/i)

  // only as a reply to a prompt
  robot.respond(/skip[.!]?$/i, { id: 'standup.sitout' }, async res => {
    if (anchors.replyAnchor(robot, res, KIND)) await res.send(sitOut(res.message.room, res.message.user.id))
  })

  // anything else replied to a prompt is a check-in
  const addressed = new RegExp(String.raw`^\s*(?:<@|@?(?:${[robot.name, robot.alias].filter(Boolean).join('|')})\b)`, 'i')
  robot.listen((message: TextMessage) => {
    const text = message.text
    if (typeof text !== 'string' || !anchors.anchorOf(robot, anchors.repliedToMessage(message), KIND)) return false
    if (addressed.test(text) || /^\s*standup:/i.test(text)) return false
    return text.match(/^([\s\S]+)$/) ?? false
  }, { id: 'standup.reply' }, async res => {
    await checkIn(res, required(res.match, 1).trim())
  })

  robot.hear(/^\s*standup:\s*([\s\S]+)$/i, { id: 'standup.checkin' }, async res => {
    await checkIn(res, required(res.match, 1).trim())
  })

  // addressed form; the hear above only matches unaddressed text
  robot.respond(/standup:\s*([\s\S]+)$/i, { id: 'standup.checkin' }, async res => {
    await checkIn(res, required(res.match, 1).trim())
  })
}
