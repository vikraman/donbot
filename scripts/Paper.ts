// Description:
//   Paper deadlines and writing progress: countdowns, progress meters, stats and daily reminders until the deadline.
//   Papers come from paperminder snapshots (pages, sections, todos, commits, beeminder roads) or are added by hand.
//
// Commands:
//   hubot papers - Lists tracked papers with their countdowns.
//   hubot paper <id> - Shows a paper's countdowns and progress meters.
//   hubot paper stats <id> [days] - Shows each meter's trend, and a projection to the deadline. Defaults to 14 days.
//   hubot paper add <id> "<title>" due <when> - Tracks a paper by hand (Manage Channels).
//   hubot paper date <id> <name> <when> - Sets another date on a paper, e.g. abstract or arxiv (Manage Channels).
//   hubot paper target <id> <meter> <n> - Sets a target for a meter, shown as a progress bar (Manage Channels).
//   hubot paper log <id> <meter> <n> - Records today's value of a meter by hand.
//   hubot paper meter <id> github <owner/repo> [path] - Counts the repo's commits each day and shows its CI status (Manage Channels).
//   hubot paper meter <id> beeminder <goal> - Follows one of your Beeminder goals: value, road and safe days (Manage Channels).
//   hubot paper meters <id> - Lists a paper's meters.
//   hubot paper unmeter <id> <n> - Removes meter <n> (Manage Channels).
//   hubot paper remind <id> [at <time>] - Posts a daily progress reminder here until the deadline, twice a day in the last week (Manage Channels).
//   hubot paper remind <id> off - Stops the reminders here (Manage Channels).
//   hubot paper done <id> - Marks a paper submitted and stops its reminders (Manage Channels).
//   hubot paper remove <id> - Stops tracking a paper (Manage Channels).
//
// Notes:
//   paperminder posts snapshots to /paperminder/snapshot, signed with PAPERMINDER_SECRET.
//   GitHub and Beeminder meters refresh hourly. Beeminder meters need `bee link` first.
//   Daily posts count focus sessions and tocks whose task names the paper, e.g. `tock on inc intro`.
//
// Configuration:
//   PAPERMINDER_SECRET - Shared secret for paperminder snapshots. The endpoint is off without it.
//

import { createHmac, timingSafeEqual } from 'node:crypto'

import type { Robot, Response } from 'hubot'

import { beeminderClient, openToken } from './lib/beeminder.ts'
import { formatDuration } from './lib/duration.ts'
import { eventsSince } from './lib/eventLog.ts'
import type { LogEntry } from './lib/eventLog.ts'
import { defineFeature } from './lib/features.ts'
import { githubClient, parseRepo } from './lib/github.ts'
import { required } from './lib/match.ts'
import { canManage, MANAGE_ONLY } from './lib/permissions.ts'
import { postToRoom } from './lib/rooms.ts'
import { spaceOf } from './lib/spaces.ts'
import { scheduler } from './lib/schedule.ts'
import { ALL_DAYS, DAY_MS, HOUR_MS, dayKey, formatWhen, fromZoned, parseClock, zonedParts } from './lib/time.ts'
import { defaultTz, tzNote, userTz } from './lib/timezone.ts'
import { parseWhen } from './lib/when.ts'

defineFeature({ id: 'papers', label: 'Papers', level: 'professional', help: ['hubot paper', 'hubot papers'] })

const KEY = 'paper:papers'
const LAST_TS_KEY = 'paper:lastTs'
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i
const RESERVED = new Set(['add', 'list', 'remove', 'delete', 'date', 'target', 'log', 'remind', 'done', 'submitted', 'stats', 'help', 'meter', 'meters', 'unmeter'])
const MAX_METERS = 6
const POLL_MS = HOUR_MS
const MAX_PAPERS = 50
const MAX_HISTORY_DAYS = 180
const MAX_SKEW_S = 300
const STALE_MS = 36 * HOUR_MS
const LAST_WEEK_MS = 7 * DAY_MS
const EVENING = { hour: 18, minute: 0 }
const END_OF_DAY = { hour: 23, minute: 59 }
const SPARK = '▁▂▃▄▅▆▇█'

export interface Section {
  title: string
  words: number
  todos: number
  filled: boolean
}

export interface Goal {
  slug: string
  metric: string
  road?: number
  target?: number
  safebuf?: number
}

export type Meter =
  | { source: 'github', repo: string, path?: string }
  | { source: 'beeminder', goal: string, user: string }

export interface PaperRec {
  id: string
  title: string
  venue?: string
  url?: string
  // name -> ms
  dates: Record<string, number>
  deadline?: string
  pageLimit?: number
  status: 'active' | 'submitted' | 'archived'
  source: 'manual' | 'metered'
  by?: string
  metrics: Record<string, number>
  deltas: Record<string, number>
  targets: Record<string, number>
  goals: Goal[]
  sections?: Section[]
  milestones?: string[]
  // day -> metrics
  history: Record<string, Record<string, number>>
  updated?: number
  meters?: Meter[]
  // focus sessions whose task mentions one of these count for the paper
  keywords?: string[]
}

interface Remind {
  paper: string
  room: string
  evening?: boolean
}

