import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'

import { setupRobot, collect, collectRooms, brainUser } from './helpers/setup.ts'
import type { TestRobot } from './helpers/setup.ts'
import { discordMessage, runDueJobs, withMessage } from './helpers/fakes.ts'

import { bar, celebrations, fromSnapshot, renderDaily, renderPaper, renderStats, sign, spark, verify } from '../scripts/Paper.ts'
import type { PaperRec } from '../scripts/Paper.ts'
import { policyFor } from '../scripts/lib/policy.ts'
import { DAY_MS } from '../scripts/lib/time.ts'

const realFetch = globalThis.fetch
const SECRET = 'test-secret'

const sayer = (robot: TestRobot) => async (id: string, text: string, { room = 'room', staff = false } = {}) => {
  const user = withMessage(brainUser(robot, id, id), discordMessage(room, id, { manageChannels: staff }))
  await robot.adapter.say(user, `@${robot.name} ${text}`, room)
}

const paper = (extra: Partial<PaperRec> = {}): PaperRec => ({
  id: 'inc', title: 'Inception algebras', venue: 'LICS 2027', dates: { paper: Date.now() + 10 * DAY_MS }, pageLimit: 22,
  status: 'active', source: 'metered', metrics: { pages: 6, todos: 40, 'sections.filled': 1, 'sections.total': 7 },
  deltas: { pages: 1, todos: -2 }, targets: {}, goals: [{ slug: 'inc_pages', metric: 'pages', road: 5.5, target: 20 }], history: {},
  updated: Date.now(), ...extra
})

const snap = (extra: Record<string, unknown> = {}) => ({
  id: 'inc', title: 'Inception algebras', venue: { name: 'LICS 2027', url: 'https://example.org/cfp' },
  dates: { abstract: '2027-01-14T23:59:00-12:00', paper: '2099-01-21T23:59:00-12:00' }, page_limit: 22, status: 'active',
  metrics: { pages: 6, todos: 40, 'sections.filled': 1, 'sections.total': 7, 'build.ok': 1 }, deltas: { pages: 1 },
  goals: [{ slug: 'inc_pages', metric: 'pages', road: 5.5, target: 20 }], sections: [{ title: 'Intro', words: 10, todos: 2, filled: false }],
  milestones: [], day: '2026-12-09', updated: Math.floor(Date.now() / 1000), ...extra
})

const postSnap = async (robot: TestRobot, papers: unknown[], { secret = SECRET, ts = String(Math.floor(Date.now() / 1000)) } = {}) => {
  const { port } = robot.server!.address() as AddressInfo
  const payload = JSON.stringify({ papers })
  const res = await realFetch(`http://127.0.0.1:${port}/paperminder/snapshot`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-paperminder-timestamp': ts, 'x-paperminder-signature': `sha256=${sign(secret, ts, payload)}` },
    body: JSON.stringify({ payload })
  })
  return res.status
}

