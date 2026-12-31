// Description:
//   Dose log for harm reduction: log what you took, then see what is still active, how a new dose
//   combines with it, when redosing misleads, and estimates of tolerance and withdrawal windows.
//
// Commands:
//   hubot dose <amount> <substance> [route] [when] - Logs a dose and shows its timeline, combinations and tolerance.
//   hubot took <amount> <substance> [route] [when] - Same as dose.
//   hubot dose check [amount] <substance> [when] - Shows the same report without logging, now or at a planned time.
//   hubot dose status - Shows what is active, redose notes, tolerance and withdrawal windows.
//   hubot dose status for <user> - Shows someone else's status, in a server channel you share.
//   hubot doses - Same as dose status.
//   hubot dose history [week|month|all|<substance>] [for <user>] - Lists logged doses.
//   hubot dose undo - Removes the dose you logged last.
//   hubot dose delete <n> - Removes dose number n.
//   hubot dose nudges on|off - Turns the timeline messages on or off.
//   hubot dose keep <N days|forever> - Sets how long doses are kept.
//   hubot dose export - Attaches your log as a file, in a DM.
//   hubot dose forget everything - Deletes your whole log and your own substances.
//   hubot tolerance [substance] [for <user>] - Shows tolerance and cross-tolerance estimates.
//   hubot tolerance details [substance] [for <user>] - Adds the curve, parameters and doses behind each estimate.
//   hubot dose sources - Shows where the data comes from and its licences.
//   hubot substance <name> - Shows doses, durations, tolerance and links for a substance.
//   hubot substance add <name> [field value ...] - Adds your own substance, e.g. "substance add mytea onset 20m duration 3h".
//   hubot substance set <name> <field> <value> - Changes a value for you, e.g. "substance set lsd baseline 10 days".
//   hubot substance reset <name> - Drops your substance or your changes to one.
//   hubot substance refresh <name> - Fetches a substance again from the sources.
//   hubot substances - Lists your own substances and changes.
//
// Notes:
//   Off until enabled: "enable dose" in a DM, or in an age-restricted channel of a server. Your
//   log is one log wherever you write it, and members of a server where this is enabled can look
//   it up there. Past doses take a time: "2h ago", "at 9pm", "yesterday", "last friday",
//   "3 days ago at 9pm", "on dec 24 at 22:30", "on 2026-12-24".
//   Figures are estimates from PsychonautWiki and TripSit data and a few curated tables, not
//   medical advice.
//

import type { Response, Robot } from 'hubot'

import { anchorSent } from './lib/anchors.ts'
import { isQuiet, parseQuiet, quietEnd } from './lib/beeminder.ts'
import { buttonRows, defineControls, installControls } from './lib/controls.ts'
import type { ControlContext } from './lib/controls.ts'
import * as catalog from './lib/dose/catalog.ts'
import type { Patch } from './lib/dose/catalog.ts'
import { parseDoseLine } from './lib/dose/parse.ts'
import * as report from './lib/dose/report.ts'
import * as store from './lib/dose/store.ts'
import { marksOf, routeFor } from './lib/dose/timeline.ts'
import type { Chart } from './lib/dose/timeline.ts'
import { reachesAt } from './lib/dose/tolerance.ts'
import { chartFor, ensureTripsit } from './lib/dose/tripsit.ts'
import { slugOf } from './lib/dose/types.ts'
import type { Entry, Substance } from './lib/dose/types.ts'
import { profileFor as withdrawalFor, windowsAt } from './lib/dose/withdrawal.ts'
import type { Taken } from './lib/dose/withdrawal.ts'
import { defineFeature } from './lib/features.ts'
import { code, plain } from './lib/markdown.ts'
import { required } from './lib/match.ts'
import { policyFor } from './lib/policy.ts'
import { postFiles, postToUser } from './lib/rooms.ts'
import { scheduler } from './lib/schedule.ts'
import { peopleFor, spaceOfRes } from './lib/spaces.ts'
import { DAY_MS, HOUR_MS, formatWhen } from './lib/time.ts'
import { userTz } from './lib/timezone.ts'
import { parseDuration } from './lib/when.ts'