// labels and order for the short meter line
const LABELS: Record<string, string> = {
  pages: 'pages', words: 'words', 'sections.filled': 'sections', todos: 'todos', 'agda.sorry': 'sorry',
  'agda.holes': 'holes', 'agda.postulates': 'postulates', commits: 'commits today', citations: 'citations'
}
const SHORT = ['pages', 'sections.filled', 'todos', 'agda.sorry', 'agda.holes', 'commits', 'github.commits']
// meters where going down is progress
const DOWN = new Set(['todos', 'agda.sorry', 'agda.holes', 'agda.postulates', 'build.overfull', 'build.warnings', 'github.issues'])
const HIDDEN = new Set(['github.ci', 'sections.total', 'pages.total', 'build.ok', 'build.secs', 'dirty', 'lines', 'build.undefined', 'build.warnings', 'build.overfull'])

export const labelOf = (m: string): string => LABELS[m] ?? (m === 'github.commits' ? 'commits today' : m === 'github.ci' ? 'ci' : m.replace(/^(agda|cmd|github|bee)\./, ''))

const num = (n: number): string => {
  const r = Math.round(n * 10) / 10
  return Number.isInteger(r) ? String(r) : r.toFixed(1)
}
const signed = (n: number): string => n > 0 ? `+${num(n)}` : num(n)

export const bar = (value: number, target: number, width = 10): string => {
  const filled = target > 0 ? Math.max(0, Math.min(width, Math.round(value / target * width))) : 0
  return '▓'.repeat(filled) + '░'.repeat(width - filled)
}

export const spark = (vals: number[]): string => {
  if (!vals.length) return ''
  const lo = Math.min(...vals)
  const hi = Math.max(...vals)
  return vals.map(v => SPARK[hi > lo ? Math.floor((v - lo) / (hi - lo) * 7) : 0]).join('')
}

export const deadlineOf = (p: PaperRec): number | undefined => {
  const named = p.dates[p.deadline ?? 'paper']
  if (named !== undefined) return named
  const all = Object.values(p.dates)
  return all.length ? Math.max(...all) : undefined
}

const countdown = (at: number, now: number): string =>
  at <= now ? 'passed' : at - now < 3 * DAY_MS ? formatDuration(at - now) : `${Math.floor((at - now) / DAY_MS)}d`

export const countdowns = (p: PaperRec, now: number): string =>
  Object.entries(p.dates).sort((a, b) => a[1] - b[1]).map(([k, at]) => `${k} ${at <= now ? 'passed' : `in ${countdown(at, now)}`}`).join(' · ')

const targetFor = (p: PaperRec, m: string): number | undefined => {
  if (p.targets[m] !== undefined) return p.targets[m]
  const goal = p.goals.find(g => g.metric === m && g.target !== undefined)
  if (goal) return goal.target
  if (m === 'pages') return p.pageLimit
  if (m === 'sections.filled') return p.metrics['sections.total']
  return undefined
}

const roadNote = (p: PaperRec, m: string): string => {
  const goal = p.goals.find(g => g.metric === m && g.road !== undefined)
  const v = p.metrics[m]
  if (!goal || v === undefined) return ''
  const ahead = DOWN.has(m) ? goal.road! - v : v - goal.road!
  const safe = goal.safebuf !== undefined ? `, ${goal.safebuf} safe day${goal.safebuf === 1 ? '' : 's'}` : ''
  return ahead >= 0 ? ` 🟢 road ${num(goal.road!)}${safe}` : ` 🔴 ${num(-ahead)} behind the road${safe}`
}

const meterLine = (p: PaperRec, m: string, withBar: boolean): string => {
  const v = p.metrics[m]!
  const d = p.deltas[m]
  const t = targetFor(p, m)
  const delta = d ? ` (${signed(d)})` : ''
  if (withBar && t !== undefined && !DOWN.has(m)) return `\`${labelOf(m).padEnd(10)}\` ${bar(v, t)} ${num(v)}/${num(t)}${delta}${roadNote(p, m)}`
  if (withBar) return `\`${labelOf(m).padEnd(10)}\` ${num(v)}${t !== undefined ? ` → ${num(t)}` : ''}${delta}${roadNote(p, m)}`
  return `${labelOf(m)} ${num(v)}${t !== undefined && m !== 'commits' ? `/${num(t)}` : ''}${delta}`
}

const header = (p: PaperRec): string => `**${p.title}**${p.venue ? ` (${p.venue})` : ''}`

export const renderPaper = (p: PaperRec, now = Date.now()): string => {
  const lines = [`📄 ${header(p)} · \`${p.id}\` · ${p.status}${p.source === 'metered' && p.updated ? `, metered ${formatDuration(now - p.updated)} ago` : ''}`]
  if (Object.keys(p.dates).length) lines.push(`⏳ ${countdowns(p, now)}`)
  const ms = Object.keys(p.metrics).filter(m => !HIDDEN.has(m))
  const ordered = [...SHORT.filter(m => ms.includes(m)), ...ms.filter(m => !SHORT.includes(m)).sort()]
  for (const m of ordered) lines.push(meterLine(p, m, true))
  if (p.metrics['build.ok'] === 0) lines.push('⚠️ the last build failed')
  const ci = p.metrics['github.ci']
  if (ci !== undefined) lines.push(ci === 1 ? '✅ CI passing' : ci === 0 ? '❌ CI failing' : '⏳ CI running')
  const open = p.sections?.filter(s => !s.filled).map(s => s.title)
  if (open?.length) lines.push(`✍️ to write: ${open.join(', ')}`)
  if (p.milestones?.length) lines.push(`🎯 ${p.milestones.join(' · ')}`)
  if (p.url) lines.push(`<${p.url}>`)
  return lines.join('\n')
}

