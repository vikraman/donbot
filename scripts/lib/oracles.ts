import type { Robot } from 'hubot'

import { DERAIL_WAIT_MS } from './beeminder.ts'
import type { DerailEntry } from './beeminder.ts'
import { eventsSince } from './eventLog.ts'
import type { LogEntry, LogKind } from './eventLog.ts'
import { githubClient } from './github.ts'
import type { Market } from './market.ts'
import { plain } from './markdown.ts'
import { findUser } from './mention.ts'
import { membersOf, type SpaceId } from './spaces.ts'

export type Verdict = 'yes' | 'no' | undefined

export interface OracleContext {
  space: SpaceId
  room: string
  now: number
  closesAt: number
}

export interface OracleSpec {
  kind: string
  // the whole text after "market", minus any "closes <when>"
  pattern: RegExp
  // params and the question, or why not
  create: (robot: Robot, match: RegExpMatchArray, ctx: OracleContext) => Promise<{ params: Record<string, string | number>, question: string } | string>
  check: (robot: Robot, market: Market, now: number) => Promise<Verdict>
}

interface FocusEntry extends LogEntry { minutes: number }

// the event log keeps 60 days
export const MAX_ORACLE_MS = 30 * 24 * 60 * 60 * 1000

// a name, never a ping
const nameOf = (user: { id: string, name?: string }): string => user.name && !user.name.startsWith('<@') ? plain(user.name) : 'someone'

// the market's guild, or one room of it
const inWindow = <T extends LogEntry>(robot: Robot, kind: LogKind, market: Market, room?: string): T[] =>
  eventsSince<T>(robot, kind, market.createdAt, { space: market.space, room }).filter(e => e.ts <= market.closesAt)

// the subject's own events, in the guild or their dms
const subjectEvents = <T extends LogEntry>(robot: Robot, kind: LogKind, market: Market, userId: unknown): T[] =>
  [...inWindow<T>(robot, kind, market), ...eventsSince<T>(robot, kind, market.createdAt, { space: `dm:${String(userId)}` }).filter(e => e.ts <= market.closesAt)]
    .filter(e => e.userId === userId)

// counts up to a target: yes once reached, no once closed short of it
const threshold = (reached: boolean, market: Market, now: number): Verdict =>
  reached ? 'yes' : now >= market.closesAt ? 'no' : undefined

interface Snap { at?: number, derailFor?: number }

// a member's linked beeminder username
const beeOwner = (robot: Robot, space: SpaceId, who: string): { id: string, name?: string } | undefined => {
  const lower = who.replace(/^@/, '').toLowerCase()
  const found = Object.entries(membersOf(robot, space)).find(([id]) => robot.brain.get<string>(`bee:user:${id}`)?.toLowerCase() === lower)
  return found && { id: found[0], name: found[1].name }
}

const bee: OracleSpec = {
  kind: 'bee',
  pattern: /^bee\s+(<@!?\d+>|@?[\w.-]+)\s+([\w-]+)$/i,
  create: async (robot, match, ctx) => {
    const found = findUser(robot, ctx.space, match[1]!)
    const user = typeof found === 'string' ? beeOwner(robot, ctx.space, match[1]!) ?? found : found
    if (typeof user === 'string') return user
    const slug = match[2]!.toLowerCase()
    if (!robot.brain.get(`bee:token:${user.id}`)) return `${nameOf(user)} hasn't linked Beeminder.`
    const snaps = robot.brain.get<Record<string, Snap>>(`bee:snap:${user.id}`) ?? {}
    if (!snaps[slug]) return `I'm not watching ${nameOf(user)}'s *${slug}*. They need to \`bee subscribe ${slug}\` somewhere first.`
    return { params: { userId: user.id, slug }, question: `Will ${nameOf(user)} stay on track on *${slug}*?` }
  },
  check: async (robot, market, now) => {
    const { userId, slug } = market.oracle!.params
    const derailed = eventsSince<DerailEntry>(robot, 'beeminder', market.createdAt - DERAIL_WAIT_MS)
      .some(e => e.userId === userId && e.slug === slug && e.deadline >= market.createdAt && e.deadline <= market.closesAt)
    if (derailed) return 'no'
    if (now < market.closesAt) return undefined
    // safe once a poll after the close found no derail still being confirmed
    const snap = (robot.brain.get<Record<string, Snap>>(`bee:snap:${userId}`) ?? {})[slug as string]
    if (!snap?.at || snap.at < market.closesAt) return undefined
    if (snap.derailFor !== undefined && snap.derailFor <= market.closesAt && now - snap.derailFor < DERAIL_WAIT_MS) return undefined
    return 'yes'
  }
}