defineFeature({
  id: 'dose',
  label: 'Dose log',
  level: 'mature',
  stores: 'the substances, amounts and times you log, until you delete them; members of a server where this is enabled can look them up there',
  help: ['hubot dose', 'hubot doses', 'hubot took', 'hubot tolerance', 'hubot substance', 'hubot substances']
})

const KIND = 'dose'
const SETTINGS_PREFIX = 'dose:settings:'
const MIN_KEEP_MS = 30 * DAY_MS
const SHOWN = 15
const DOWN = "I can't reach the dose log storage right now."
const SUBCOMMANDS = 'status|check|history|undo|delete|nudges|export|forget|keep|help|sources'

interface Settings {
  nudges?: boolean
  keepMs?: number
}

type NudgeKind = 'onset' | 'comedown' | 'over' | 'withdrawal' | 'baseline'

interface Nudge {
  uid: string
  kind: NudgeKind
  // entry id, or withdrawal profile key
  ref: string
}

// dms, and unplaced test rooms
const isDm = (space: string): boolean => space.startsWith('dm:') || space === ''

// leading name, then field value pairs
export const parseFields = (text: string): { name: string, fields: [string, string][] } => {
  const words = text.trim().split(/\s+/)
  const isField = (w: string): boolean => catalog.FIELDS.includes(w.toLowerCase())
  const first = words.findIndex((w, i) => i > 0 && isField(w))
  const name = (first === -1 ? words : words.slice(0, first)).join(' ')
  const fields: [string, string][] = []
  for (let i = first; i !== -1 && i < words.length;) {
    let end = i + 1
    while (end < words.length && !isField(words[end]!)) end++
    fields.push([words[i]!, words.slice(i + 1, end).join(' ')])
    i = end
  }
  return { name, fields }
}