export const renderDaily = (p: PaperRec, now = Date.now(), evening = false): string => {
  const dl = deadlineOf(p)
  const left = dl !== undefined ? dl - now : Infinity
  const icon = evening ? '🌙' : left <= DAY_MS ? '🚨' : left <= LAST_WEEK_MS ? '🔥' : '☀️'
  const lines = [`${icon} ${header(p)}: ${countdowns(p, now)}`]
  const ms = SHORT.filter(m => p.metrics[m] !== undefined)
  if (ms.length) lines.push(ms.map(m => meterLine(p, m, false)).join(' · '))
  for (const g of p.goals) {
    const note = roadNote(p, g.metric)
    if (note) lines.push(`${labelOf(g.metric)}:${note}`)
  }
  if (p.metrics['build.ok'] === 0) lines.push('⚠️ the last build failed')
  if (p.metrics['github.ci'] === 0) lines.push('❌ CI failing')
  const streak = progressStreak(p, new Date(now).toISOString().slice(0, 10))
  if (streak >= 2) lines.push(`🔥 ${streak}-day progress streak`)
  if (p.milestones?.length) lines.push(`🎯 today: ${p.milestones.join(' · ')}`)
  if (p.source === 'metered' && p.updated && now - p.updated > STALE_MS) lines.push(`⚠️ no paperminder snapshot for ${formatDuration(now - p.updated)}`)
  if (left <= DAY_MS && left > 0) lines.push(`Due ${formatDuration(left)} from now. You've got this!`)
  return lines.join('\n')
}

// trends and pace projection
export const renderStats = (p: PaperRec, days: number, now = Date.now(), tz = 'UTC'): string => {
  const since = dayKey(now - days * DAY_MS, tz)
  const rows = Object.entries(p.history).filter(([d]) => d >= since).sort((a, b) => a[0].localeCompare(b[0]))
  if (rows.length < 2) return `Not enough history for **${p.id}** yet. Meters build up one day at a time.`
  const lines = [`📊 ${header(p)}, last ${days} days`]
  const metrics = [...new Set(rows.flatMap(([, m]) => Object.keys(m)))].filter(m => !HIDDEN.has(m)).sort()
  for (const m of metrics) {
    const pts = rows.filter(([, v]) => v[m] !== undefined).map(([d, v]) => [d, v[m]!] as const)
    if (pts.length < 2) continue
    const vals = pts.map(([, v]) => v)
    const first = vals[0]!
    const last = vals.at(-1)!
    let line = `\`${labelOf(m).padEnd(10)}\` ${spark(vals)} ${num(first)} → ${num(last)} (${signed(last - first)})`
    if (m !== 'commits') {
      const span = (Date.parse(pts.at(-1)![0]) - Date.parse(pts[0]![0])) / DAY_MS
      const dl = deadlineOf(p)
      if (span > 0 && dl !== undefined && dl > now) {
        const projected = last + (last - first) / span * ((dl - now) / DAY_MS)
        const t = targetFor(p, m)
        line += `, on pace for ${num(Math.round(projected * 10) / 10)} by the deadline${t !== undefined ? (DOWN.has(m) ? projected <= t : projected >= t) ? ' ✅' : ` (target ${num(t)})` : ''}`
      }
    } else {
      line = `\`${labelOf(m).padEnd(10)}\` ${spark(vals)} ${num(vals.reduce((a, b) => a + b, 0))} in ${pts.length} days`
    }
    lines.push(line)
  }
  const active = rows.filter(([, v]) => (v.commits ?? 0) > 0).length
  if (rows.some(([, v]) => v.commits !== undefined)) lines.push(`🔥 commits on ${active} of ${rows.length} days`)
  const streak = progressStreak(p, dayKey(now, tz))
  if (streak) lines.push(`📈 ${streak}-day progress streak`)
  return lines.join('\n')
}

// metrics donbot's own meters write, kept across snapshots
export const meterKeys = (p: PaperRec | undefined): string[] => (p?.meters ?? []).flatMap(m =>
  m.source === 'github' ? ['github.commits', 'github.ci', ...(p!.source === 'manual' ? ['commits'] : [])] : [`bee.${m.goal}`])

// value of a filled-in road at a unix time
export const roadAt = (rows: [number, number, number][] | undefined, sec: number): number | undefined => {
  if (!rows?.length) return undefined
  if (sec <= rows[0]![0]) return rows[0]![1]
  for (let i = 1; i < rows.length; i++) {
    const [t0, v0] = rows[i - 1]!
    const [t1, v1] = rows[i]!
    if (sec <= t1) return t1 === t0 ? v1 : v0 + (v1 - v0) * (sec - t0) / (t1 - t0)
  }
  return rows.at(-1)![1]
}

export const withMeterValues = (p: PaperRec, values: Record<string, number>, goals: Goal[], day: string): PaperRec => ({
  ...p,
  metrics: { ...p.metrics, ...values },
  goals: [...p.goals.filter(g => !goals.some(n => n.slug === g.slug)), ...goals],
  history: { ...p.history, [day]: { ...p.history[day], ...values } }
})

export const describeMeter = (m: Meter): string =>
  m.source === 'github' ? `github ${m.repo}${m.path ? ` (${m.path})` : ''}` : `beeminder ${m.goal}`

// meters where going up is progress
const UP = new Set(['pages', 'words', 'sections.filled', 'citations', 'figures'])
const STREAK_MILESTONES = [3, 7, 14, 30]

const progressed = (a: Record<string, number> | undefined, b: Record<string, number>): boolean => {
  if ((b.commits ?? 0) > 0 || (b['github.commits'] ?? 0) > 0) return true
  if (!a) return false
  return Object.entries(b).some(([k, v]) => a[k] !== undefined && (UP.has(k) ? v > a[k] : DOWN.has(k) && !k.startsWith('build.') && v < a[k]))
}

