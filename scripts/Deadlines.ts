// Description:
//   Deadlines for a channel, with a reminder the day before and a note when each is due.
//
// Commands:
//   hubot deadline <title> due <when> - Adds a deadline, e.g. "friday at 5pm", "dec 12", "2026-12-12 17:00" (Manage Channels).
//   hubot deadlines - Lists upcoming deadlines here.
//   hubot remove deadline <n> - Removes deadline <n> from the list (Manage Channels).
//   hubot done - As a reply to a deadline reminder: marks it done (whoever set it, or Manage Channels).
//   hubot push <when> - As a reply to a deadline reminder or due note: moves it, e.g. push 2 days, push to friday at 5pm.
//
// Notes:
//   A date without a time means the end of that day, in the setter's timezone.
//

import type { Robot, Response } from 'hubot'

import { formatDuration } from './lib/duration.ts'
import { defineFeature } from './lib/features.ts'
import { required } from './lib/match.ts'
import { canManage, canManageRoom, MANAGE_ONLY } from './lib/permissions.ts'
import { editMessage, postFiles } from './lib/rooms.ts'
import * as anchors from './lib/anchors.ts'
import { buttonRows, defineControls, installControls } from './lib/controls.ts'
import { isOwner } from './lib/owner.ts'
import { scheduler } from './lib/schedule.ts'
import type { Job } from './lib/schedule.ts'
import { DAY_MS, formatWhen } from './lib/time.ts'
import { parseDuration, parseWhen } from './lib/when.ts'
import { tzNote, userTz } from './lib/timezone.ts'

defineFeature({ id: 'deadlines', label: 'Deadlines', level: 'professional', help: ['hubot deadline', 'hubot remove deadline', 'hubot done', 'hubot push'] })

interface Deadline {
  room: string
  title: string
  due: number
  by: string
  stage: 'remind' | 'due'
}

const KIND = 'deadline'
// due ones, kept for pushing back
const PASSED_KEY = 'deadlines:passed'
const MAX_PASSED = 100
const WEEK_MS = 7 * DAY_MS

interface Passed extends Deadline { tz: string }

export const MAX_PER_ROOM = 25
const MAX_TITLE = 100
const END_OF_DAY = { hour: 23, minute: 59 }

// "dec 12", "2026-12-12 17:00", "friday", "in 3 days"; end of day unless a time is given
export const parseDue = (text: string, tz: string, now = Date.now()): number | undefined => {
  const when = parseWhen(text, tz, now, { defaultClock: END_OF_DAY })
  return when && !when.repeat ? when.at : undefined
}

const roomDeadlines = (jobs: Job<Deadline>[], room: string): Job<Deadline>[] =>
  jobs.filter(j => j.data.room === room).sort((a, b) => a.data.due - b.data.due)

