import { beforeEach, describe, it, mock } from 'node:test'
import assert from 'node:assert/strict'

import type { Robot, User } from 'hubot'

import { getAccount, getMarket } from '../scripts/lib/market.ts'
import { setRandomSource } from '../scripts/lib/random.ts'
import { DAY_MS, HOUR_MS, MINUTE_MS } from '../scripts/lib/time.ts'
import { learnMember, storeFor } from '../scripts/lib/spaces.ts'
import { setupRobot, collect, brainUser, inGuild } from './helpers/setup.ts'
import type { TestRobot } from './helpers/setup.ts'

const tick = (ms = 10) => new Promise(resolve => setTimeout(resolve, ms))

// markets live in guild g1
const store = (robot: Robot) => storeFor(robot, 'g:g1')

// in g1, so names resolve there
const member = (robot: Robot, id: string, name: string) => {
  learnMember(robot, 'g:g1', id, name)
  return brainUser(robot, id, name)
}

const say = async (robot: TestRobot, user: User, text: string, room = 'room') => {
  await robot.adapter.say(user, `@Dumbotheelephant ${text}`, room)
  await tick()
}

// run the scheduler as if the clock had moved to `at`
const advance = async (robot: Robot, at: number) => {
  mock.method(Date, 'now', () => at)
  const jobs = robot.brain.get<{ at: number }[]>('schedule:market') ?? []
  robot.brain.set('schedule:market', jobs.map(j => j.at <= at ? { ...j, at: at - 1 } : j))
  robot.brain.emit('connected')
  await tick(30)
}

const check = async (robot: Robot, kind: string) => {
  robot.emit('market:check', kind)
  await tick(30)
}

