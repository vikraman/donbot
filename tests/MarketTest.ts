import { beforeEach, describe, it, mock } from 'node:test'
import assert from 'node:assert/strict'

import type { Robot, User } from 'hubot'

import { forecastOf, formatMoney, getAccount, getMarket, positionsByUser, sparkline, weekStart } from '../scripts/lib/market.ts'
import type { Market } from '../scripts/lib/market.ts'
import { policyFor } from '../scripts/lib/policy.ts'
import { setRandomSource } from '../scripts/lib/random.ts'
import { DAY_MS, HOUR_MS } from '../scripts/lib/time.ts'
import { learnMember, storeFor } from '../scripts/lib/spaces.ts'
import { setupRobot, collect, brainUser, inGuild } from './helpers/setup.ts'
import type { TestRobot } from './helpers/setup.ts'
import { discordMessage, withMessage } from './helpers/fakes.ts'

const tick = (ms = 10) => new Promise(resolve => setTimeout(resolve, ms))

// markets live in guild g1
const store = (robot: Robot) => storeFor(robot, 'g:g1')

// in g1, so names resolve there
const member = (robot: Robot, id: string, name: string) => {
  learnMember(robot, 'g:g1', id, name)
  return brainUser(robot, id, name)
}

const balance = (robot: Robot, id: string): number => getAccount(store(robot), id).balance

// fire every job due before `at`, like a restart after that moment
const fireJobs = async (robot: Robot, until: number) => {
  const jobs = robot.brain.get<{ at: number }[]>('schedule:market') ?? []
  robot.brain.set('schedule:market', jobs.map(j => j.at <= until ? { ...j, at: Date.now() - 1 } : j))
  robot.brain.emit('connected')
  await tick()
}

const ECONOMY = ['MARKET_LIQUIDITY', 'MARKET_START', 'MARKET_INTEREST', 'MARKET_TAX', 'MARKET_FLOOR', 'MARKET_FEE', 'MARKET_CONFIRM_MOVE']