interface PullRequest { title: string, state: string, merged_at: string | null }

const fetchPull = async (repo: string, n: number | string): Promise<{ status: number, body?: PullRequest }> =>
  githubClient(process.env.GITHUB_TOKEN || undefined).get<PullRequest>(`/repos/${repo}/pulls/${n}`)

const pr: OracleSpec = {
  kind: 'pr',
  pattern: /^pr\s+(?:https:\/\/github\.com\/)?([\w.-]+\/[\w.-]+)(?:#|\/pull\/)(\d+)$/i,
  create: async (_robot, match) => {
    const repo = match[1]!
    const n = Number(match[2])
    const res = await fetchPull(repo, n)
    if (!res.body) return res.status === 404 ? `I can't find ${repo}#${n}.` : `GitHub said ${res.status} for ${repo}#${n}. Try again later.`
    if (res.body.state !== 'open') return `${repo}#${n} is already ${res.body.merged_at ? 'merged' : 'closed'}.`
    const title = res.body.title.length > 60 ? `${res.body.title.slice(0, 59)}…` : res.body.title
    return { params: { repo, n }, question: `Will ${repo}#${n} merge? (${title})` }
  },
  check: async (_robot, market, now) => {
    const { repo, n } = market.oracle!.params
    const res = await fetchPull(String(repo), n!)
    if (!res.body) return undefined
    if (res.body.merged_at) return Date.parse(res.body.merged_at) <= market.closesAt ? 'yes' : 'no'
    if (res.body.state === 'closed') return 'no'
    return now >= market.closesAt ? 'no' : undefined
  }
}

const focus: OracleSpec = {
  kind: 'focus',
  pattern: /^focus\s+(<@!?\d+>|@?[\w.-]+)\s+(\d+(?:\.\d+)?)\s*h(?:ours?|rs?)?$/i,
  create: async (robot, match, ctx) => {
    const user = findUser(robot, ctx.space, match[1]!)
    if (typeof user === 'string') return user
    const hours = Number(match[2])
    if (hours <= 0) return 'Pick a number of hours above zero.'
    return { params: { userId: user.id, hours }, question: `Will ${nameOf(user)} log ${hours}h of focus?` }
  },
  check: async (robot, market, now) => {
    const { userId, hours } = market.oracle!.params
    const minutes = subjectEvents<FocusEntry>(robot, 'focus', market, userId).reduce((sum, e) => sum + e.minutes, 0)
    return threshold(minutes >= Number(hours) * 60, market, now)
  }
}

const wins: OracleSpec = {
  kind: 'wins',
  pattern: /^wins\s+(<@!?\d+>|@?[\w.-]+)\s+(\d+)$/i,
  create: async (robot, match, ctx) => {
    const user = findUser(robot, ctx.space, match[1]!)
    if (typeof user === 'string') return user
    const count = Number(match[2])
    if (count <= 0) return 'Pick a number of wins above zero.'
    return { params: { userId: user.id, count }, question: `Will ${nameOf(user)} log ${count} ${count === 1 ? 'win' : 'wins'}?` }
  },
  check: async (robot, market, now) => {
    const { userId, count } = market.oracle!.params
    const logged = subjectEvents(robot, 'win', market, userId).length
    return threshold(logged >= Number(count), market, now)
  }
}

const standup: OracleSpec = {
  kind: 'standup',
  pattern: /^standup\s+(\d+)$/i,
  create: async (_robot, match) => {
    const count = Number(match[1])
    if (count <= 0) return 'Pick a number of people above zero.'
    return { params: { count }, question: `Will ${count} ${count === 1 ? 'person' : 'people'} check in at standup here?` }
  },
  check: async (robot, market, now) => {
    const people = new Set(inWindow(robot, 'standup', market, market.room).filter(e => e.room === market.room).map(e => e.userId))
    return threshold(people.size >= Number(market.oracle!.params.count), market, now)
  }
}

export const ORACLES: OracleSpec[] = [bee, pr, focus, wins, standup]

export const oracleFor = (kind: string): OracleSpec | undefined => ORACLES.find(o => o.kind === kind)

export const matchOracle = (text: string): { spec: OracleSpec, match: RegExpMatchArray } | undefined => {
  for (const spec of ORACLES) {
    const match = text.match(spec.pattern)
    if (match) return { spec, match }
  }
  return undefined
}