describe('Market oracles', () => {
  const state = setupRobot(['Market.ts', 'Wins.ts'], { envVars: ['OWNER_USER_ID', 'GITHUB_TOKEN'] })
  beforeEach(() => inGuild(state.robot, 'g1', ['room', 'other-room', 'team', 'other'], 'casual'))

  const users = (robot: Robot) => ({ alice: member(robot, 'u1', 'alice'), bob: member(robot, 'u2', 'bob') })

  it('should settle a wins market early from logged wins', async () => {
    const { robot } = state
    setRandomSource(() => 0)
    const { alice, bob } = users(robot)
    const sent = collect(robot)
    await say(robot, bob, 'market wins alice 2 closes in 3 days')
    assert.match(sent[0]!, /^🔮 \*\*#1\*\* Will alice log 2 wins\?\nSettles itself from the data\.\n`YES 50%` ▅\n`NO {2}50%` ▅\n[^]+ I settle this one myself from the data\./)
    await say(robot, alice, 'bet 40 on yes #1')
    await say(robot, alice, 'win fixed the build')
    assert.equal(getMarket(store(robot), 1)!.status, 'open')
    await say(robot, alice, 'win shipped markets')
    const market = getMarket(store(robot), 1)!
    assert.equal(market.status, 'resolved')
    assert.equal(market.outcome, 0)
    assert.equal(market.resolvedBy, 'oracle')
    assert.match(sent.find(t => t.startsWith('✅'))!, /^✅ Market #1 "Will alice log 2 wins\?" resolved\. And the answer is \*\*YES\*\*/)
  })

  it('should settle no at the close when short of the target', async () => {
    const { robot } = state
    const { bob } = users(robot)
    const start = Date.now()
    await say(robot, bob, 'market focus alice 2h closes in 1 day')
    robot.brain.set('g:g1:log:focus', [
      { ts: start - HOUR_MS, room: 'room', userId: 'u1', minutes: 500 },
      { ts: start + MINUTE_MS, room: 'room', userId: 'u1', minutes: 90 },
      { ts: start + MINUTE_MS, room: 'room', userId: 'u2', minutes: 90 }
    ])
    await check(robot, 'focus')
    assert.equal(getMarket(store(robot), 1)!.status, 'open')
    const sent = collect(robot)
    await advance(robot, start + DAY_MS + MINUTE_MS)
    assert.equal(getMarket(store(robot), 1)!.outcome, 1)
    assert.match(sent[0]!, /resolved.+\*\*NO\*\*/)
    assert.equal(sent.length, 1)
  })

  it('should count distinct standup check-ins in the market room', async () => {
    const { robot } = state
    const { bob } = users(robot)
    const start = Date.now()
    await say(robot, bob, 'market standup 2', 'team')
    robot.brain.set('g:g1:log:standup', [
      { ts: start + 1, room: 'team', userId: 'u1' },
      { ts: start + 2, room: 'team', userId: 'u1' },
      { ts: start + 3, room: 'other', userId: 'u3' }
    ])
    await check(robot, 'standup')
    assert.equal(getMarket(store(robot), 1)!.status, 'open')
    robot.brain.set('g:g1:log:standup', [...robot.brain.get<unknown[]>('g:g1:log:standup')!, { ts: start + 4, room: 'team', userId: 'u2' }])
    await check(robot, 'standup')
    assert.equal(getMarket(store(robot), 1)!.outcome, 0)
  })

  it('should keep the creator from settling or closing an auto market, but not the owner', async () => {
    const { robot } = state
    process.env.OWNER_USER_ID = 'u2'
    const { alice, bob } = users(robot)
    const sent = collect(robot)
    await say(robot, alice, 'market wins bob 3')
    await say(robot, alice, 'resolve #1 yes')
    await say(robot, alice, 'close #1')
    assert.equal(sent[1], 'This one settles itself from the data. Only a server admin can step in.')
    assert.equal(sent[2], 'Markets that settle themselves close on schedule.')
    await say(robot, bob, 'resolve #1 n/a')
    assert.equal(getMarket(store(robot), 1)!.outcome, 'na')
  })

  it('should refuse long or unknown auto markets', async () => {
    const { robot } = state
    const { alice } = users(robot)
    const sent = collect(robot)
    await say(robot, alice, 'market wins alice 3 closes in 40 days')
    await say(robot, alice, 'market wins nobody 3')
    await say(robot, alice, 'market bee alice pushups')
    assert.equal(sent[0], 'Markets that settle themselves can run for at most 30 days.')
    assert.equal(sent[1], "I don't know nobody.")
    assert.equal(sent[2], "alice hasn't linked Beeminder.")
    assert.equal(getMarket(store(robot), 1), undefined)
  })

  it('should let the subject only back themselves', async () => {
    const { robot } = state
    const { alice, bob } = users(robot)
    await say(robot, bob, 'market wins alice 2')
    const sent = collect(robot)
    await say(robot, alice, 'bet 10 on no #1')
    await say(robot, alice, 'bet 10 on yes #1')
    assert.equal(sent[0], '#1 is about you, so you can only bet YES on it. Back yourself!')
    assert.match(sent[1]!, /^Bought /)
  })

  it('should count the subject\'s wins logged in their dms', async () => {
    const { robot } = state
    const { bob } = users(robot)
    const start = Date.now()
    await say(robot, bob, 'market wins alice 1')
    robot.brain.set('dm:u1:log:win', [{ ts: start + 1, userId: 'u1', text: 'quiet win' }])
    robot.emit('market:check', 'wins', 'dm:u1')
    await tick(30)
    assert.equal(getMarket(store(robot), 1)!.outcome, 0)
  })

  it('should leave ordinary questions that start with a keyword alone', async () => {
    const { robot } = state
    const { alice } = users(robot)
    await say(robot, alice, 'market bee movie sequel announced? resolves yes on a studio press release')
    assert.equal(getMarket(store(robot), 1)!.oracle, undefined)
  })

  describe('pull requests', () => {
    const pull = (fields: Record<string, unknown>) => ({ title: 'add markets', state: 'open', merged_at: null, ...fields })

    const fakeGithub = (responses: Record<string, unknown>[]) => {
      const calls: string[] = []
      mock.method(global, 'fetch', async (url: string) => {
        calls.push(url)
        const body = responses.length > 1 ? responses.shift() : responses[0]
        return body ? new Response(JSON.stringify(body), { status: 200 }) : new Response('', { status: 404 })
      })
      return calls
    }

    it('should check the pull request exists and is open', async () => {
      const { robot } = state
      const { alice } = users(robot)
      const sent = collect(robot)
      fakeGithub([pull({ state: 'closed', merged_at: '2026-01-01T00:00:00Z' })])
      await say(robot, alice, 'market pr vikraman/donbot#12')
      assert.equal(sent[0], 'vikraman/donbot#12 is already merged.')
      fakeGithub([])
      await say(robot, alice, 'market pr vikraman/donbot#13')
      assert.equal(sent[1], "I can't find vikraman/donbot#13.")
    })

    it('should settle yes when merged before the close', async () => {
      const { robot } = state
      const { alice } = users(robot)
      const calls = fakeGithub([pull({})])
      await say(robot, alice, 'market pr https://github.com/vikraman/donbot/pull/12 closes in 2 days')
      assert.equal(getMarket(store(robot), 1)!.question, 'Will vikraman/donbot#12 merge? (add markets)')
      assert.equal(calls[0], 'https://api.github.com/repos/vikraman/donbot/pulls/12')
      await check(robot, 'pr')
      assert.equal(getMarket(store(robot), 1)!.status, 'open')
      fakeGithub([pull({ state: 'closed', merged_at: new Date(Date.now() + HOUR_MS).toISOString() })])
      await check(robot, 'pr')
      assert.equal(getMarket(store(robot), 1)!.outcome, 0)
    })

    it('should settle no when still open at the close', async () => {
      const { robot } = state
      const { alice } = users(robot)
      const start = Date.now()
      fakeGithub([pull({})])
      await say(robot, alice, 'market pr vikraman/donbot#12 closes in 1 day')
      await advance(robot, start + DAY_MS + MINUTE_MS)
      assert.equal(getMarket(store(robot), 1)!.outcome, 1)
    })

    it('should keep checking while github is down, then give up', async () => {
      const { robot } = state
      const { alice } = users(robot)
      const start = Date.now()
      fakeGithub([pull({})])
      await say(robot, alice, 'market pr vikraman/donbot#12 closes in 1 day')
      mock.method(global, 'fetch', async () => new Response('', { status: 502 }))
      const sent = collect(robot)
      await advance(robot, start + DAY_MS + MINUTE_MS)
      assert.equal(getMarket(store(robot), 1)!.status, 'closed')
      assert.match(sent[0]!, /closed at YES 50% · NO 50%\. I'll settle it once the data is in\./)
      assert.ok(robot.brain.get<{ id: string }[]>('schedule:market')!.some(j => j.id === 'oracle-g:g1-1'))
      await advance(robot, start + 4 * DAY_MS)
      assert.match(sent[1]!, /^🤷 I couldn't settle #1 .+<@u1>, please `Dumbotheelephant resolve #1 <yes\|no\|n\/a>` by .+\./)
      await say(robot, alice, 'resolve #1 no')
      assert.equal(getMarket(store(robot), 1)!.outcome, 1)
    })
  })

  describe('beeminder', () => {
    const link = (robot: Robot, snap: Record<string, unknown> = {}) => {
      robot.brain.set('bee:token:u1', 'sealed')
      robot.brain.set('bee:snap:u1', { pushups: { color: 'blue', losedate: 0, safebuf: 3, ...snap } })
    }

    it('should only take subscribed goals', async () => {
      const { robot } = state
      const { bob } = users(robot)
      link(robot)
      const sent = collect(robot)
      await say(robot, bob, 'market bee alice reading')
      assert.equal(sent[0], "I'm not watching alice's *reading*. They need to `bee subscribe reading` somewhere first.")
      await say(robot, bob, 'market bee alice pushups')
      assert.equal(getMarket(store(robot), 1)!.question, 'Will alice stay on track on *pushups*?')
    })

    it('should find the subject by beeminder username', async () => {
      const { robot } = state
      const { bob } = users(robot)
      link(robot)
      robot.brain.set('bee:user:u1', 'AliceBee')
      await say(robot, bob, 'market bee alicebee pushups')
      assert.equal(getMarket(store(robot), 1)!.question, 'Will alice stay on track on *pushups*?')
    })

    it('should settle no on a derail', async () => {
      const { robot } = state
      const { bob } = users(robot)
      link(robot)
      const start = Date.now()
      await say(robot, bob, 'market bee alice pushups closes in 3 days')
      // derails before the market opened don't count
      robot.brain.set('log:beeminder', [{ ts: start, userId: 'u1', slug: 'pushups', deadline: start - HOUR_MS }])
      await check(robot, 'bee')
      assert.equal(getMarket(store(robot), 1)!.status, 'open')
      robot.brain.set('log:beeminder', [{ ts: start + DAY_MS, userId: 'u1', slug: 'pushups', deadline: start + HOUR_MS }])
      await check(robot, 'bee')
      assert.equal(getMarket(store(robot), 1)!.outcome, 1)
    })

    it('should settle yes only after a poll past the close finds no derail pending', async () => {
      const { robot } = state
      const { bob } = users(robot)
      link(robot, { at: Date.now() })
      const start = Date.now()
      await say(robot, bob, 'market bee alice pushups closes in 1 day')
      const closesAt = getMarket(store(robot), 1)!.closesAt
      // last poll was before the close
      await advance(robot, closesAt + MINUTE_MS)
      assert.equal(getMarket(store(robot), 1)!.status, 'closed')
      // the next poll is waiting on a derail datapoint
      link(robot, { at: closesAt + 10 * MINUTE_MS, derailFor: closesAt - HOUR_MS })
      await check(robot, 'bee')
      assert.equal(getMarket(store(robot), 1)!.status, 'closed')
      // rescued after all
      link(robot, { at: closesAt + HOUR_MS })
      await check(robot, 'bee')
      assert.equal(getMarket(store(robot), 1)!.outcome, 0)
      assert.ok(start < closesAt)
    })
  })

  it('should leave balances whole across an oracle resolution', async () => {
    const { robot } = state
    const { alice, bob } = users(robot)
    await say(robot, bob, 'market wins alice 1')
    await say(robot, alice, 'bet 25 on no #1')
    await say(robot, alice, 'win a thing')
    const total = getAccount(store(robot), 'u1').balance + getAccount(store(robot), 'u2').balance
    assert.ok(Math.abs(total - 200) < 0.05)
  })
})