describe('paper helpers', () => {
  it('draws bars and sparklines', () => {
    assert.strictEqual(bar(5, 10), '▓▓▓▓▓░░░░░')
    assert.strictEqual(bar(30, 10), '▓▓▓▓▓▓▓▓▓▓')
    assert.strictEqual(spark([1, 2, 3]), '▁▄█')
    assert.strictEqual(spark([4, 4]), '▁▁')
  })

  it('verifies signatures within the clock skew', () => {
    const now = Date.now()
    const ts = String(Math.floor(now / 1000))
    assert.ok(verify('k', ts, 'p', `sha256=${sign('k', ts, 'p')}`, now))
    assert.ok(!verify('k', ts, 'p', `sha256=${sign('x', ts, 'p')}`, now))
    assert.ok(!verify('k', ts, 'p2', sign('k', ts, 'p'), now))
    assert.ok(!verify('k', ts, 'p', sign('k', ts, 'p'), now + 10 * 60 * 1000))
    assert.ok(!verify('k', 'nope', 'p', 'zz', now))
  })

  it('renders meters with bars, deltas and the road', () => {
    const text = renderPaper(paper())
    assert.match(text, /^📄 \*\*Inception algebras\*\* \(LICS 2027\)/)
    assert.match(text, /`pages {5}` ▓▓▓░░░░░░░ 6\/20 \(\+1\) 🟢 road 5\.5/)
    assert.match(text, /`todos {5}` 40 \(-2\)/)
    assert.match(text, /sections.+1\/7/)
  })

  it('escalates the daily post near the deadline and flags stale snapshots', () => {
    assert.match(renderDaily(paper()), /^☀️/)
    assert.match(renderDaily(paper({ dates: { paper: Date.now() + 3 * DAY_MS } })), /^🔥/)
    assert.match(renderDaily(paper({ dates: { paper: Date.now() + 3600_000 } })), /^🚨[\s\S]*You've got this!/)
    assert.match(renderDaily(paper(), Date.now(), true), /^🌙/)
    assert.match(renderDaily(paper({ updated: Date.now() - 3 * DAY_MS })), /no paperminder snapshot/)
    assert.match(renderDaily(paper({ goals: [{ slug: 'g', metric: 'pages', road: 8 }] })), /🔴 2 behind the road/)
  })

  it('reads snapshots and keeps history per day', () => {
    const a = fromSnapshot(snap(), undefined)!
    assert.strictEqual(a.dates.paper, Date.parse('2099-01-21T23:59:00-12:00'))
    assert.deepStrictEqual(a.history['2026-12-09'], a.metrics)
    const b = fromSnapshot(snap({ day: '2026-12-10', metrics: { pages: 7, evil: 'x' } }), a)!
    assert.deepStrictEqual(Object.keys(b.history), ['2026-12-09', '2026-12-10'])
    assert.deepStrictEqual(b.metrics, { pages: 7 })
    assert.strictEqual(fromSnapshot(snap({ id: '../bad id' }), undefined), undefined)
  })

  it('celebrates targets, full drafts and submission', () => {
    const a = fromSnapshot(snap(), undefined)!
    const b = fromSnapshot(snap({ metrics: { ...a.metrics, pages: 20, 'sections.filled': 7 }, status: 'submitted' }), a)!
    const news = celebrations(a, b)
    assert.ok(news.some(n => n.startsWith('🎉')))
    assert.ok(news.some(n => /pages target of 20/.test(n)))
    assert.ok(news.some(n => /Every section/.test(n)))
  })

  it('projects trends from history', () => {
    const p = paper({ history: { '2026-12-01': { pages: 2, commits: 1 }, '2026-12-05': { pages: 4, commits: 0 }, '2026-12-09': { pages: 6, commits: 3 } } })
    const text = renderStats(p, 30, Date.parse('2026-12-09T12:00:00Z'))
    assert.match(text, /`pages {5}` ▁▄█ 2 → 6 \(\+4\), on pace for/)
    assert.match(text, /commits on 2 of 3 days/)
    assert.match(renderStats(paper(), 14), /Not enough history/)
  })
})

describe('Paper', () => {
  const state = setupRobot('Paper.ts', { envVars: ['PAPERMINDER_SECRET'] })
  beforeEach(() => {
    process.env.PAPERMINDER_SECRET = SECRET
    policyFor(state.robot).update(d => { d.guilds.g1 = { mode: 'professional', on: [], off: [] } })
  })

  it('tracks a paper by hand', async () => {
    const say = sayer(state.robot)
    const sent = collect(state.robot)
    await say('u1', 'paper add lics "My paper" due in 40 days')
    assert.strictEqual(sent.at(-1), 'Only someone who can manage this channel can do that.')
    await say('u1', 'paper add lics "My paper" due in 40 days', { staff: true })
    assert.match(sent.at(-1)!, /Tracking \*\*My paper\*\* as `lics`/)
    await say('u1', 'paper add lics "Again" due in 40 days', { staff: true })
    assert.match(sent.at(-1)!, /already tracked/)
    await say('u1', 'paper date lics abstract in 30 days', { staff: true })
    await say('u1', 'paper target lics pages 20', { staff: true })
    await say('u1', 'paper log lics pages 4')
    assert.match(sent.at(-1)!, /pages.+▓▓░░░░░░░░ 4\/20/)
    await say('u2', 'paper log lics pages 9')
    assert.strictEqual(sent.at(-1), 'Only someone who can manage this channel can do that.')
    await say('u2', 'paper lics')
    assert.match(sent.at(-1)!, /abstract in \d+d · paper in \d+d/)
    await say('u2', 'papers')
    assert.match(sent.at(-1)!, /^`lics` \*\*My paper\*\* · \d+d · 4pp/)
    await say('u2', 'paper nope')
    assert.match(sent.at(-1)!, /not tracking a paper called `nope`/)
    await say('u1', 'paper done lics', { staff: true })
    assert.match(sent.at(-1)!, /submitted/)
    await say('u1', 'paper remove lics', { staff: true })
    await say('u2', 'papers')
    assert.match(sent.at(-1)!, /^No papers yet/)
  })

  it('posts daily reminders, then stops after submission', async () => {
    const { robot } = state
    const say = sayer(robot)
    await say('u1', 'paper add lics "My paper" due in 3 days', { staff: true })
    await say('u1', 'paper remind lics at 9am', { staff: true })
    const sent = collectRooms(robot)
    await runDueJobs(robot, 'paper')
    assert.strictEqual(sent.at(-1)!.room, 'room')
    assert.match(sent.at(-1)!.text, /^🔥 \*\*My paper\*\*: paper in/)
    await say('u1', 'paper done lics', { staff: true })
    assert.deepStrictEqual(robot.brain.get('schedule:paper'), [])
  })

  it('takes signed snapshots and celebrates in reminder rooms', async () => {
    const { robot } = state
    assert.strictEqual(await postSnap(robot, [snap()], { secret: 'wrong' }), 401)
    assert.strictEqual(await postSnap(robot, [snap()]), 200)
    const sent = collect(robot)
    await sayer(robot)('u1', 'paper inc')
    assert.match(sent.at(-1)!, /metered/)
    assert.match(sent.at(-1)!, /to write: Intro/)
    await sayer(robot)('u1', 'paper remind inc', { staff: true })
    const rooms = collectRooms(robot)
    assert.strictEqual(await postSnap(robot, [snap({ metrics: { pages: 20, 'build.ok': 1 } })]), 200)
    assert.ok(rooms.some(r => r.room === 'room' && /pages target of 20/.test(r.text)))
    assert.strictEqual(await postSnap(robot, [snap()], { ts: String(Math.floor(Date.now() / 1000) - 100) }), 409)
  })

  it('turns the endpoint off without a secret', async () => {
    delete process.env.PAPERMINDER_SECRET
    assert.strictEqual(await postSnap(state.robot, [snap()]), 503)
  })
})