const prevDay = (day: string): string => new Date(Date.parse(`${day}T12:00:00Z`) - DAY_MS).toISOString().slice(0, 10)

// consecutive days with progress, up to today or yesterday
export const progressStreak = (p: PaperRec, today: string): number => {
  const days = Object.keys(p.history).sort()
  let day = p.history[today] && progressed(p.history[days[days.indexOf(today) - 1] ?? ''], p.history[today]) ? today : prevDay(today)
  let n = 0
  while (p.history[day]) {
    const i = days.indexOf(day)
    if (!progressed(i > 0 ? p.history[days[i - 1]!] : undefined, p.history[day]!)) break
    n++
    const before = prevDay(day)
    if (i > 0 && days[i - 1] !== before) break
    day = before
  }
  return n
}

// weekly recap lines for papers reminded in a room
export const paperRecap = (papers: PaperRec[], since: number, now: number, tz: string): string | undefined => {
  const from = dayKey(since, tz)
  const lines = papers.filter(p => p.status === 'active').map(p => {
    const days = Object.keys(p.history).sort()
    const base = p.history[days.find(d => d >= from) ?? ''] ?? {}
    const changes = ['pages', 'sections.filled', 'words', 'todos', 'agda.sorry'].flatMap(m => {
      const a = base[m]
      const b = p.metrics[m]
      return a !== undefined && b !== undefined && a !== b ? [`${labelOf(m)} ${num(a)} → ${num(b)}`] : []
    })
    const dl = deadlineOf(p)
    const streak = progressStreak(p, dayKey(now, tz))
    return `${header(p)}: ${changes.join(', ') || 'no change'}${dl !== undefined && dl > now ? `, ${countdown(dl, now)} to go` : ''}${streak >= 3 ? ` 🔥 ${streak}-day streak` : ''}`
  })
  return lines.length ? `📄 Papers this week:\n${lines.map(l => `  ${l}`).join('\n')}` : undefined
}

export interface FocusLog { minutes: number, task?: string, tocks?: number }

// focus minutes and tocks on tasks naming the paper
export const focusFor = (p: PaperRec, entries: FocusLog[]): { minutes: number, tocks: number } => {
  const words = [...new Set([p.id, ...(p.keywords ?? [])])].map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const re = new RegExp(`\\b(${words.join('|')})\\b`, 'i')
  const mine = entries.filter(e => e.task && re.test(e.task))
  return { minutes: mine.reduce((n, e) => n + e.minutes, 0), tocks: mine.reduce((n, e) => n + (e.tocks ?? 0), 0) }
}

export const sign = (secret: string, ts: string, payload: string): string =>
  createHmac('sha256', secret).update(`${ts}.${payload}`).digest('hex')

export const verify = (secret: string, ts: string, payload: string, signature: string, now = Date.now()): boolean => {
  const t = Number(ts)
  if (!Number.isFinite(t) || Math.abs(now / 1000 - t) > MAX_SKEW_S) return false
  const want = Buffer.from(sign(secret, ts, payload), 'hex')
  const got = Buffer.from(signature.replace(/^sha256=/, ''), 'hex')
  return want.length === got.length && timingSafeEqual(want, got)
}

// snapshot fields from paperminder
interface Snapshot {
  id?: unknown
  title?: unknown
  venue?: { name?: unknown, url?: unknown }
  dates?: Record<string, unknown>
  page_limit?: unknown
  status?: unknown
  metrics?: Record<string, unknown>
  deltas?: Record<string, unknown>
  goals?: { slug?: unknown, metric?: unknown, road?: unknown, target?: unknown }[]
  sections?: { title?: unknown, words?: unknown, todos?: unknown, filled?: unknown }[] | null
  milestones?: unknown[]
  keywords?: unknown[]
  day?: unknown
  updated?: unknown
}

const numbers = (o: Record<string, unknown> | undefined): Record<string, number> =>
  Object.fromEntries(Object.entries(o ?? {}).filter(([k, v]) => typeof v === 'number' && Number.isFinite(v) && k.length <= 40)) as Record<string, number>

const str = (v: unknown, max = 200): string | undefined => typeof v === 'string' && v ? v.slice(0, max) : undefined