export default async (robot: Robot) => {
  const passed = (): Record<string, Passed> => robot.brain.get<Record<string, Passed>>(PASSED_KEY) ?? {}
  const savePassed = (all: Record<string, Passed>) => {
    const ids = Object.keys(all)
    for (const old of ids.sort((x, y) => all[x]!.due - all[y]!.due).slice(0, Math.max(0, ids.length - MAX_PASSED))) delete all[old]
    robot.brain.set(PASSED_KEY, all)
  }

  const announce = async (room: string, id: string, text: string, controls: string[]) => {
    const sent = await postFiles(robot, room, text, [], { feature: 'deadlines', components: buttonRows(KIND, controls) })
    anchors.anchorSent(robot, sent, { kind: KIND, ref: id, room })
  }

  const deadlines = scheduler<Deadline>(robot, 'deadline', async job => {
    const d = job.data
    if (d.stage === 'remind' && Date.now() < d.due) {
      deadlines.add({ ...job, at: d.due, data: { ...d, stage: 'due' } })
      await announce(d.room, job.id, `⏰ Reminder: **${d.title}** is due ${formatWhen(d.due, job.tz)}${tzNote(job.tz)}.\n↩️ Reply \`done\`, or \`push 2 days\` to move it.`, ['done', 'day', 'week'])
      return
    }
    savePassed({ ...passed(), [job.id]: { ...d, tz: job.tz } })
    await announce(d.room, job.id, `📌 **${d.title}** is due now.\n↩️ Reply \`push 2 days\` if it needs longer.`, ['day', 'week'])
  })

  type How = 'done' | { by: number } | { to: string }

  // done or moved, refusals stay private
  const settle = (ref: string, messageId: string | undefined, userId: string, staff: boolean, how: How): { text: string, refused?: boolean } => {
    const job = deadlines.get(ref)
    const gone = passed()[ref]
    const d = job?.data ?? gone
    const tz = job?.tz ?? gone?.tz
    if (!d || !tz) return { text: "I've lost track of that deadline.", refused: true }
    if (!staff && d.by !== userId) return { text: MANAGE_ONLY.channel, refused: true }
    if (how === 'done') {
      if (!job) return { text: `**${d.title}** has already passed.`, refused: true }
      deadlines.remove(ref)
      if (messageId) void editMessage(robot, d.room, messageId, `✅ **${d.title}** is done.`, { components: [] })
      return { text: `✅ **${d.title}** is done, ahead of ${formatWhen(d.due, tz)}.` }
    }
    const due = 'by' in how ? Math.max(d.due, Date.now()) + how.by : parseDuration(how.to) ? Math.max(d.due, Date.now()) + parseDuration(how.to)! : parseDue(how.to.replace(/^(?:back\s+)?(?:to|by|until|till)\s+/i, ''), userTz(robot, userId))
    if (!due || due <= Date.now()) return { text: 'I couldn\'t tell when to move it to. Try `push 2 days` or `push to friday at 5pm`.', refused: true }
    const remindAt = due - DAY_MS
    const stage = remindAt > Date.now() ? 'remind' : 'due'
    deadlines.add({ id: ref, at: stage === 'remind' ? remindAt : due, tz, data: { ...d, due, stage } })
    const { [ref]: _, ...rest } = passed()
    savePassed(rest)
    if (messageId) void editMessage(robot, d.room, messageId, `📅 **${d.title}** moved to ${formatWhen(due, tz)}${tzNote(tz)}.`, { components: [] })
    return { text: `📅 **${d.title}** is now due ${formatWhen(due, tz)}${tzNote(tz)}.` }
  }

  const control = (id: string, label: string, how: How, emoji?: string) => ({
    id,
    label,
    ...emoji ? { emoji } : {},
    run: async (ctx: { anchor: anchors.Anchor, messageId: string, userId: string, room: string }) => {
      const done = settle(ctx.anchor.ref, ctx.messageId, ctx.userId, await canManageRoom(robot, ctx.room, ctx.messageId, ctx.userId), how)
      if (done.refused) return done.text
      await anchors.postAnchored(robot, ctx.room, done.text, { kind: KIND, ref: ctx.anchor.ref, replyTo: ctx.messageId, feature: 'deadlines' })
      return undefined
    }
  })

  defineControls({ kind: KIND, feature: 'deadlines', controls: [control('done', 'Done', 'done', '✅'), control('day', '+1 day', { by: DAY_MS }), control('week', '+1 week', { by: WEEK_MS })] })
  installControls(robot)
  anchors.hearReplies(robot, KIND, /^\s*(done[.!]?\s*$|push\b)/i)

  // only as replies to a deadline's messages
  const replied = async (res: Response, how: How) => {
    const about = anchors.replyAnchor(robot, res, KIND)
    if (!about) return
    await res.send(settle(about.ref, anchors.repliedTo(res), res.message.user.id, canManage(res, 'channel') || isOwner(res), how).text)
  }
  robot.respond(/done[.!]?$/i, { id: 'deadlines.done' }, res => replied(res, 'done'))
  robot.respond(/push (?:it )?(.+?)[.!]?$/i, { id: 'deadlines.push' }, res => replied(res, { to: required(res.match, 1) }))

  const staffOnly = async (res: Response): Promise<boolean> => {
    if (canManage(res, 'channel')) return true
    await res.send(MANAGE_ONLY.channel)
    return false
  }

  robot.respond(/deadline (.+?) due (.+)$/i, { id: 'deadlines.add' }, async res => {
    if (!await staffOnly(res)) return
    const title = required(res.match, 1).trim().slice(0, MAX_TITLE)
    const tz = userTz(robot, res.message.user.id)
    const due = parseDue(required(res.match, 2), tz)
    if (!due) {
      await res.send('I couldn\'t tell when that\'s due. Try "friday at 5pm", "dec 12" or "2026-12-12 17:00".')
      return
    }
    const room = res.message.room
    if (roomDeadlines(deadlines.list(), room).length >= MAX_PER_ROOM) {
      await res.send(`This channel already has ${MAX_PER_ROOM} deadlines. Remove some first.`)
      return
    }
    const remindAt = due - DAY_MS
    const stage = remindAt > Date.now() ? 'remind' : 'due'
    deadlines.add({ at: stage === 'remind' ? remindAt : due, tz, data: { room, title, due, by: res.message.user.id, stage } })
    await res.send(`📅 **${title}** is due ${formatWhen(due, tz)}${tzNote(tz)}.${stage === 'remind' ? ' I\'ll post a reminder the day before.' : ''}`)
  })

  robot.respond(/deadlines$/i, { id: 'deadlines.list' }, async res => {
    const now = Date.now()
    const lines = roomDeadlines(deadlines.list(), res.message.room)
      .map((job, i) => `${i + 1}. **${job.data.title}**: ${formatWhen(job.data.due, job.tz)}${tzNote(job.tz)} (in ${formatDuration(job.data.due - now)})`)
    await res.send(lines.length ? lines.join('\n') : `No deadlines here. \`${robot.name} deadline <title> due <when>\` adds one.`)
  })

  robot.respond(/(?:remove|cancel|delete) deadline #?(\d+)$/i, { id: 'deadlines.remove' }, async res => {
    if (!await staffOnly(res)) return
    const n = Number(required(res.match, 1))
    const job = roomDeadlines(deadlines.list(), res.message.room)[n - 1]
    if (!job) {
      await res.send(`There's no deadline ${n} here. \`${robot.name} deadlines\` shows the numbers.`)
      return
    }
    deadlines.remove(job.id)
    await res.send(`Removed **${job.data.title}**.`)
  })
}