describe('Market', () => {
  const state = setupRobot('Market.ts', { envVars: ['OWNER_USER_ID', ...ECONOMY] })
  beforeEach(() => inGuild(state.robot, 'g1', ['room', 'other-room'], 'casual'))

  // round numbers and no weekly tick
  beforeEach(() => Object.assign(process.env, { MARKET_START: '1000', MARKET_LIQUIDITY: '100', MARKET_INTEREST: '0', MARKET_TAX: '0', MARKET_FEE: '0', MARKET_CONFIRM_MOVE: '1' }))

  const users = (robot: Robot) => ({
    alice: member(robot, 'u1', 'alice'),
    bob: member(robot, 'u2', 'bob'),
    carol: member(robot, 'u3', 'carol')
  })

  const say = async (robot: TestRobot, user: User, text: string, room = 'room') => {
    await robot.adapter.say(user, `@Dumbotheelephant ${text}`, room)
    await tick()
  }

  it('should open a yes/no market and charge the ante', async () => {
    const { robot } = state
    const { alice } = users(robot)
    const sent = collect(robot)
    await say(robot, alice, 'market will it snow this week? resolves by the forecast')
    assert.match(sent[0]!, /^🔮 \*\*#1\*\* will it snow this week\?\nResolves by the forecast\n`YES 50%` ▅\n`NO {2}50%` ▅\nby alice · no trades yet · closes <t:\d+:f>, <t:\d+:R>\n↩️ Reply here to trade: .+\nalice put up D\$69\.32 to seed it/)
    assert.equal(balance(robot, 'u1'), 930.68)
    const market = getMarket(store(robot), 1)!
    assert.deepEqual(market.options, ['YES', 'NO'])
    assert.ok(Math.abs(market.closesAt - Date.now() - 7 * DAY_MS) < 1000)
  })

  it('should open a multiple choice market with a close time', async () => {
    const { robot } = state
    const { alice } = users(robot)
    const sent = collect(robot)
    await say(robot, alice, 'market which prover next? | agda | lean | coq resolves by the forecast closes in 3 days')
    assert.match(sent[0]!, /`agda 33%` ▅\n`lean 33%` ▅\n`coq {2}33%` ▅/)
    const market = getMarket(store(robot), 1)!
    assert.equal(market.question, 'which prover next?')
    assert.ok(Math.abs(market.closesAt - Date.now() - 3 * DAY_MS) < 1000)
    // b·ln 3
    assert.equal(market.ante, 109.87)
  })

  it('should refuse bad markets', async () => {
    const { robot } = state
    const { alice } = users(robot)
    const sent = collect(robot)
    await say(robot, alice, 'market which? | only one resolves by the forecast')
    await say(robot, alice, 'market soon? resolves by the forecast closes whenever')
    await say(robot, alice, 'market soon? resolves by the forecast closes in 1 minute')
    await say(robot, alice, 'market dupes | a | A resolves by the forecast')
    assert.match(sent[0]!, /needs no options \(yes\/no\) or between 2 and 10/)
    assert.match(sent[1]!, /I don't understand "whenever"/)
    assert.match(sent[2]!, /at least 5 minutes/)
    assert.match(sent[3]!, /need to be different/)
    assert.equal(getMarket(store(robot), 1), undefined)
  })

  it('should buy shares, move the price and announce big moves elsewhere', async () => {
    const { robot } = state
    const { alice, bob } = users(robot)
    await say(robot, alice, 'market will it snow? resolves by the forecast')
    const sent = collect(robot)
    await say(robot, bob, 'bet 50 on yes #1', 'other-room')
    assert.equal(sent[0], 'Bought 83.17 YES shares on #1 for D$50 (D$0.60 each).\nIf YES wins you get D$83.17, a D$33.17 profit. Balance D$950.\nYES 50% → 70% ▁█')
    assert.equal(sent[1], '📈 #1 "will it snow?": YES 50% → 70% ▁█ after bob bet D$50.')
    assert.equal(balance(robot, 'u2'), 950)
    await say(robot, bob, 'buy 5 no in #1')
    assert.match(sent[2]!, /^Bought .+ NO shares on #1 for D\$5/)
    assert.equal(sent.length, 3)
  })

  it('should refuse bad bets', async () => {
    const { robot } = state
    const { alice, bob } = users(robot)
    await say(robot, alice, 'market will it snow? resolves by the forecast')
    const sent = collect(robot)
    await say(robot, bob, 'bet 5000 on yes #1')
    await say(robot, bob, 'bet 10 on maybe #1')
    await say(robot, bob, 'bet 10 on yes #9')
    await say(robot, bob, 'bet 0 on yes #1')
    assert.deepEqual(sent, [
      'You only have D$1000 to bet.',
      '#1 has no outcome "maybe". Pick one of: YES, NO.',
      "There's no market #9.",
      'Bet at least D$0.01.'
    ])
  })

  it('should take amounts with a symbol, a unit or cents', async () => {
    const { robot } = state
    const { alice, bob } = users(robot)
    await say(robot, alice, 'market will it snow? resolves by the forecast')
    const sent = collect(robot)
    await say(robot, bob, 'bet D$10 on yes #1')
    await say(robot, bob, 'bet 2.5 donbucks on yes #1')
    await say(robot, bob, 'bet .05 on no #1')
    await say(robot, bob, 'bet 1.555 on no #1')
    assert.deepEqual(getMarket(store(robot), 1)!.trades.map(t => t.amount), [10, 2.5, 0.05])
    assert.equal(sent[3], 'Amounts go to two decimal places, like D$1.25.')
    assert.equal(balance(robot, 'u2'), 987.45)
  })

  it('should point at what a bet is missing', async () => {
    const { robot } = state
    const { alice, bob } = users(robot)
    await say(robot, alice, 'market will it snow? resolves by the forecast')
    await say(robot, alice, 'market will it rain? resolves by the forecast')
    const sent = collect(robot)
    await say(robot, bob, 'bet 10 on yes')
    await say(robot, bob, 'bet 10 #1')
    await say(robot, bob, 'sell all')
    await say(robot, bob, 'bet 10 on yes sleet')
    await say(robot, bob, 'buy me a coffee')
    assert.deepEqual(sent, [
      'Which market? Reply to its message, add its number, or a word from its question:\n#1 will it snow?\n#2 will it rain?',
      'Which outcome? Pick one of: YES, NO.',
      "There's no market that fits. `Dumbotheelephant markets` lists the open ones.",
      'Which market? Reply to its message, add its number, or a word from its question:\n#1 will it snow?\n#2 will it rain?'
    ])
    assert.equal(getMarket(store(robot), 1)!.trades.length, 0)
  })

  it('should explain markets and say when someone is broke', async () => {
    const { robot } = state
    const { alice, bob } = users(robot)
    await say(robot, alice, 'market will it snow? resolves by the forecast')
    const sent = collect(robot)
    await say(robot, bob, 'market help')
    assert.match(sent[0]!, /^🔮 \*How markets work\*\n• Each share pays D\$1/)
    assert.match(sent[0]!, /You start with D\$1000\. Every Monday/)
    await say(robot, bob, 'bet 1000 on yes #1')
    await say(robot, bob, 'bet 5 on yes #1')
    assert.equal(sent[2], 'Your donbucks are all in markets. `Dumbotheelephant portfolio` shows them; selling frees some up.')
    assert.equal(getMarket(store(robot), 2), undefined)
  })

  it('should match options by number and prefix', async () => {
    const { robot } = state
    const { alice, bob } = users(robot)
    await say(robot, alice, 'market next? | agda | lean | coq resolves by the forecast')
    await say(robot, bob, 'bet 10 on 2 #1')
    await say(robot, bob, 'bet 10 on ag #1')
    const market = getMarket(store(robot), 1)!
    assert.ok(market.holdings.u2!.shares[0]! > 0)
    assert.ok(market.holdings.u2!.shares[1]! > 0)
    assert.equal(market.holdings.u2!.shares[2], 0)
  })

  it('should sell back for what was paid', async () => {
    const { robot } = state
    const { alice, bob } = users(robot)
    await say(robot, alice, 'market will it snow? resolves by the forecast')
    await say(robot, bob, 'bet 50 on yes #1')
    const sent = collect(robot)
    await say(robot, bob, 'sell all #1')
    assert.equal(sent[0], 'Sold 83.17 YES shares on #1 for D$50 (D$0.60 each). Balance D$1000.\nYES 70% → 50% ▁█▁')
    await say(robot, bob, 'sell all #1')
    assert.equal(sent[1], "You don't hold anything on #1.")
  })

  it('should sell part of one side', async () => {
    const { robot } = state
    const { alice, bob } = users(robot)
    await say(robot, alice, 'market will it snow? resolves by the forecast')
    await say(robot, bob, 'bet 50 on yes #1')
    await say(robot, bob, 'bet 20 on no #1')
    const sent = collect(robot)
    await say(robot, bob, 'sell 10 #1')
    await say(robot, bob, 'sell 10 yes #1')
    await say(robot, bob, 'sell 1000 no #1')
    assert.equal(sent[0], 'Which side? You hold YES and NO on #1.')
    assert.match(sent[1]!, /^Sold 10 YES shares on #1 for D\$5\.58 \(D\$0\.56 each\)/)
    assert.match(sent[2]!, /^You only have .+ NO on #1\.$/)
    assert.ok(Math.abs(getMarket(store(robot), 1)!.holdings.u2!.shares[0]! - 73.18) < 0.01)
  })

  it('should need a resolution, and keep it with the market', async () => {
    const { robot } = state
    const { alice } = users(robot)
    const sent = collect(robot)
    await say(robot, alice, 'market will it snow?')
    assert.match(sent[0]!, /^Say how you'll decide it, after `resolves`/)
    assert.equal(getMarket(store(robot), 1), undefined)
    await say(robot, alice, 'market will it snow? resolves yes if <@u2> sees it, as the met office resolves it closes in 2 days')
    const market = getMarket(store(robot), 1)!
    assert.equal(market.question, 'will it snow?')
    assert.equal(market.criteria, 'yes if <​@u2> sees it, as the met office resolves it')
    assert.ok(market.closesAt - Date.now() <= 2 * DAY_MS + 1000)
  })

  it('should void a market nobody resolves, with no interest once closed', async () => {
    const { robot } = state
    const { alice, bob } = users(robot)
    await say(robot, alice, 'market will it snow? resolves by the forecast closes in 1 hour')
    await say(robot, bob, 'bet 50 on yes #1')
    assert.ok(positionsByUser(store(robot)).get('u2')!.earning > 0)
    const sent = collect(robot)
    await fireJobs(robot, Date.now() + 2 * HOUR_MS)
    assert.equal(positionsByUser(store(robot)).get('u2')!.earning, 0)
    await fireJobs(robot, Date.now() + 2 * DAY_MS)
    assert.match(sent.at(-1)!, /I'll call it void\.$/)
    await fireJobs(robot, Date.now() + 15 * DAY_MS)
    assert.match(sent.at(-1)!, /^⌛ Nobody resolved #1 within 14 days of closing, so it's void\.\n↩️ Market #1/)
    assert.equal(getMarket(store(robot), 1)!.outcome, 'na')
    assert.equal(balance(robot, 'u1'), 1000)
    assert.equal(balance(robot, 'u2'), 1000)
  })

  it('should sell enough shares to raise an amount', async () => {
    const { robot } = state
    const { alice, bob } = users(robot)
    await say(robot, alice, 'market will it snow? resolves by the forecast')
    await say(robot, bob, 'bet 50 on yes #1')
    const sent = collect(robot)
    await say(robot, bob, 'sell D$20 yes #1')
    assert.match(sent[0]!, /^Sold [\d.]+ YES shares on #1 for D\$20 /)
    assert.equal(balance(robot, 'u2'), 970)
    await say(robot, bob, 'sell 500 donbucks yes #1')
    assert.match(sent[1]!, /^Your [\d.]+ YES on #1 fetch at most D\$[\d.]+\.$/)
  })

  it('should pay the creator a cut of every bet but their own', async () => {
    const { robot } = state
    process.env.MARKET_FEE = '0.1'
    const { alice, bob, carol } = users(robot)
    await say(robot, alice, 'market will it snow? resolves by the forecast')
    await say(robot, bob, 'bet 10 on yes #1')
    await say(robot, carol, 'bet 10 on no #1')
    await say(robot, alice, 'bet 10 on no #1')
    const sent = collect(robot)
    await say(robot, alice, 'resolve #1 yes')
    assert.match(sent[0]!, /\nalice earned D\$2 in fees from 2 traders\.$/)
    const market = getMarket(store(robot), 1)!
    assert.equal(market.creatorBonus, 2)
    assert.deepEqual(market.trades.map(t => t.fee), [1, 1, undefined])
    // nothing minted
    const total = balance(robot, 'u1') + balance(robot, 'u2') + balance(robot, 'u3')
    assert.ok(Math.abs(total - 3000) < 0.05, `total ${total}`)
  })

  it('should stay quiet where markets were turned off', async () => {
    const { robot } = state
    const { alice } = users(robot)
    await say(robot, alice, 'market will it snow? resolves by the forecast closes in 1 hour')
    policyFor(robot).update(d => { d.guilds.g1!.off.push('market') })
    const sent = collect(robot)
    await fireJobs(robot, Date.now() + 2 * HOUR_MS)
    assert.equal(getMarket(store(robot), 1)!.status, 'closed')
    assert.deepEqual(sent, [])
  })

  it('should let a server admin resolve and re-resolve', async () => {
    const { robot } = state
    const { alice, bob } = users(robot)
    await say(robot, alice, 'market will it snow? resolves by the forecast')
    await say(robot, bob, 'resolve #1 yes')
    assert.equal(getMarket(store(robot), 1)!.status, 'open')
    withMessage(bob, discordMessage('room', 'u2', { manageGuild: true }))
    await say(robot, bob, 'resolve #1 yes')
    await say(robot, bob, 'resolve #1 no')
    assert.equal(getMarket(store(robot), 1)!.outcome, 1)
  })

  it('should not open accounts just by looking', async () => {
    const { robot } = state
    const { alice } = users(robot)
    const sent = collect(robot)
    await say(robot, alice, 'portfolio bob')
    await say(robot, alice, 'balance')
    assert.equal(sent[0], "bob hasn't traded here yet.")
    assert.equal(sent[1], 'You have D$1000 to spend.')
    assert.equal(store(robot).get('market:acct:u1'), null)
    assert.equal(store(robot).get('market:acct:u2'), null)
  })

  it('should list trades, and attach them all', async () => {
    const { robot } = state
    const { alice, bob, carol } = users(robot)
    await say(robot, alice, 'market will it snow? resolves by the forecast')
    const sent = collect(robot)
    await say(robot, alice, 'market #1 trades')
    assert.equal(sent[0], 'No trades on #1 yet.')
    for (let i = 0; i < 9; i++) {
      await say(robot, bob, 'bet 5 on yes #1')
      await say(robot, carol, 'bet 5 on no #1')
    }
    sent.length = 1
    await say(robot, alice, 'market #1 trades')
    const lines = sent[1]!.split('\n')
    assert.match(lines[0]!, /^Last 15 of 18 trades on #1\. `Dumbotheelephant market #1 trades all` has the rest\.$/)
    assert.equal(lines[1], '```')
    assert.match(lines[2]!, /^\w{3} \d{2} \d{2}:\d{2} {2}carol {2}bought +[\d.]+ {2}NO +D\$5\.00 {2}\d+% → \d+%$/)
    assert.equal(lines.length, 18)
    await say(robot, alice, 'market #1 trades all')
    assert.match(sent[2]!, /^All 18 trades on #1:/)
  })

  it('should draw a price chart as an image', async () => {
    const { robot } = state
    const { alice, bob } = users(robot)
    const files: { name: string, data: Buffer }[] = []
    const cache = (robot.adapter as unknown as { client: { channels: { cache: Map<string, Record<string, unknown>> } } }).client.channels.cache
    cache.get('room')!.send = async (o: { files: { name: string, attachment: Buffer }[] }) => { files.push(...o.files.map(f => ({ name: f.name, data: f.attachment }))) }
    await say(robot, alice, 'market will it snow? resolves by the forecast')
    await say(robot, bob, 'bet 20 on yes #1')
    await say(robot, alice, 'market #1 chart')
    await tick(200)
    await say(robot, alice, 'market #1 chart svg')
    assert.deepEqual(files.map(f => f.name), ['market-1.png', 'market-1.svg'])
    assert.deepEqual([...files[0]!.data.subarray(1, 4)].map(c => String.fromCharCode(c)).join(''), 'PNG')
    assert.match(files[1]!.data.toString(), /<svg [^>]*>[\s\S]*#1 will it snow\?/)
    assert.equal(getMarket(store(robot), 1)!.question, 'will it snow?')
  })

  it('should close on schedule, stop trading and nag the creator', async () => {
    const { robot } = state
    const { alice, bob } = users(robot)
    await say(robot, alice, 'market will it snow? resolves by the forecast closes in 1 hour')
    await say(robot, bob, 'bet 50 on yes #1')
    const sent = collect(robot)
    await fireJobs(robot, Date.now() + 2 * 60 * 60 * 1000)
    assert.match(sent[0]!, /^🔒 Market #1 "will it snow\?" closed at YES 70% ▁█ · NO 30%\. <@u1>, `Dumbotheelephant resolve #1 <outcome\|n\/a>`/)
    assert.equal(getMarket(store(robot), 1)!.status, 'closed')
    await say(robot, bob, 'bet 10 on yes #1')
    assert.equal(sent[1], 'Market #1 is closed, so no more trading.')
    await fireJobs(robot, Date.now() + 2 * DAY_MS)
    assert.match(sent[2]!, /^⏰ <@u1>, market #1 "will it snow\?" is still waiting/)
  })

  it('should let the creator close early, and nobody else', async () => {
    const { robot } = state
    const { alice, bob } = users(robot)
    await say(robot, alice, 'market will it snow? resolves by the forecast')
    const sent = collect(robot)
    await say(robot, bob, 'close #1')
    await say(robot, alice, 'close #1')
    assert.equal(sent[0], 'Only whoever opened the market, or a server admin, can close it.')
    assert.match(sent[1]!, /^🔒 Market #1/)
    const jobs = robot.brain.get<{ data: { kind: string } }[]>('schedule:market')!
    assert.deepEqual(jobs.map(j => j.data.kind), ['nag', 'nag', 'void'])
  })

  it('should pay winners, refund the creator and conserve money', async () => {
    const { robot } = state
    const { alice, bob, carol } = users(robot)
    await say(robot, alice, 'market will it snow? resolves by the forecast')
    await say(robot, bob, 'bet 100 on yes #1')
    await say(robot, carol, 'bet 60 on no #1')
    await say(robot, alice, 'bet 20 on no #1')
    setRandomSource(() => 0)
    const sent = collect(robot)
    await say(robot, bob, 'resolve #1 yes')
    assert.equal(sent[0], 'Only whoever opened the market, or a server admin, can resolve it.')
    await say(robot, alice, 'resolve #1 yes')
    const market = getMarket(store(robot), 1)!
    assert.equal(market.status, 'resolved')
    assert.match(sent[1]!, /^✅ Market #1 "will it snow\?" resolved\. And the answer is \*\*YES\*\*\. \(It closed at \d+% [▁-█]+\.\)\nPaid .+ to 1 person\. Results: bob \+D\$[\d.]+, alice \+D\$[\d.]+, carol −D\$60\.\nResolved by alice, who held [\d.]+ NO\.$/)
    const shares = market.holdings.u2!.shares[0]!
    assert.equal(balance(robot, 'u2'), Math.floor((900 + shares) * 100) / 100)
    assert.equal(balance(robot, 'u3'), 940)
    const total = balance(robot, 'u1') + balance(robot, 'u2') + balance(robot, 'u3')
    assert.ok(Math.abs(total - 3000) < 0.05, `total ${total}`)
  })

  it('should refund everyone on n/a', async () => {
    const { robot } = state
    const { alice, bob, carol } = users(robot)
    await say(robot, alice, 'market will it snow? resolves by the forecast')
    await say(robot, bob, 'bet 100 on yes #1')
    await say(robot, carol, 'bet 60 on no #1')
    const sent = collect(robot)
    await say(robot, alice, 'resolve #1 n/a')
    assert.equal(sent[0], '↩️ Market #1 "will it snow?" resolved N/A. Everyone got their donbucks back.')
    assert.deepEqual([balance(robot, 'u1'), balance(robot, 'u2'), balance(robot, 'u3')], [1000, 1000, 1000])
  })

  it('should let only the owner re-resolve, undoing the first payout', async () => {
    const { robot } = state
    process.env.OWNER_USER_ID = 'u3'
    const { alice, bob, carol } = users(robot)
    await say(robot, alice, 'market will it snow? resolves by the forecast')
    await say(robot, bob, 'bet 100 on yes #1')
    await say(robot, alice, 'resolve #1 yes')
    const sent = collect(robot)
    await say(robot, alice, 'resolve #1 no')
    assert.equal(sent[0], 'Market #1 already resolved YES. Only a server admin can change that.')
    await say(robot, carol, 'resolve #1 no', 'other-room')
    assert.match(sent[1]!, /^✅ Market #1 "will it snow\?" resolved\..*\*\*NO\*\*/)
    assert.equal(sent[2], 'Resolved #1 as NO.')
    assert.equal(balance(robot, 'u2'), 900)
    // bob's 100 went to alice as the market maker
    assert.equal(balance(robot, 'u1'), 1100)
  })

  it('should call out upsets', async () => {
    const { robot } = state
    const { alice, bob } = users(robot)
    await say(robot, alice, 'market will it snow? resolves by the forecast')
    await say(robot, bob, 'bet 300 on yes #1')
    setRandomSource(() => 0)
    const sent = collect(robot)
    await say(robot, alice, 'resolve #1 no')
    assert.match(sent[0]!, /resolved\. 😱 Upset! Only \d+% said \*\*NO\*\*\./)
    assert.match(sent[0]!, /Nobody held the winning side\./)
  })

  it('should show a market with history and positions', async () => {
    const { robot } = state
    const { alice, bob } = users(robot)
    await say(robot, alice, 'market will it snow? resolves by the forecast')
    await say(robot, bob, 'bet 50 on yes #1')
    const sent = collect(robot)
    await say(robot, bob, 'market #1')
    const lines = sent[0]!.split('\n')
    assert.equal(lines[0], '🔮 **#1** will it snow?')
    assert.equal(lines[1], 'Resolves by the forecast')
    assert.equal(lines[2], '`YES 70%` ▁█')
    assert.equal(lines[3], '`NO  30%` █▁')
    assert.match(lines[4]!, /^by alice · D\$50 traded by 1 · closes <t:\d+:f>, <t:\d+:R>$/)
    assert.match(lines[5]!, /^↩️ Reply here to trade/)
    assert.equal(lines[6], 'Top holders: bob 83.17 YES')
    assert.equal(lines[7], "You hold 83.17 YES, paid D$50. Worth D$57.95 at today's prices; pays D$83.17 if YES wins.")
  })

  it('should list markets', async () => {
    const { robot } = state
    const { alice, bob } = users(robot)
    await say(robot, alice, 'market will it snow? resolves by the forecast closes in 2 days')
    await say(robot, alice, 'market next? | agda | lean resolves by the forecast closes in 1 day')
    await say(robot, bob, 'bet 30 on lean #2')
    await say(robot, alice, 'resolve #1 no')
    const sent = collect(robot)
    await say(robot, bob, 'markets')
    await say(robot, bob, 'markets resolved')
    await say(robot, bob, 'markets mine')
    assert.match(sent[0]!, /^#2 next\? — lean \d+% [▁-█]+ · closes /)
    assert.equal(sent[0]!.split('\n').length, 1)
    assert.equal(sent[1], '#1 will it snow? — YES 50% · → NO')
    assert.match(sent[2]!, /^#2 next\?/)
  })

  it('should show balances and portfolios', async () => {
    const { robot } = state
    const { alice, bob } = users(robot)
    await say(robot, alice, 'market will it snow? resolves by the forecast')
    await say(robot, bob, 'bet 50 on yes #1')
    const sent = collect(robot)
    await say(robot, bob, 'balance')
    await say(robot, bob, 'portfolio')
    await say(robot, alice, 'portfolio bob')
    assert.equal(sent[0], 'You have D$950 to spend, plus D$57.95 in one open market (`Dumbotheelephant portfolio`).')
    assert.equal(sent[1], 'You have D$950 plus D$57.95 in one market.\n#1 will it snow? ▁█ — 83.17 YES, worth D$57.95 (paid D$50, +D$7.95), pays D$83.17 if YES')
    assert.match(sent[2]!, /^bob has D\$950 plus/)
  })

  it('should rank profit and calibration', async () => {
    const { robot } = state
    const { alice, bob, carol } = users(robot)
    for (let i = 1; i <= 3; i++) {
      await say(robot, alice, `market question ${i}? resolves by the forecast`)
      await say(robot, bob, `bet 50 on yes #${i}`)
      await say(robot, carol, `bet 50 on no #${i}`)
      await say(robot, alice, `resolve #${i} yes`)
    }
    const sent = collect(robot)
    await say(robot, alice, 'market leaderboard')
    await say(robot, alice, 'market leaderboard calibration')
    await say(robot, alice, 'market calibration')
    const profit = sent[0]!.split('\n')
    assert.equal(profit[0], 'Top traders (open positions at current prices):')
    assert.match(profit[1]!, /^1\. bob \+/)
    assert.match(profit.at(-1)!, /carol −D\$150$/)
    const calibration = sent[1]!.split('\n')
    assert.match(calibration[1]!, /^1\. bob 0\.\d{3} over 3 markets$/)
    assert.match(calibration[2]!, /^2\. carol /)
    assert.match(sent[2]!, /^Priced at close → how often it happened:\n/)
  })

  it('should not treat other commands or statements as markets', async () => {
    const { robot } = state
    const { alice } = users(robot)
    await say(robot, alice, 'market leaderboard')
    await say(robot, alice, 'market #4')
    await say(robot, alice, 'market is down today')
    assert.equal(getMarket(store(robot), 1), undefined)
    await say(robot, alice, 'market is it snowing? resolves by the forecast')
    assert.equal(getMarket(store(robot), 1)!.question, 'is it snowing?')
  })
})

describe('Market economy', () => {
  const state = setupRobot('Market.ts', { envVars: ['OWNER_USER_ID', ...ECONOMY] })
  beforeEach(() => inGuild(state.robot, 'g1', ['room', 'other-room'], 'casual'))

  // the economy these numbers were worked out for
  beforeEach(() => {
    for (const name of ECONOMY) delete process.env[name]
    Object.assign(process.env, { MARKET_LIQUIDITY: '20', MARKET_FEE: '0', MARKET_CONFIRM_MOVE: '1' })
  })

  const users = (robot: Robot) => ({ alice: member(robot, 'u1', 'alice'), bob: member(robot, 'u2', 'bob') })

  const say = async (robot: TestRobot, user: User, text: string, room = 'room') => {
    await robot.adapter.say(user, `@Dumbotheelephant ${text}`, room)
    await tick()
  }

  const nextMonday = (weeks = 1) => weekStart(Date.now()) + weeks * 7 * DAY_MS + HOUR_MS

  it('should start newcomers at 100 with small markets', async () => {
    const { robot } = state
    const { alice } = users(robot)
    const sent = collect(robot)
    await say(robot, alice, 'market will it snow? resolves by the forecast')
    assert.match(sent[0]!, /alice put up D\$13\.87 to seed it/)
    assert.equal(balance(robot, 'u1'), 86.13)
  })

  it('should pay interest on positions and tax idle cash each monday', async () => {
    const { robot } = state
    const { alice, bob } = users(robot)
    await say(robot, alice, 'market will it snow? resolves by the forecast')
    await say(robot, bob, 'bet 20 on yes #1')
    const invested = positionsByUser(store(robot)).get('u2')!.worth
    const monday = nextMonday()
    mock.method(Date, 'now', () => monday)
    const interest = Math.floor(invested + 1e-6) / 100
    assert.equal(balance(robot, 'u2'), Math.round((80 + interest - 0.7) * 100) / 100)
    const sent = collect(robot)
    await say(robot, bob, 'balance')
    assert.ok(sent[0]!.endsWith(`\nLast Monday: +${formatMoney(interest)} interest, −D$0.70 idle cash tax.`))
  })

  it('should pay no interest on a near-certain outcome', async () => {
    const { robot } = state
    const { alice, bob } = users(robot)
    await say(robot, alice, 'market will it snow? resolves by the forecast')
    await say(robot, bob, 'bet 50 on yes #1')
    assert.equal(positionsByUser(store(robot)).get('u2')!.earning, 0)
    const monday = nextMonday()
    mock.method(Date, 'now', () => monday)
    assert.equal(balance(robot, 'u2'), 49.6)
  })

  it('should treat both sides of a market as cash', async () => {
    const { robot } = state
    const { alice, bob } = users(robot)
    await say(robot, alice, 'market will it snow? resolves by the forecast')
    await say(robot, bob, 'bet 30 on yes #1')
    await say(robot, bob, 'bet 30 on no #1')
    const { worth, safe } = positionsByUser(store(robot)).get('u2')!
    assert.ok(safe > 30)
    const monday = nextMonday()
    mock.method(Date, 'now', () => monday)
    const week = getAccount(store(robot), 'u2').week!
    assert.equal(week.interest, Math.floor((worth - safe) + 1e-6) / 100)
    assert.equal(week.tax, Math.floor(40 + safe - 10 + 1e-6) / 100)
  })

  it('should catch up on missed mondays at once', async () => {
    const { robot } = state
    users(robot)
    // only accounts money has moved in decay
    store(robot).set('market:acct:u1', { balance: 100, createdAt: Date.now(), lastActive: Date.now(), lastTick: weekStart(Date.now()) })
    const monday = nextMonday(3)
    mock.method(Date, 'now', () => monday)
    // 1% of what's above the floor, three times
    assert.equal(balance(robot, 'u1'), 97.33)
    assert.equal(getAccount(store(robot), 'u1').week!.weeks, 3)
  })

  it('should top up the broke, but not people with money in markets', async () => {
    const { robot } = state
    const { alice, bob } = users(robot)
    await say(robot, alice, 'market will it snow? resolves by the forecast')
    await say(robot, alice, 'market will it rain? resolves by the forecast')
    await say(robot, bob, 'bet 50 on yes #1')
    await say(robot, bob, 'bet 50 on yes #2')
    const sent = collect(robot)
    await say(robot, bob, 'bet 1 on no #1')
    assert.equal(sent[0], 'Your donbucks are all in markets. `Dumbotheelephant portfolio` shows them; selling frees some up.')
    await say(robot, alice, 'resolve #1 no')
    await say(robot, alice, 'resolve #2 no')
    await say(robot, bob, 'bet 1 on no #1')
    assert.match(sent.at(-1)!, /resolved|closed/)
    await say(robot, alice, 'market will it hail? resolves by the forecast')
    await say(robot, bob, 'bet 1 on no #3')
    assert.equal(sent.at(-1), "You're out of donbucks for now. I top everyone back up to D$10 on Mondays.")
    const monday = nextMonday()
    mock.method(Date, 'now', () => monday)
    assert.equal(balance(robot, 'u2'), 10)
  })

  it('should let traders tip traders, announced and capped weekly', async () => {
    const { robot } = state
    const { alice, bob } = users(robot)
    member(robot, 'u3', 'carol')
    await say(robot, alice, 'market will it snow? resolves by the forecast')
    const sent = collect(robot)
    await say(robot, bob, 'tip alice 5')
    assert.equal(sent[0], 'Make a trade or open a market first, then you can tip.')
    await say(robot, bob, 'bet 10 on yes #1')
    await say(robot, bob, 'tip alice 5 for a good question')
    assert.equal(sent[2], '💸 bob tipped <@u1> D$5 for a good question.')
    assert.equal(balance(robot, 'u2'), 85)
    assert.equal(balance(robot, 'u1'), 91.13)
    await say(robot, bob, 'tip bob 1')
    await say(robot, alice, 'tip carol 1')
    await say(robot, bob, 'tip nobody 1')
    await say(robot, bob, 'tip @alice D$25')
    await say(robot, bob, 'tip alice 20 donbucks')
    await say(robot, bob, 'tip alice 1')
    assert.deepEqual(sent.slice(3), [
      "You can't tip yourself.",
      "carol hasn't traded yet, so can't take tips.",
      "I don't know nobody.",
      'You can tip D$20 more this week.',
      '💸 bob tipped <@u1> D$20.',
      "You've tipped your D$25 for this week. More on Monday."
    ])
    const monday = nextMonday()
    mock.method(Date, 'now', () => monday)
    await say(robot, bob, 'tip alice 1')
    assert.equal(sent.at(-1), '💸 bob tipped <@u1> D$1.')
  })

  it('should refuse markets outside a server', async () => {
    const { robot } = state
    const { alice } = users(robot)
    const sent = collect(robot)
    ;(alice as { message?: unknown }).message = { guildId: null, author: { id: 'u1' } }
    for (const text of ['market will it snow? resolves by the forecast', 'balance', 'markets', 'tip bob 1']) await say(robot, alice, text, 'dm-room')
    assert.deepEqual(sent, Array(4).fill('Markets only run in Discord servers. Try this in a channel there.'))
    assert.equal(store(robot).get('market:acct:u1'), null)
  })

  it('should keep each server its own markets and accounts', async () => {
    const { robot } = state
    const { alice } = users(robot)
    inGuild(robot, 'g2', ['far-room'], 'casual')
    const sent = collect(robot)
    await say(robot, alice, 'market will it snow? resolves by the forecast')
    await say(robot, alice, 'market will it rain? resolves by the forecast', 'far-room')
    assert.match(sent[1]!, /^🔮 \*\*#1\*\* will it rain\?/)
    await say(robot, alice, 'bet 10 on yes #1', 'far-room')
    assert.equal(getMarket(store(robot), 1)!.question, 'will it snow?')
    assert.equal(getMarket(storeFor(robot, 'g:g2'), 1)!.question, 'will it rain?')
    assert.equal(balance(robot, 'u1'), 86.13)
    assert.equal(getAccount(storeFor(robot, 'g:g2'), 'u1').balance, 76.13)
  })

  it('should start newcomers flat and index liquidity to the median active player', async () => {
    const { robot } = state
    const { alice } = users(robot)
    const now = Date.now()
    const account = (balance: number, lastActive = now) => ({ balance, createdAt: now, lastActive, lastTick: weekStart(now) })
    robot.brain.set('g:g1:market:acct:u7', account(380))
    robot.brain.set('g:g1:market:acct:u8', account(420))
    robot.brain.set('g:g1:market:acct:u9', account(100_000, now - 60 * DAY_MS))
    assert.equal(balance(robot, 'u1'), 100)
    const sent = collect(robot)
    await say(robot, alice, 'market will it snow? resolves by the forecast')
    // 4x the start, so 4x the liquidity
    assert.equal(getMarket(store(robot), 1)!.b, 80)
    assert.match(sent[0]!, /alice put up D\$55\.46/)
  })
})

describe('forecastOf', () => {
  it('weights the prices after buys by stake, ignoring sells', () => {
    const trade = (amount: number, p: number[]) => ({ ts: 0, userId: 'u1', outcome: 0, shares: 1, amount, p })
    const market = { options: ['YES', 'NO'], trades: [trade(10, [0.6, 0.4]), trade(30, [0.8, 0.2]), trade(-5, [0.1, 0.9])] } as unknown as Market
    const [yes, no] = forecastOf(market, 'u1')!
    assert.ok(Math.abs(yes! - 0.75) < 1e-9 && Math.abs(no! - 0.25) < 1e-9)
    assert.equal(forecastOf(market, 'u2'), undefined)
  })
})

describe('sparkline', () => {
  it('should scale to the range and sample long histories', () => {
    assert.equal(sparkline([0, 0.5, 0.99, 1]), '▁▅██')
    assert.equal(sparkline(Array.from({ length: 100 }, (_, i) => i / 100), 4), '▁▃▆█')
    assert.equal(sparkline([]), '')
  })

  it('should show small moves, but not blow up tiny ones', () => {
    assert.equal(sparkline([0.5, 0.61]), '▃▆')
    assert.equal(sparkline([0.5, 0.39]), '▆▃')
    assert.equal(sparkline([0.5, 0.5]), '▅▅')
    assert.equal(sparkline([0.5, 0.51]), '▄▅')
    // windows stay inside 0..1
    assert.equal(sparkline([0.98, 1]), '██')
    assert.equal(sparkline([0, 0.02]), '▁▁')
  })
})