export const fromSnapshot = (s: Snapshot, prev: PaperRec | undefined, now = Date.now()): PaperRec | undefined => {
  const id = str(s.id, 32)
  if (!id || !ID_RE.test(id)) return undefined
  const dates: Record<string, number> = {}
  for (const [k, v] of Object.entries(s.dates ?? {})) {
    const at = typeof v === 'string' ? Date.parse(v) : NaN
    if (Number.isFinite(at)) dates[k.slice(0, 20)] = at
  }
  const metrics = numbers(s.metrics)
  for (const k of meterKeys(prev)) if (metrics[k] === undefined && prev?.metrics[k] !== undefined) metrics[k] = prev.metrics[k]
  const day = str(s.day, 10) ?? new Date(now).toISOString().slice(0, 10)
  const history = { ...prev?.history, [day]: metrics }
  for (const d of Object.keys(history).sort().slice(0, -MAX_HISTORY_DAYS)) delete history[d]
  const status = s.status === 'submitted' || s.status === 'archived' ? s.status : 'active'
  return {
    id,
    title: str(s.title) ?? prev?.title ?? id,
    venue: str(s.venue?.name, 60),
    url: str(s.venue?.url),
    dates: { ...prev?.dates, ...dates },
    pageLimit: typeof s.page_limit === 'number' ? s.page_limit : prev?.pageLimit,
    status,
    source: 'metered',
    by: prev?.by,
    metrics,
    deltas: numbers(s.deltas),
    targets: prev?.targets ?? {},
    goals: (() => {
      const fresh: Goal[] = (s.goals ?? []).flatMap(g => typeof g.slug === 'string' && typeof g.metric === 'string'
        ? [{ slug: g.slug, metric: g.metric, road: typeof g.road === 'number' ? g.road : undefined, target: typeof g.target === 'number' ? g.target : undefined }]
        : [])
      const kept = (prev?.goals ?? []).filter(g => meterKeys(prev).includes(g.metric) && !fresh.some(f => f.slug === g.slug))
      return [...fresh, ...kept]
    })(),
    meters: prev?.meters,
    keywords: Array.isArray(s.keywords) ? s.keywords.flatMap(k => str(k, 40) ?? []).slice(0, 10) : prev?.keywords,
    sections: Array.isArray(s.sections)
      ? s.sections.slice(0, 40).map(x => ({ title: str(x.title, 80) ?? '?', words: Number(x.words) || 0, todos: Number(x.todos) || 0, filled: x.filled === true }))
      : prev?.sections,
    milestones: Array.isArray(s.milestones) ? s.milestones.flatMap(m => str(m, 120) ?? []).slice(0, 5) : prev?.milestones,
    history,
    updated: typeof s.updated === 'number' ? s.updated * 1000 : now
  }
}

// news worth a post when a snapshot lands
export const celebrations = (prev: PaperRec | undefined, next: PaperRec): string[] => {
  if (!prev) return []
  const out: string[] = []
  if (prev.status === 'active' && next.status === 'submitted') out.push(`🎉 ${header(next)} is submitted! Well done.`)
  for (const m of Object.keys(next.metrics)) {
    const t = targetFor(next, m)
    const a = prev.metrics[m]
    const b = next.metrics[m]!
    if (t === undefined || a === undefined || m === 'sections.filled') continue
    if (DOWN.has(m) ? a > t && b <= t : a < t && b >= t) out.push(`📈 ${header(next)} reached its ${labelOf(m)} target of ${num(t)}!`)
  }
  const total = next.metrics['sections.total'] ?? 0
  if (total > 0 && next.metrics['sections.filled'] === total && prev.metrics['sections.filled'] !== total) out.push(`✍️ Every section of ${header(next)} has a draft!`)
  if (prev.metrics['build.ok'] === 1 && next.metrics['build.ok'] === 0) out.push(`⚠️ ${header(next)} stopped building.`)
  const today = Object.keys(next.history).sort().at(-1)
  if (today) {
    const a = progressStreak(prev, today)
    const b = progressStreak(next, today)
    if (b > a && STREAK_MILESTONES.includes(b)) out.push(`🔥 ${header(next)} is on a ${b}-day progress streak!`)
  }
  return out
}