export default (robot: Robot) => {
  const settingsOf = (uid: string): Settings => robot.brain.get<Settings>(`${SETTINGS_PREFIX}${uid}`) ?? {}
  const setSettings = (uid: string, next: Settings) => robot.brain.set(`${SETTINGS_PREFIX}${uid}`, next)

  // entries with their substances
  const takenOf = async (uid: string, entries: readonly Entry[], now: number): Promise<Taken[]> => {
    const subs = new Map<string, Substance | undefined>()
    for (const e of entries) if (!subs.has(e.slug)) subs.set(e.slug, (await catalog.resolve(uid, e.name, { now })).sub)
    return entries.flatMap(entry => {
      const sub = subs.get(entry.slug)
      return sub ? [{ entry, sub }] : []
    })
  }

  const chartOf = (taken: readonly Taken[], extra: readonly Substance[] = []): Promise<Chart> =>
    chartFor([...taken.map(t => t.sub), ...extra].flatMap(s => s.row ? [s.row] : []))

  const contextOf = async (uid: string, entries: readonly Entry[], now: number, extra: readonly Substance[] = []): Promise<report.Context> => {
    const taken = await takenOf(uid, entries, now)
    const partial = !await ensureTripsit(now)
    return { taken, chart: await chartOf(taken, extra), tz: userTz(robot, uid), now, ...partial ? { partial } : {} }
  }

  const history = (uid: string, now: number): Promise<Entry[]> => store.entriesSince(uid, now - report.HISTORY_MS)

  const nudges = scheduler<Nudge>(robot, 'dose', async job => {
    const { uid, kind, ref } = job.data
    if (settingsOf(uid).nudges === false || policyFor(robot).data().dms[uid]?.off.includes('dose')) return
    const now = Date.now()
    const tz = userTz(robot, uid)
    const when = (ms: number): string => formatWhen(ms, tz, now)
    if (kind === 'withdrawal') {
      const quiet = parseQuiet(process.env.DOSE_QUIET_HOURS)
      if (quiet && isQuiet(now, tz, quiet)) {
        nudges.add({ ...job, at: quietEnd(now, tz, quiet) })
        return
      }
      const c = await contextOf(uid, await history(uid, now), now)
      const open = windowsAt(c.taken, tz, now).find(w => w.profile.on === ref && w.stage !== 'using' && w.stage !== 'before')
      if (open) await postToUser(robot, uid, `${report.windowLine(open, c)}\n${open.profile.medical ? `${report.EMERGENCY}\n` : ''}${report.FOOTER}`)
      return
    }
    const entry = await store.getEntry(uid, ref)
    const sub = entry ? (await catalog.resolve(uid, entry.name, { now })).sub : undefined
    if (!entry || !sub) return
    const what = report.describeDose(entry)
    const marks = marksOf(routeFor(sub, entry.route)?.phases ?? {})
    if (kind === 'onset') {
      await postToUser(robot, uid, `⏱️ The onset window for **${what}** has passed. If it feels weaker than expected, timing is no longer the likely reason; the dose, the substance or tolerance are. \`dose status\` shows what is active.`)
    } else if (kind === 'comedown') {
      await postToUser(robot, uid, `🌙 **${what}** is likely past its peak now${marks.end !== undefined ? `, with main effects until about ${when(entry.ts + marks.end)}` : ''}. Water, food and rest help from here.`)
    } else if (kind === 'over') {
      const after = marks.afterEnd !== undefined && marks.afterEnd !== marks.end ? ` After-effects can run until about ${when(entry.ts + marks.afterEnd)}.` : ''
      await postToUser(robot, uid, `✅ The main effects of **${what}** should be over about now.${after}`)
    } else {
      await postToUser(robot, uid, `🔔 Tolerance from **${what}** should be back near baseline about now (an estimate).`)
    }
  })

  const dropNudges = (uid: string, entryId?: string) => {
    for (const job of nudges.list()) {
      if (job.data.uid === uid && (entryId === undefined || (job.data.kind !== 'withdrawal' && job.data.ref === entryId))) nudges.remove(job.id)
    }
  }

  const scheduleNudges = (uid: string, entry: Entry, sub: Substance, taken: readonly Taken[], now: number) => {
    if (settingsOf(uid).nudges === false) return
    const tz = userTz(robot, uid)
    const marks = marksOf(routeFor(sub, entry.route)?.phases ?? {})
    const add = (kind: NudgeKind, offset: number | undefined) => {
      if (offset !== undefined && entry.ts + offset > now) nudges.add({ id: `${uid}:${entry.id}:${kind}`, at: entry.ts + offset, tz, data: { uid, kind, ref: entry.id } })
    }
    add('onset', marks.onsetEnd)
    if (marks.peakEnd !== undefined && marks.end !== undefined && marks.end - marks.peakEnd >= HOUR_MS) add('comedown', marks.peakEnd)
    add('over', marks.end)
    const profile = withdrawalFor(sub)
    const pending = profile ? windowsAt(taken, tz, now).find(w => w.profile === profile) : undefined
    if (pending && pending.onsetAt > now) nudges.add({ id: `${uid}:wd:${pending.profile.on}`, at: pending.onsetAt, tz, data: { uid, kind: 'withdrawal', ref: pending.profile.on } })
  }

  const guarded = (handler: (res: Response) => Promise<unknown>) => async (res: Response) => {
    try {
      await handler(res)
    } catch (error) {
      robot.logger.error(`dose: ${String(error)}`)
      await res.send(DOWN)
    }
  }

  const unknown = (name: string, found: catalog.Lookup): string =>
    'down' in found && found.down
      ? "I can't reach the substance data right now, and I have no saved copy of that one."
      : `I don't know ${code(name)}. Check the spelling, or add your own: \`${robot.name} substance add ${name} onset 30m duration 4h\`.`

  const undo = async (uid: string, id?: string): Promise<string> => {
    const entry = id ? await store.getEntry(uid, id) : await store.lastLogged(uid)
    if (!entry) return id ? `You have no dose #${id}.` : 'You have no doses logged.'
    await store.removeEntry(uid, entry.id)
    dropNudges(uid, entry.id)
    return `Removed **${report.describeDose(entry)}** (#${entry.id}).`
  }

  const statusFor = async (uid: string, now: number): Promise<string> =>
    report.statusText(await contextOf(uid, await history(uid, now), now))

  const mine = (run: (ctx: ControlContext, uid: string, entryId: string) => Promise<string>) => async (ctx: ControlContext) => {
    const [uid = '', entryId = ''] = ctx.anchor.ref.split(':')
    if (ctx.userId !== uid) return "That isn't your dose."
    try {
      return await run(ctx, uid, entryId)
    } catch {
      return DOWN
    }
  }

  defineControls({
    kind: KIND,
    feature: 'dose',
    controls: [
      { id: 'undo', label: 'Undo', emoji: '↩️', style: 'danger', run: mine((_ctx, uid, entryId) => undo(uid, entryId)) },
      { id: 'status', label: 'Status', emoji: '📋', run: mine((_ctx, uid) => statusFor(uid, Date.now())) },
      {
        id: 'baseline',
        label: 'Ping at baseline',
        emoji: '🔔',
        run: mine(async (_ctx, uid, entryId) => {
          const now = Date.now()
          const c = await contextOf(uid, await history(uid, now), now)
          const sub = c.taken.find(t => t.entry.id === entryId)?.sub
          if (!sub) return "That dose isn't in your log any more."
          const groups = report.usesByGroup(c.taken)
          const times = catalog.profileFor(sub).mode === 'none' ? [] : [...groups].filter(([g]) => sub.cross.includes(g) || g === sub.slug).map(([, g]) => reachesAt(g.uses, now))
          const at = times.every(t => t !== undefined) && times.length ? Math.max(...times) : undefined
          if (at === undefined) return "I have no baseline estimate for that one."
          if (at <= now) return 'Tolerance is already near baseline.'
          nudges.add({ id: `${uid}:${entryId}:baseline`, at, tz: c.tz, data: { uid, kind: 'baseline', ref: entryId } })
          return `I'll message you about ${formatWhen(at, c.tz, now)}, if nothing else is logged before then.`
        })
      },
      {
        id: 'mute',
        label: 'Mute nudges',
        emoji: '🔕',
        run: mine(async (_ctx, uid) => {
          setSettings(uid, { ...settingsOf(uid), nudges: false })
          dropNudges(uid)
          return `Timeline messages are off. \`${robot.name} dose nudges on\` brings them back.`
        })
      }
    ]
  })
  installControls(robot)

  robot.respond(new RegExp(`(?:dose|took)\\s+(?!(?:${SUBCOMMANDS})\\b)(.+)$`, 'i'), { id: 'dose.log' }, guarded(async res => {
    const uid = res.message.user.id
    const now = Date.now()
    const tz = userTz(robot, uid)
    const line = parseDoseLine(required(res.match, 1), tz, now)
    if (!line) return res.send(`I couldn't read that. Try \`${robot.name} dose 100ug lsd\`, \`dose 2 tabs acid 2h ago\` or \`took 10mg diazepam on dec 24 at 9pm\`.`)
    const found = await catalog.resolve(uid, line.name, { now })
    if (!found.sub) return res.send(unknown(line.name, found))
    const { sub } = found
    const space = spaceOfRes(robot, res)
    const entry = await store.addEntry(uid, { ts: line.ts, slug: sub.slug, name: sub.name, ...line.amount ? { amount: line.amount.value, unit: line.amount.unit } : {}, ...line.route ? { route: line.route } : {}, space, room: res.message.room, at: now })
    if (!entry) return res.send('Your log is full; `dose forget everything` or a shorter `dose keep` makes room.')
    const { keepMs } = settingsOf(uid)
    if (keepMs) await store.pruneBefore(uid, now - keepMs)
    const all = await history(uid, now)
    const next: report.Next = { sub, ...line.amount ? { amount: line.amount } : {}, ...line.route ? { route: line.route } : {} }
    const c = await contextOf(uid, all, now, [sub])
    const text = `${report.doseText(c, next, { logged: entry })}${found.stale ? '\n-# The sources were unreachable, so this uses a saved copy.' : ''}`
    const sent = await postFiles(robot, res.message.room, text, [], { components: buttonRows(KIND) })
    anchorSent(robot, sent, { kind: KIND, ref: `${uid}:${entry.id}`, room: res.message.room })
    scheduleNudges(uid, entry, sub, await takenOf(uid, all, now), now)
  }))

  robot.respond(/dose check\s+(.+)$/i, { id: 'dose.check' }, guarded(async res => {
    const uid = res.message.user.id
    const now = Date.now()
    const line = parseDoseLine(required(res.match, 1), userTz(robot, uid), now, { planned: true })
    const found = line ? await catalog.resolve(uid, line.name, { now }) : {}
    if (!line || !found.sub) return res.send(line ? unknown(line.name, found) : `Check what? Try \`${robot.name} dose check mdma 100mg\`.`)
    const all = await history(uid, now)
    const next: report.Next = { sub: found.sub, ...line.amount ? { amount: line.amount } : {}, ...line.route ? { route: line.route } : {} }
    // a planned time, else now
    const at = Math.max(line.ts, now)
    return res.send(report.doseText({ ...await contextOf(uid, all, now, [found.sub]), ...at > now ? { now: at, real: now } : {} }, next))
  }))

  interface Subject {
    id: string
    // someone else
    name?: string
  }

  // the asker, or a member of this server
  const subjectOf = (res: Response, who: string | undefined): Subject | string => {
    const uid = res.message.user.id
    if (!who || /^(me|myself)$/i.test(who)) return { id: uid }
    if (!spaceOfRes(robot, res).startsWith('g:')) return 'Other people can only be looked up in a server channel you share with them.'
    const people = peopleFor(robot, res, who)
    if (people.length !== 1) return people.length ? `Which ${plain(who)}? ${people.map(p => plain(p.name)).join(', ')}` : `I don't know ${plain(who)} here.`
    const person = people[0]!
    return person.id === uid ? { id: uid } : { id: person.id, name: plain(person.name) }
  }

  robot.respond(/(?:doses|dose status)(?:\s+for\s+(.+?))?\??$/i, { id: 'dose.status' }, guarded(async res => {
    const now = Date.now()
    const subject = subjectOf(res, res.match[1]?.trim())
    if (typeof subject === 'string') return res.send(subject)
    const c = await contextOf(subject.id, await history(subject.id, now), now)
    return res.send(report.statusText({ ...c, tz: userTz(robot, res.message.user.id) }, subject.name ? { who: subject.name } : {}))
  }))

  robot.respond(/tolerance(?:\s+(.+?))?\??$/i, { id: 'dose.tolerance' }, guarded(async res => {
    const now = Date.now()
    const full = (res.match[1] ?? '').trim()
    const working = /^(details?|explain|working|why)\b/i.test(full)
    const arg = full.replace(/^(details?|explain|working|why)\b\s*/i, '').replace(/^to\s+/i, '')
    // "for bob", "lsd for bob", else "for lsd"
    const split = /^(.*?)\s*\bfor\s+(.+)$/i.exec(arg)
    const person = split ? subjectOf(res, split[2]) : undefined
    const subject = typeof person === 'object' ? person : { id: res.message.user.id }
    const name = (typeof person === 'object' ? split![1]! : arg.replace(/^for\s+/i, '')).trim()
    const found = name ? await catalog.resolve(subject.id, name, { now }) : undefined
    if (name && !found?.sub) return res.send(unknown(name, found ?? {}))
    const c = await contextOf(subject.id, await history(subject.id, now), now)
    const text = report.toleranceText({ ...c, tz: userTz(robot, res.message.user.id) }, found?.sub, working)
    return res.send(subject.name ? `For ${subject.name}:\n${text}` : text)
  }))

  robot.respond(/dose history(?:\s+(.+))?$/i, { id: 'dose.history' }, guarded(async res => {
    const now = Date.now()
    const tz = userTz(robot, res.message.user.id)
    const split = /^(.*?)\s*\bfor\s+(.+)$/i.exec((res.match[1] ?? '').trim())
    const subject = subjectOf(res, split?.[2])
    if (typeof subject === 'string') return res.send(subject)
    const arg = (split ? split[1]! : res.match[1] ?? '').trim().toLowerCase()
    const since = arg === 'week' ? now - 7 * DAY_MS : arg === 'month' ? now - 30 * DAY_MS : 0
    const byName = arg && !/^(week|month|all)$/.test(arg) ? (await catalog.resolve(subject.id, arg, { now })).sub?.slug ?? slugOf(arg) : undefined
    const entries = (await store.entriesSince(subject.id, since)).filter(e => !byName || e.slug === byName)
    if (!entries.length) return res.send('Nothing logged for that.')
    const shown = arg ? entries.slice(-60) : entries.slice(-SHOWN)
    const lines = shown.map(e => `\`#${e.id}\` ${formatWhen(e.ts, tz, now)} — ${report.describeDose(e)}`)
    const count = shown.length < entries.length ? `Last ${shown.length} of ${entries.length} doses` : `${entries.length} ${entries.length === 1 ? 'dose' : 'doses'}`
    return res.send(`${count}${subject.name ? ` for ${subject.name}` : ''}:\n${lines.join('\n')}`)
  }))

  robot.respond(/dose undo$/i, { id: 'dose.undo' }, guarded(async res => res.send(await undo(res.message.user.id))))

  robot.respond(/dose delete\s+#?(\d+)$/i, { id: 'dose.delete' }, guarded(async res => res.send(await undo(res.message.user.id, required(res.match, 1)))))

  robot.respond(/dose nudges\s+(on|off)$/i, { id: 'dose.nudges' }, async res => {
    const uid = res.message.user.id
    const on = required(res.match, 1).toLowerCase() === 'on'
    setSettings(uid, { ...settingsOf(uid), nudges: on })
    if (!on) dropNudges(uid)
    await res.send(on ? 'Timeline messages are on for doses logged from now.' : 'Timeline messages are off.')
  })

  robot.respond(/dose keep\s+(.+)$/i, { id: 'dose.keep' }, guarded(async res => {
    const uid = res.message.user.id
    const arg = required(res.match, 1).trim()
    if (/^(forever|always|everything)$/i.test(arg)) {
      const { keepMs: _dropped, ...rest } = settingsOf(uid)
      setSettings(uid, rest)
      return res.send('Doses are kept until you delete them.')
    }
    const ms = parseDuration(arg, 'days')
    if (ms === undefined) return res.send('Keep them how long? Try `dose keep 90 days` or `dose keep forever`.')
    if (ms < MIN_KEEP_MS) return res.send('The shortest is 30 days, since tolerance estimates need that much history.')
    setSettings(uid, { ...settingsOf(uid), keepMs: ms })
    const gone = await store.pruneBefore(uid, Date.now() - ms)
    return res.send(`Doses older than ${Math.round(ms / DAY_MS)} days are dropped from now on${gone ? ` (${gone} removed)` : ''}.`)
  }))

  robot.respond(/dose export$/i, { id: 'dose.export' }, guarded(async res => {
    const uid = res.message.user.id
    if (!isDm(spaceOfRes(robot, res))) return res.send('Ask me for that in a DM.')
    const entries = await store.entriesSince(uid)
    if (!entries.length) return res.send('You have no doses logged.')
    const body = JSON.stringify({ doses: entries.map(e => ({ ...e, taken: new Date(e.ts).toISOString(), logged: new Date(e.at).toISOString() })), substances: await catalog.patchesOf(uid) }, null, 2)
    return postFiles(robot, res.message.room, `${entries.length} doses.`, [{ data: new TextEncoder().encode(body), name: 'doses.json' }])
  }))

  robot.respond(/dose forget everything(\s+confirm)?$/i, { id: 'dose.forget' }, guarded(async res => {
    const uid = res.message.user.id
    if (!res.match[1]) return res.send(`This deletes every dose you logged and your own substances, for good. Say \`${robot.name} dose forget everything confirm\` to go ahead.`)
    const n = await store.forgetUser(uid)
    dropNudges(uid)
    robot.brain.remove(`${SETTINGS_PREFIX}${uid}`)
    return res.send(`Deleted ${n} ${n === 1 ? 'dose' : 'doses'}, your substances and your settings.`)
  }))

  robot.respond(/dose sources$/i, { id: 'dose.sources' }, res => res.send(report.SOURCES))

  robot.respond(/dose help$/i, { id: 'dose.help' }, res => res.send(`Log with \`${robot.name} dose 100ug lsd\` or \`took 10mg diazepam at 9pm\`; then \`dose status\`, \`dose check <substance>\`, \`tolerance\`, \`dose history\`, \`dose undo\`. \`${robot.name} help dose\` lists everything.`))

  const applyFields = (patch: Patch, fields: [string, string][]): string | undefined => {
    for (const [field, value] of fields) {
      const problem = catalog.setField(patch, field, value)
      if (problem) return problem
    }
    return undefined
  }

  robot.respond(/substance add\s+(.+)$/i, { id: 'dose.substance.add' }, guarded(async res => {
    const uid = res.message.user.id
    const { name, fields } = parseFields(required(res.match, 1))
    if (!name || name.length > 40) return res.send('Give it a short name first: `substance add mytea onset 20m duration 3h`.')
    const patches = await catalog.patchesOf(uid)
    if (!patches[slugOf(name)]) {
      const known = await catalog.resolve(uid, name)
      if (known.sub) return res.send(`I already know **${plain(known.sub.name)}**. Change values with \`${robot.name} substance set ${name} <field> <value>\`.`)
    }
    const patch: Patch = { ...patches[slugOf(name)], name, own: true }
    const problem = applyFields(patch, fields)
    if (problem) return res.send(problem)
    if (!await catalog.savePatch(uid, patch)) return res.send('You have too many substances of your own; `substance reset <name>` drops one.')
    return res.send(`Saved your substance.\n${report.substanceText(catalog.applyPatch(undefined, patch))}`)
  }))

  robot.respond(/substance set\s+(.+)$/i, { id: 'dose.substance.set' }, guarded(async res => {
    const uid = res.message.user.id
    const { name, fields } = parseFields(required(res.match, 1))
    if (!fields.length) return res.send(`Set what? \`substance set <name> <field> <value>\`, fields: ${catalog.FIELDS.join(', ')}.`)
    const found = await catalog.resolve(uid, name)
    if (!found.sub) return res.send(unknown(name, found))
    const patches = await catalog.patchesOf(uid)
    const patch: Patch = { ...patches[found.sub.slug] ?? { name: found.sub.name } }
    const problem = applyFields(patch, fields)
    if (problem) return res.send(problem)
    if (!await catalog.savePatch(uid, patch)) return res.send('You have too many substances of your own; `substance reset <name>` drops one.')
    const now = (await catalog.resolve(uid, found.sub.name)).sub
    return res.send(`Saved, for you only.${now ? `\n${report.substanceText(now)}` : ''}`)
  }))

  robot.respond(/substance reset\s+(.+)$/i, { id: 'dose.substance.reset' }, guarded(async res => {
    const uid = res.message.user.id
    const name = required(res.match, 1).trim()
    const found = await catalog.resolve(uid, name)
    const dropped = await catalog.dropPatch(uid, found.sub?.name ?? name) || await catalog.dropPatch(uid, name)
    return res.send(dropped ? `Dropped your version of ${code(name)}.` : `You have nothing of your own for ${code(name)}.`)
  }))

  robot.respond(/substance refresh\s+(.+)$/i, { id: 'dose.substance.refresh' }, guarded(async res => {
    const name = required(res.match, 1).trim()
    const found = await catalog.resolve(res.message.user.id, name, { refresh: true })
    if (!found.sub) return res.send(unknown(name, found))
    return res.send(`${found.stale ? 'The sources were unreachable; this is the saved copy.' : 'Fetched again.'}\n${report.substanceText(found.sub)}`)
  }))

  robot.respond(/substances$/i, { id: 'dose.substance.list' }, guarded(async res => {
    const patches = Object.values(await catalog.patchesOf(res.message.user.id))
    if (!patches.length) return res.send(`Nothing of your own yet. \`${robot.name} substance add <name> onset 30m duration 4h\` adds one, \`substance set <name> <field> <value>\` changes a known one.`)
    return res.send(patches.map(p => `• **${plain(p.name)}** — ${p.own ? 'your own' : 'changed'}`).join('\n'))
  }))

  robot.respond(/substance\s+(?!(?:add|set|reset|refresh)\b)(.+?)\??$/i, { id: 'dose.substance.show' }, guarded(async res => {
    const name = required(res.match, 1).trim()
    const found = await catalog.resolve(res.message.user.id, name)
    if (!found.sub) return res.send(unknown(name, found))
    return res.send(`${report.substanceText(found.sub)}${found.stale ? '\n-# The sources were unreachable, so this is a saved copy.' : ''}`)
  }))
}