export default async (robot: Robot) => {
  const read = (): Record<string, PaperRec> => (robot.brain.get(KEY) as Record<string, PaperRec> | null) ?? {}
  const write = (papers: Record<string, PaperRec>) => robot.brain.set(KEY, papers)
  const get = (id: string): PaperRec | undefined => read()[id.toLowerCase()]
  const put = (p: PaperRec) => write({ ...read(), [p.id]: p })

  const roomsFor = (id: string): string[] => [...new Set(reminders.list().filter(j => j.data.paper === id && !j.data.evening).map(j => j.data.room))]

  const reminders = scheduler<Remind>(robot, 'paper', async job => {
    const p = get(job.data.paper)
    const now = Date.now()
    const dl = p && deadlineOf(p)
    if (!p || p.status !== 'active' || (dl !== undefined && dl <= now)) {
      if (!job.data.evening) reminders.remove(job.id)
      if (p?.status === 'active' && dl !== undefined) await postToRoom(robot, job.data.room, `📌 ${header(p)}'s deadline has passed. \`${robot.name} paper done ${p.id}\` marks it submitted. Reminders are off.`, 'papers')
      return
    }
    const focus = focusFor(p, eventsSince<FocusLog & LogEntry>(robot, 'focus', now - DAY_MS, { space: spaceOf(robot, job.data.room) }))
    const focusLine = focus.minutes ? `\n🎯 ${formatDuration(focus.minutes * 60_000)} of focus on it in the last day${focus.tocks ? ` (${num(focus.tocks)} tocks)` : ''}` : ''
    await postToRoom(robot, job.data.room, renderDaily(p, now, job.data.evening) + focusLine, 'papers')
    // a second post in the last week
    if (!job.data.evening && dl !== undefined && dl - now <= LAST_WEEK_MS) {
      const z = zonedParts(now, job.tz)
      const at = fromZoned(z.year, z.month, z.day, EVENING.hour, EVENING.minute, job.tz)
      if (at > now && at < dl) reminders.add({ id: `${job.id}:evening`, at, tz: job.tz, data: { ...job.data, evening: true } })
    }
  })

  const staffOnly = async (res: Response): Promise<boolean> => {
    if (canManage(res, 'channel')) return true
    await res.send(MANAGE_ONLY.channel)
    return false
  }

  const find = async (res: Response, id: string): Promise<PaperRec | undefined> => {
    const p = get(id)
    if (!p) await res.send(`I'm not tracking a paper called \`${id}\`. \`${robot.name} papers\` lists them.`)
    return p
  }

  robot.respond(/(?:papers|paper list)$/i, { id: 'papers.list' }, async res => {
    const now = Date.now()
    const papers = Object.values(read()).filter(p => p.status !== 'archived')
      .sort((a, b) => (deadlineOf(a) ?? Infinity) - (deadlineOf(b) ?? Infinity))
    if (!papers.length) {
      await res.send(`No papers yet. \`${robot.name} paper add <id> "<title>" due <when>\` adds one, or point paperminder at me.`)
      return
    }
    await res.send(papers.map(p => {
      const dl = deadlineOf(p)
      const pages = p.metrics.pages !== undefined ? ` · ${num(p.metrics.pages)}${p.pageLimit ? `/${p.pageLimit}` : ''}pp` : ''
      return `\`${p.id}\` ${header(p)}${p.status !== 'active' ? ` · ${p.status}` : dl !== undefined ? ` · ${countdown(dl, now)}` : ''}${pages}`
    }).join('\n'))
  })

  robot.respond(/paper (?:add|track) (\S+) "([^"]{1,200})" due (.+)$/i, { id: 'papers.add' }, async res => {
    if (!await staffOnly(res)) return
    const id = required(res.match, 1).toLowerCase()
    if (!ID_RE.test(id) || RESERVED.has(id)) {
      await res.send('Pick a short id of letters, digits, - or _, e.g. `lics-inc`.')
      return
    }
    if (get(id)) {
      await res.send(`\`${id}\` is already tracked.`)
      return
    }
    if (Object.keys(read()).length >= MAX_PAPERS) {
      await res.send(`I'm already tracking ${MAX_PAPERS} papers. Remove some first.`)
      return
    }
    const tz = userTz(robot, res.message.user.id)
    const when = parseWhen(required(res.match, 3), tz, Date.now(), { defaultClock: END_OF_DAY })
    if (!when || when.repeat) {
      await res.send('I couldn\'t tell when that\'s due. Try "jan 21", "2027-01-21 23:59" or "friday at 5pm".')
      return
    }
    const title = required(res.match, 2)
    put({ id, title, dates: { paper: when.at }, status: 'active', source: 'manual', by: res.message.user.id, metrics: {}, deltas: {}, targets: {}, goals: [], history: {} })
    await res.send(`📄 Tracking **${title}** as \`${id}\`, due ${formatWhen(when.at, tz)}${tzNote(tz)}. \`${robot.name} paper remind ${id}\` posts daily progress here.`)
  })

  robot.respond(/paper date (\S+) (\S+) (.+)$/i, { id: 'papers.date' }, async res => {
    if (!await staffOnly(res)) return
    const p = await find(res, required(res.match, 1))
    if (!p) return
    const name = required(res.match, 2).toLowerCase().slice(0, 20)
    const tz = userTz(robot, res.message.user.id)
    const when = parseWhen(required(res.match, 3), tz, Date.now(), { defaultClock: END_OF_DAY })
    if (!when || when.repeat) {
      await res.send('I couldn\'t tell when that is.')
      return
    }
    put({ ...p, dates: { ...p.dates, [name]: when.at } })
    await res.send(`📅 ${header(p)}: ${name} ${formatWhen(when.at, tz)}${tzNote(tz)}.`)
  })

  robot.respond(/paper target (\S+) (\S+) (-?\d+(?:\.\d+)?)$/i, { id: 'papers.target' }, async res => {
    if (!await staffOnly(res)) return
    const p = await find(res, required(res.match, 1))
    if (!p) return
    const m = required(res.match, 2).toLowerCase().slice(0, 40)
    put({ ...p, targets: { ...p.targets, [m]: Number(required(res.match, 3)) } })
    await res.send(`🎯 ${header(p)}: ${labelOf(m)} target ${required(res.match, 3)}.`)
  })

  robot.respond(/paper log (\S+) (\S+) (-?\d+(?:\.\d+)?)$/i, { id: 'papers.log' }, async res => {
    const p = await find(res, required(res.match, 1))
    if (!p) return
    if (p.by !== res.message.user.id && !canManage(res, 'channel')) {
      await res.send(MANAGE_ONLY.channel)
      return
    }
    const m = required(res.match, 2).toLowerCase().slice(0, 40)
    const v = Number(required(res.match, 3))
    const day = dayKey(Date.now(), userTz(robot, res.message.user.id))
    const before = p.metrics[m]
    const next: PaperRec = { ...p, metrics: { ...p.metrics, [m]: v }, deltas: { ...p.deltas, [m]: before !== undefined ? v - before : 0 }, history: { ...p.history, [day]: { ...p.history[day], [m]: v } } }
    put(next)
    await res.send(meterLine(next, m, true))
    for (const line of celebrations(p, next)) await res.send(line)
  })

  robot.respond(/paper remind (\S+) off$/i, { id: 'papers.remindOff' }, async res => {
    if (!await staffOnly(res)) return
    const id = required(res.match, 1).toLowerCase()
    const jobs = reminders.list().filter(j => j.data.paper === id && j.data.room === res.message.room)
    for (const j of jobs) reminders.remove(j.id)
    await res.send(jobs.length ? `Reminders for \`${id}\` are off here.` : `No reminders for \`${id}\` here.`)
  })

  robot.respond(/paper remind (\S+)(?: (?:at|@) (.+?))?(?: here)?$/i, { id: 'papers.remind' }, async res => {
    if (!await staffOnly(res)) return
    const p = await find(res, required(res.match, 1))
    if (!p) return
    const clock = parseClock(res.match[2] ?? '9am')
    if (!clock) {
      await res.send('I couldn\'t read that time. Try "9am" or "08:30".')
      return
    }
    const tz = userTz(robot, res.message.user.id)
    const room = res.message.room
    const repeat = { kind: 'weekly' as const, days: ALL_DAYS, hour: clock.hour, minute: clock.minute }
    const now = Date.now()
    const z = zonedParts(now, tz)
    let at = fromZoned(z.year, z.month, z.day, clock.hour, clock.minute, tz)
    if (at <= now) at += DAY_MS
    for (const j of reminders.list().filter(j => j.data.paper === p.id && j.data.room === room)) reminders.remove(j.id)
    reminders.add({ id: `${p.id}:${room}`, at, tz, repeat, data: { paper: p.id, room } })
    await res.send(`⏰ Daily progress for ${header(p)} here at ${res.match[2] ?? '9am'}${tzNote(tz)} until the deadline, twice a day in the last week.`)
  })

  robot.respond(/paper (?:done|submitted) (\S+)$/i, { id: 'papers.done' }, async res => {
    if (!await staffOnly(res)) return
    const p = await find(res, required(res.match, 1))
    if (!p) return
    put({ ...p, status: 'submitted' })
    for (const j of reminders.list().filter(j => j.data.paper === p.id)) reminders.remove(j.id)
    await res.send(`🎉 ${header(p)} is submitted! Well done. Reminders are off.`)
  })

  robot.respond(/paper (?:remove|delete|untrack) (\S+)$/i, { id: 'papers.remove' }, async res => {
    if (!await staffOnly(res)) return
    const p = await find(res, required(res.match, 1))
    if (!p) return
    const papers = read()
    delete papers[p.id]
    write(papers)
    for (const j of reminders.list().filter(j => j.data.paper === p.id)) reminders.remove(j.id)
    await res.send(`Stopped tracking ${header(p)}.${p.source === 'metered' ? ' paperminder will add it back on its next snapshot unless you archive it there.' : ''}`)
  })

  robot.respond(/paper stats (\S+)(?: (\d{1,3})d?)?$/i, { id: 'papers.stats' }, async res => {
    const p = await find(res, required(res.match, 1))
    if (!p) return
    await res.send(renderStats(p, Number(res.match[2] ?? 14), Date.now(), userTz(robot, res.message.user.id)))
  })

  robot.respond(/paper (\S+)$/i, { id: 'papers.show' }, async res => {
    const id = required(res.match, 1).toLowerCase()
    if (id === 'list' || id === 'help') return
    if (RESERVED.has(id)) {
      const ids = Object.values(read()).filter(q => q.status !== 'archived').map(q => `\`${q.id}\``).join(', ')
      await res.send(`\`${robot.name} paper ${id}\` needs a paper id${ids ? `: ${ids}` : ''}. \`${robot.name} help paper\` lists the commands.`)
      return
    }
    const p = await find(res, id)
    if (p) await res.send(renderPaper(p))
  })

  const gh = githubClient(process.env.GITHUB_TOKEN || undefined)

  const refresh = async (id: string) => {
    const p = get(id)
    if (!p?.meters?.length) return
    const tz = defaultTz()
    const now = Date.now()
    const z = zonedParts(now, tz)
    const since = new Date(fromZoned(z.year, z.month, z.day, 0, 0, tz)).toISOString()
    const values: Record<string, number> = {}
    const goals: Goal[] = []
    for (const m of p.meters) {
      try {
        if (m.source === 'github') {
          const q = new URLSearchParams({ since, per_page: '100', ...(m.path ? { path: m.path } : {}) })
          const commits = await gh.get<unknown[]>(`/repos/${m.repo}/commits?${q}`)
          if (commits.body) values[p.source === 'manual' ? 'commits' : 'github.commits'] = commits.body.length
          const runs = await gh.get<{ workflow_runs?: { conclusion?: string | null }[] }>(`/repos/${m.repo}/actions/runs?per_page=1`)
          const run = runs.body?.workflow_runs?.[0]
          if (run) values['github.ci'] = run.conclusion === 'success' ? 1 : run.conclusion === 'failure' ? 0 : -1
        } else {
          const token = openToken(robot.brain.get(`bee:token:${m.user}`))
          if (!token) continue
          const client = beeminderClient(token)
          const user = (robot.brain.get(`bee:user:${m.user}`) as string | null) ?? (await client.me()).body?.username
          if (!user) continue
          const g = (await client.goals(user)).body?.find(x => x.slug === m.goal)
          if (!g) continue
          const metric = `bee.${g.slug}`
          if (typeof g.curval === 'number') values[metric] = g.curval
          goals.push({ slug: g.slug, metric, road: roadAt(g.fullroad, now / 1000), target: g.goalval ?? undefined, safebuf: g.safebuf })
        }
      } catch (error) {
        robot.logger.warn(`paper ${id}: ${m.source} meter failed: ${String(error)}`)
      }
    }
    const fresh = get(id)
    if (!fresh) return
    const next = withMeterValues(fresh, values, goals, dayKey(now, tz))
    put(next)
    for (const line of celebrations(fresh, next)) for (const room of roomsFor(id)) await postToRoom(robot, room, line, 'papers')
  }

  const poller = scheduler<{ kind: 'meters' }>(robot, 'paper-meters', async () => {
    for (const p of Object.values(read())) if (p.status === 'active' && p.meters?.length) await refresh(p.id)
  })
  const ensurePoll = () => {
    if (!poller.get('meters')) poller.add({ id: 'meters', at: Date.now() + POLL_MS, tz: defaultTz(), repeat: { kind: 'interval', everyMs: POLL_MS }, data: { kind: 'meters' } })
  }

  const addMeter = async (res: Response, p: PaperRec, meter: Meter) => {
    const meters = p.meters ?? []
    if (meters.length >= MAX_METERS) {
      await res.send(`\`${p.id}\` already has ${MAX_METERS} meters. \`${robot.name} paper unmeter ${p.id} <n>\` removes one.`)
      return
    }
    if (meters.some(m => describeMeter(m) === describeMeter(meter))) {
      await res.send(`\`${p.id}\` already has that meter.`)
      return
    }
    put({ ...p, meters: [...meters, meter] })
    ensurePoll()
    await refresh(p.id)
    await res.send(`📏 ${header(p)} now follows ${describeMeter(meter)}, refreshed hourly.\n${renderPaper(get(p.id)!)}`)
  }

  robot.respond(/paper meter (\S+) github (\S+)(?: (\S+))?$/i, { id: 'papers.meterGithub' }, async res => {
    if (!await staffOnly(res)) return
    const p = await find(res, required(res.match, 1))
    if (!p) return
    const repo = parseRepo(required(res.match, 2))
    if (!repo) {
      await res.send('That doesn\'t look like a repo. Try `owner/repo` or a github.com link.')
      return
    }
    const path = res.match[3]?.replace(/^\/+|\/+$/g, '').slice(0, 100)
    await addMeter(res, p, { source: 'github', repo, ...(path ? { path } : {}) })
  })

  robot.respond(/paper meter (\S+) (?:bee|beeminder) ([\w-]{1,60})$/i, { id: 'papers.meterBee' }, async res => {
    if (!await staffOnly(res)) return
    const p = await find(res, required(res.match, 1))
    if (!p) return
    const user = res.message.user.id
    if (!openToken(robot.brain.get(`bee:token:${user}`))) {
      await res.send(`Link your Beeminder account first: DM me \`${robot.name} bee link <token>\`.`)
      return
    }
    await addMeter(res, p, { source: 'beeminder', goal: required(res.match, 2), user })
  })

  robot.respond(/paper meters (\S+)$/i, { id: 'papers.meters' }, async res => {
    const p = await find(res, required(res.match, 1))
    if (!p) return
    const meters = p.meters ?? []
    await res.send(meters.length
      ? meters.map((m, i) => `${i + 1}. ${describeMeter(m)}`).join('\n')
      : `No meters on \`${p.id}\`. \`${robot.name} paper meter ${p.id} github <owner/repo>\` adds one.`)
  })

  robot.respond(/paper unmeter (\S+) #?(\d+)$/i, { id: 'papers.unmeter' }, async res => {
    if (!await staffOnly(res)) return
    const p = await find(res, required(res.match, 1))
    if (!p) return
    const n = Number(required(res.match, 2))
    const meter = p.meters?.[n - 1]
    if (!meter) {
      await res.send(`There's no meter ${n} on \`${p.id}\`.`)
      return
    }
    const keys = meterKeys({ ...p, meters: [meter] })
    put({
      ...p,
      meters: p.meters!.filter((_, i) => i !== n - 1),
      metrics: Object.fromEntries(Object.entries(p.metrics).filter(([k]) => !keys.includes(k))),
      goals: p.goals.filter(g => !keys.includes(g.metric))
    })
    await res.send(`Removed ${describeMeter(meter)} from \`${p.id}\`.`)
  })

  // paperminder snapshots, signed over "<ts>.<payload>"
  robot.router.post('/paperminder/snapshot', async (req: { body?: { payload?: unknown }, headers: Record<string, string | string[] | undefined> }, res: { status(c: number): { json(b: unknown): void } }) => {
    const secret = process.env.PAPERMINDER_SECRET
    if (!secret) return res.status(503).json({ error: 'snapshots are off' })
    const header1 = (name: string): string => { const h = req.headers[name]; return (Array.isArray(h) ? h[0] : h) ?? '' }
    const ts = header1('x-paperminder-timestamp')
    const payload = req.body?.payload
    if (typeof payload !== 'string' || !verify(secret, ts, payload, header1('x-paperminder-signature'))) return res.status(401).json({ error: 'bad signature' })
    const last = Number(robot.brain.get(LAST_TS_KEY) ?? 0)
    if (Number(ts) < last) return res.status(409).json({ error: 'stale' })
    robot.brain.set(LAST_TS_KEY, Number(ts))
    let snaps: Snapshot[]
    try {
      const parsed = JSON.parse(payload) as { papers?: unknown }
      snaps = Array.isArray(parsed.papers) ? parsed.papers as Snapshot[] : []
    } catch {
      return res.status(400).json({ error: 'bad json' })
    }
    const papers = read()
    const news: [string, string][] = []
    let n = 0
    for (const s of snaps.slice(0, MAX_PAPERS)) {
      const prev = typeof s.id === 'string' ? papers[s.id] : undefined
      const next = fromSnapshot(s, prev)
      if (!next) continue
      papers[next.id] = next
      n++
      for (const line of celebrations(prev, next)) news.push([next.id, line])
    }
    write(papers)
    for (const [id, line] of news) {
      for (const room of roomsFor(id)) await postToRoom(robot, room, line, 'papers')
      if (line.startsWith('🎉')) for (const j of reminders.list().filter(j => j.data.paper === id)) reminders.remove(j.id)
    }
    res.status(200).json({ ok: true, papers: n })
  })
}
