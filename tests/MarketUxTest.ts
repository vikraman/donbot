import { beforeEach, describe, it, mock } from 'node:test'
import assert from 'node:assert/strict'
import type { EventEmitter } from 'node:events'

import type { Robot, User } from 'hubot'

import { anchorOf } from '../scripts/lib/anchors.ts'
import { getAccount, getMarket, ledgerOf, newMarket, odds, saveMarket, tradingEnds, watching, weekStart } from '../scripts/lib/market.ts'
import type { Market } from '../scripts/lib/market.ts'
import { DAY_MS, HOUR_MS, MINUTE_MS } from '../scripts/lib/time.ts'
import { learnMember, storeFor } from '../scripts/lib/spaces.ts'
import { usageFor } from '../scripts/lib/usage.ts'
import { setupRobot, collect, brainUser, inGuild, sendReturnsIds } from './helpers/setup.ts'
import type { TestRobot } from './helpers/setup.ts'
import { clock, discordMessage, fakeClient, withMessage } from './helpers/fakes.ts'

const tick = (ms = 10) => new Promise(resolve => setTimeout(resolve, ms))

const store = (robot: Robot) => storeFor(robot, 'g:g1')

const member = (robot: Robot, id: string, name: string) => {
  learnMember(robot, 'g:g1', id, name)
  return brainUser(robot, id, name)
}

const balance = (robot: Robot, id: string): number => getAccount(store(robot), id).balance

const market = (robot: Robot, id = 1): Market => getMarket(store(robot), id)!

const ENV = ['MARKET_LIQUIDITY', 'MARKET_START', 'MARKET_INTEREST', 'MARKET_TAX', 'MARKET_FLOOR', 'MARKET_FEE', 'MARKET_CONFIRM_MOVE']

const users = (robot: Robot) => ({
  alice: member(robot, 'u1', 'alice'),
  bob: member(robot, 'u2', 'bob'),
  carol: member(robot, 'u3', 'carol')
})

const say = async (robot: TestRobot, user: User, text: string, room = 'room') => {
  await robot.adapter.say(user, `@Dumbotheelephant ${text}`, room)
  await tick()
}

// the same, as a discord reply to a message
const reply = async (robot: TestRobot, user: User, to: string, text: string, room = 'room') => {
  withMessage(user, { ...discordMessage(room, String(user.id)), reference: { messageId: to } })
  await say(robot, user, text, room)
  withMessage(user, undefined)
}

const OPEN = 'market will it snow? resolves by the forecast'

describe('Market ux', () => {
  const state = setupRobot('Market.ts', { envVars: ['OWNER_USER_ID', ...ENV] })
  beforeEach(() => inGuild(state.robot, 'g1', ['room', 'other-room'], 'casual'))
  beforeEach(() => Object.assign(process.env, { MARKET_START: '1000', MARKET_LIQUIDITY: '100', MARKET_INTEREST: '0', MARKET_TAX: '0', MARKET_FEE: '0', MARKET_CONFIRM_MOVE: '1' }))

  it('should show prices near the ends with a decimal', () => {
    assert.deepEqual([0.5, 0.99, 0.997, 0.99999, 0.004, 0.00001].map(odds), ['50%', '99%', '99.7%', '>99.9%', '0.4%', '<0.1%'])
  })

  it('should take trades as replies to any message about a market', async () => {
    const { robot } = state
    const { alice, bob } = users(robot)
    sendReturnsIds(robot, 'm')
    await say(robot, alice, OPEN)
    await say(robot, alice, 'market will it rain? resolves by the forecast')
    assert.equal(market(robot).anchor, 'm-1')
    assert.deepEqual(anchorOf(robot, 'm-2'), { kind: 'market', ref: '2', room: 'room', at: anchorOf(robot, 'm-2')!.at })
    const sent = collect(robot)
    await reply(robot, bob, 'm-1', 'bet 10 on yes')
    assert.match(sent[0]!, /^Bought 19\.09 YES shares on #1 for D\$10/)
    // the confirmation points at the market too
    assert.equal(anchorOf(robot, 'm-3')!.ref, '1')
    await reply(robot, bob, 'm-3', 'sell all')
    assert.match(sent[1]!, /^Sold 19\.09 YES shares on #1/)
    await reply(robot, bob, 'm-2', 'preview 10 on no')
    assert.match(sent[2]!, /^Preview for #2 "will it rain\?"/)
    await reply(robot, alice, 'm-2', 'resolve no')
    assert.match(sent[3]!, /^✅ Market #2 "will it rain\?" resolved/)
    assert.equal(market(robot, 2).status, 'resolved')
  })

  it('should find the market from the only candidate or a word of its question', async () => {
    const { robot } = state
    const { alice, bob } = users(robot)
    await say(robot, alice, OPEN)
    const sent = collect(robot)
    await say(robot, bob, 'bet 10 on yes')
    assert.match(sent[0]!, /^Bought 19\.09 YES shares on #1/)
    await say(robot, alice, 'market which prover next? | agda | lean resolves by the forecast')
    await say(robot, bob, 'bet 10 on no snow')
    await say(robot, bob, 'bet 10 on lean')
    await say(robot, bob, 'bet 5 on agda prover')
    assert.deepEqual([market(robot, 1).trades.length, market(robot, 2).trades.length], [2, 2])
    // bob holds both sides of #1 and lean, agda in #2
    await say(robot, bob, 'sell all lean')
    assert.match(sent.at(-1)!, /^Sold [\d.]+ lean shares on #2/)
    await say(robot, bob, 'sell all snow')
    assert.match(sent.at(-1)!, /^Sold [\d.]+ YES and [\d.]+ NO shares on #1/)
    await say(robot, alice, 'market prover')
    assert.match(sent.at(-1)!, /^🔮 \*\*#2\*\* which prover next\?[^]+To open a new one, say how you'll decide it after `resolves`\.$/)
  })

  it('should preview a bet without trading', async () => {
    const { robot } = state
    const { alice, bob } = users(robot)
    await say(robot, alice, OPEN)
    const sent = collect(robot)
    await say(robot, bob, 'preview 50 on yes #1')
    assert.equal(sent[0], 'Preview for #1 "will it snow?": D$50 on YES buys 83.17 shares (D$0.60 each).\nIf YES wins you get D$83.17, a D$33.17 profit. YES 50% → 70% ▁█\nNothing has been traded. `Dumbotheelephant bet 50 on yes #1` goes ahead.')
    assert.equal(market(robot).trades.length, 0)
    assert.equal(balance(robot, 'u2'), 1000)
    await say(robot, bob, 'bet 50 on yes #1')
    await say(robot, bob, 'preview sell all #1')
    assert.match(sent[2]!, /^Preview for #1 "will it snow\?": selling 83\.17 YES shares would fetch D\$50 \(D\$0\.60 each\)\.\nYES 70% → 50% .+\nNothing has been traded\.$/)
    assert.equal(market(robot).trades.length, 1)
  })

  it('should ask before a bet that swings the price', async () => {
    const { robot } = state
    delete process.env.MARKET_CONFIRM_MOVE
    const { alice, bob } = users(robot)
    await say(robot, alice, OPEN)
    const sent = collect(robot)
    await say(robot, bob, 'bet 200 on yes #1')
    assert.match(sent[0]!, /^⚠️ Hold on: D\$200 on YES in #1 buys [\d.]+ shares, and it would move YES from 50% to 93% in one go\.\nSay `yes` within a minute/)
    assert.equal(market(robot).trades.length, 0)
    await robot.adapter.say(bob, 'no', 'room')
    await tick()
    assert.equal(sent[1], 'Dropped, nothing was bought.')
    // nothing waiting, so chat goes unanswered
    await robot.adapter.say(bob, 'yes', 'room')
    await tick()
    assert.equal(sent.length, 2)
    await say(robot, bob, 'bet 200 on yes #1')
    await robot.adapter.say(bob, 'yes', 'room')
    await tick()
    assert.match(sent[3]!, /^Bought [\d.]+ YES shares on #1 for D\$200/)
    assert.equal(balance(robot, 'u2'), 800)
  })

  it('should ask before buying at the top, and let a confirmation lapse', async () => {
    const { robot } = state
    const { alice, bob, carol } = users(robot)
    await say(robot, alice, OPEN)
    await say(robot, bob, 'bet 500 on yes #1')
    const sent = collect(robot)
    const time = clock()
    await say(robot, carol, 'bet 50 on yes #1')
    assert.match(sent[0]!, /^⚠️ Hold on: D\$50 on YES in #1 buys 50\.\d+ shares, and at D\$1 a share you'd risk D\$50 to win D\$0\.\d+\./)
    time.advance(2 * MINUTE_MS)
    await robot.adapter.say(carol, 'yes', 'room')
    await tick()
    assert.equal(sent[1], 'That bet timed out. Say it again if you still want it.')
    assert.equal(balance(robot, 'u3'), 1000)
  })

  it('should stop buying at a price limit', async () => {
    const { robot } = state
    const { alice, bob } = users(robot)
    await say(robot, alice, OPEN)
    const sent = collect(robot)
    await say(robot, bob, 'bet 500 on yes #1 up to 60%')
    assert.match(sent[0]!, /^Stopped at your 60% limit, so D\$[\d.]+ of D\$500\. Bought/)
    const [trade] = market(robot).trades
    assert.ok(trade!.amount < 30 && trade!.p[0]! <= 0.6 && trade!.p[0]! > 0.59, JSON.stringify(trade))
    await say(robot, bob, 'bet 10 on yes #1 max 55%')
    assert.equal(sent[1], 'YES is already at 60% on #1, at or above your 55% limit. Nothing bought.')
  })

  it('should keep the reason with a bet', async () => {
    const { robot } = state
    const { alice, bob } = users(robot)
    await say(robot, alice, OPEN)
    const sent = collect(robot)
    await say(robot, bob, 'bet 50 on yes #1 because the *forecast* says so', 'other-room')
    assert.equal(market(robot).trades[0]!.note, 'the \\*forecast\\* says so')
    assert.equal(sent[1], '📈 #1 "will it snow?": YES 50% → 70% ▁█ after bob bet D$50 because the \\*forecast\\* says so.')
    await say(robot, bob, 'trades #1')
    assert.match(sent[2]!, /bob {2}bought .+ the \*forecast\* says so/)
  })

  it('should keep a ledger of everything that moves a balance', async () => {
    const { robot } = state
    process.env.MARKET_FEE = '0.1'
    const { alice, bob } = users(robot)
    await say(robot, alice, OPEN)
    await say(robot, bob, 'bet 50 on yes #1')
    await say(robot, bob, 'sell 10 yes #1')
    await say(robot, alice, 'resolve #1 yes')
    assert.deepEqual(ledgerOf(store(robot), 'u2').map(e => [e.kind, e.market]), [['start', undefined], ['bet', 1], ['sell', 1], ['payout', 1]])
    assert.deepEqual(ledgerOf(store(robot), 'u1').map(e => e.kind), ['start', 'ante', 'refund', 'fees'])
    assert.equal(ledgerOf(store(robot), 'u2').at(-1)!.balance, balance(robot, 'u2'))
    const sent = collect(robot)
    await say(robot, bob, 'ledger')
    const rows = sent[0]!.split('\n')
    assert.equal(rows[0], 'Your ledger, balance on the right:')
    assert.match(rows[2]!, /start +\+D\$1000 +D\$1000$/)
    assert.match(rows[3]!, /bought +#1 +[\d.]+ YES +−D\$50 +D\$950$/)
    assert.match(rows[5]!, /payout +#1 +YES +\+D\$[\d.]+ +D\$[\d.]+$/)
    await say(robot, bob, 'ledger #9')
    assert.equal(sent[1], 'Nothing on #9 has moved your balance.')
    await say(robot, member(robot, 'u9', 'dave'), 'ledger')
    assert.equal(sent[2], 'Nothing has moved your balance yet.')
  })

  it('should rebuild the ledger of an account older than it', async () => {
    const { robot } = state
    const { alice, bob } = users(robot)
    await say(robot, alice, OPEN)
    await say(robot, bob, 'bet 50 on yes #1')
    // as if tips and interest had come and gone unrecorded
    robot.brain.remove('g:g1:market:ledger:u2')
    robot.brain.set('g:g1:market:acct:u2', { ...robot.brain.get<object>('g:g1:market:acct:u2'), balance: 962.5 })
    const entries = ledgerOf(store(robot), 'u2')
    assert.deepEqual(entries.map(e => [e.kind, e.amount, e.balance]), [['start', 1000, 1000], ['adjust', 12.5, 1012.5], ['bet', -50, 962.5]])
    await say(robot, bob, 'bet 2.5 on yes #1')
    assert.deepEqual(ledgerOf(store(robot), 'u2').map(e => e.balance), [1000, 1012.5, 962.5, 960])
  })

  it('should keep the subject of a market from trading it', async () => {
    const { robot } = state
    const { alice, bob, carol } = users(robot)
    const sent = collect(robot)
    await say(robot, alice, 'market will bob forget the letter? about @bob resolves yes if no letter by friday')
    assert.equal(market(robot).subject, 'u2')
    assert.equal(market(robot).question, 'will bob forget the letter?')
    assert.match(sent[0]!, /\nAbout bob, who can't trade on it\.\n/)
    await say(robot, bob, 'bet 10 on no #1')
    assert.equal(sent[1], "#1 is about you, so you can't trade on it.")
    await say(robot, carol, 'bet 10 on no #1')
    assert.match(sent[2]!, /^Bought/)
  })

  it('should resolve by reply, by the only candidate or with the number last, and say what the judge held', async () => {
    const { robot } = state
    const { alice, bob } = users(robot)
    await say(robot, alice, OPEN)
    await say(robot, alice, 'bet 20 on no #1')
    await say(robot, bob, 'bet 30 on yes #1')
    const sent = collect(robot)
    await say(robot, bob, 'resolve yes')
    assert.equal(sent[0], "There's no market that fits. `Dumbotheelephant markets` lists the open ones.")
    await say(robot, alice, 'resolve yes')
    assert.match(sent[1]!, /\nPaid D\$[\d.]+ to 1 person\. Results: bob \+D\$[\d.]+, alice −D\$[\d.]+\.\nResolved by alice, who held [\d.]+ NO\.$/)
    await say(robot, alice, OPEN)
    await say(robot, alice, 'resolve n/a #2')
    assert.equal(market(robot, 2).outcome, 'na')
    // nothing left scheduled for them
    assert.deepEqual((robot.brain.get<{ data: { kind: string } }[]>('schedule:market') ?? []).map(j => j.data.kind), [])
  })

  it('should run the weekly tick for everyone when it is due', async () => {
    const { robot } = state
    Object.assign(process.env, { MARKET_TAX: '0.01', MARKET_FLOOR: '10' })
    const { alice, bob } = users(robot)
    robot.brain.emit('connected')
    await say(robot, alice, OPEN)
    await say(robot, bob, 'bet 100 on yes #1')
    const monday = weekStart(Date.now()) + 7 * DAY_MS
    const job = robot.brain.get<{ id: string, at: number }[]>('schedule:market')!.find(j => j.id === 'tick')!
    assert.equal(job.at, monday)
    mock.method(Date, 'now', () => monday + 1000)
    robot.brain.emit('connected')
    await tick(30)
    // taxed without anyone asking
    assert.equal(robot.brain.get<{ balance: number }>('g:g1:market:acct:u2')!.balance, 891.1)
    assert.deepEqual(ledgerOf(store(robot), 'u2').map(e => e.kind), ['start', 'bet', 'tax'])
    assert.equal(robot.brain.get<{ id: string, at: number }[]>('schedule:market')!.find(j => j.id === 'tick')!.at, monday + 7 * DAY_MS)
  })

  it('should mark what you hold and how much traded in the list', async () => {
    const { robot } = state
    const { alice, bob } = users(robot)
    await say(robot, alice, OPEN)
    await say(robot, bob, 'bet 50 on yes #1')
    const sent = collect(robot)
    await say(robot, bob, 'markets')
    assert.match(sent[0]!, /^#1 will it snow\? — YES 70% ▁█ · closes .+ · D\$50 by 1 · you hold 83\.17 YES$/)
  })

  it('should hear a command reply that does not name the bot', async () => {
    const { robot } = state
    const { alice, bob } = users(robot)
    sendReturnsIds(robot, 'm')
    await say(robot, alice, OPEN)
    const sent = collect(robot)
    const plain = async (to: string | undefined, text: string) => {
      withMessage(bob, { ...discordMessage('room', String(bob.id)), ...to ? { reference: { messageId: to } } : {} })
      await robot.adapter.say(bob, text, 'room')
      await tick()
      withMessage(bob, undefined)
    }
    await plain('m-1', 'bet 10 on yes')
    assert.match(sent[0]!, /^Bought 19\.09 YES shares on #1 for D\$10/)
    // chatter and unanchored replies stay unheard
    await plain('m-1', 'nice one')
    await plain('elsewhere', 'bet 10 on yes')
    await plain(undefined, 'bet 10 on yes')
    assert.equal(sent.length, 1)
  })
})

interface Outgoing {
  content: string
  components?: { components: { label: string, custom_id: string }[] }[]
  reply?: { messageReference: string }
  allowedMentions?: { users?: string[] }
  files?: { name: string }[]
}

interface Clicked {
  modal?: { custom_id: string, title: string, components: { components: { custom_id: string }[] }[] }
  replies: { content: string }[]
  edited: { content: string, files?: { name: string }[] }[]
  deleted: boolean
}

describe('Market controls', () => {
  const state = setupRobot('Market.ts', { envVars: ['OWNER_USER_ID', ...ENV], deferLoad: true })
  beforeEach(() => Object.assign(process.env, { MARKET_START: '1000', MARKET_LIQUIDITY: '100', MARKET_INTEREST: '0', MARKET_TAX: '0', MARKET_FEE: '0', MARKET_CONFIRM_MOVE: '1' }))

  // records sends, edits, reactions and dms
  const discord = async () => {
    const { robot } = state
    const outs: Outgoing[] = []
    const edits: (Outgoing & { id: string })[] = []
    const reacts: string[] = []
    const dms: { to: string, content: string }[] = []
    const client = await fakeClient(state, {
      channels: { cache: new Map<string, unknown>() },
      users: { fetch: async (to: string) => ({ send: async (o: { content: string }) => { dms.push({ to, content: o.content }) } }) }
    })
    inGuild(robot, 'g1', ['room'], 'casual')
    Object.assign(client.channels.cache.get('room') as object, {
      send: async (o: Outgoing | string) => {
        outs.push(typeof o === 'string' ? { content: o } : o)
        return { id: `c-${outs.length}`, react: async (emoji: string) => { reacts.push(emoji) } }
      },
      messages: { edit: async (id: string, o: Outgoing) => { edits.push({ id, ...o }) } }
    })
    return { client, outs, edits, reacts, dms, ...users(robot) }
  }

  const interact = async (client: EventEmitter, customId: string, userId: string, messageId: string | undefined, values?: Record<string, string>): Promise<Clicked> => {
    const calls: Clicked = { replies: [], edited: [], deleted: false }
    client.emit('interactionCreate', {
      customId,
      user: { id: userId },
      message: messageId ? { id: messageId } : null,
      isButton: () => !values,
      isModalSubmit: () => Boolean(values),
      fields: { getTextInputValue: (id: string) => values?.[id] ?? '' },
      showModal: async (modal: Clicked['modal']) => { calls.modal = modal },
      reply: async (o: { content: string }) => { calls.replies.push(o) },
      deferReply: async () => {},
      editReply: async (o: { content: string }) => { calls.edited.push(o) },
      deleteReply: async () => { calls.deleted = true }
    })
    await tick(30)
    return calls
  }

  const labels = (o: Outgoing): string[] => (o.components ?? []).flatMap(row => row.components.map(c => c.label))

  it('should open with a card that has buttons and reactions, and redraw it', async () => {
    const { robot } = state
    const { outs, edits, reacts, alice, bob } = await discord()
    await say(robot, alice, OPEN)
    assert.match(outs[0]!.content, /^🔮 \*\*#1\*\* will it snow\?/)
    assert.deepEqual(labels(outs[0]!), ['Bet YES', 'Bet NO', 'Sell', 'Chart', 'Trades', 'Watch'])
    assert.deepEqual(reacts, ['📈', '📜', '👀'])
    assert.equal(market(robot).anchor, 'c-1')
    await say(robot, bob, 'bet 50 on yes #1')
    // the answer hangs off the card, which now shows the new price
    assert.equal(outs[1]!.reply!.messageReference, 'c-1')
    assert.match(edits[0]!.content, /`YES 70%` ▁█\n`NO {2}30%` █▁\nby alice · D\$50 traded by 1 · /)
    assert.equal(edits[0]!.id, 'c-1')
    await say(robot, alice, 'close #1')
    assert.deepEqual(outs.at(-1)!.allowedMentions!.users, ['u1'])
    assert.deepEqual(labels(edits.at(-1)!), ['Chart', 'Trades', 'Watch'])
    const sent = collect(robot)
    await say(robot, bob, 'markets closed')
    assert.match(sent[0]!, /^\[#1\]\(<https:\/\/discord\.com\/channels\/g1\/room\/c-1>\) will it snow\?/)
  })

  it('should bet from a button through its form', async () => {
    const { robot } = state
    const { client, outs, alice, bob } = await discord()
    await say(robot, alice, OPEN)
    const clicked = await interact(client, 'ctl|market|yes', 'u2', 'c-1')
    assert.equal(clicked.modal!.custom_id, 'ctl|market|yes|c-1')
    assert.equal(clicked.modal!.title, 'Bet YES on #1')
    assert.deepEqual(clicked.modal!.components.map(row => row.components[0]!.custom_id), ['amount', 'limit', 'note'])
    const bad = await interact(client, 'ctl|market|yes|c-1', 'u2', undefined, { amount: 'lots' })
    assert.equal(bad.edited[0]!.content, '"lots" isn\'t an amount. Try something like 10 or 2.50.')
    const done = await interact(client, 'ctl|market|yes|c-1', 'u2', undefined, { amount: '50', note: 'a hunch' })
    assert.match(done.edited[0]!.content, /^Bought 83\.17 YES shares on #1 for D\$50/)
    assert.equal(balance(robot, 'u2'), 950)
    // the channel sees it under the card
    assert.equal(outs.at(-1)!.content, '📈 bob bet D$50 on YES because a hunch. YES 50% → 70% ▁█')
    assert.equal(outs.at(-1)!.reply!.messageReference, 'c-1')
    const sold = await interact(client, 'ctl|market|sell|c-1', 'u2', undefined, { what: 'all' })
    assert.match(sold.edited[0]!.content, /^Sold 83\.17 YES shares on #1 for D\$50/)
    assert.equal(balance(robot, 'u2'), 1000)
    assert.ok(bob)
  })

  it('should say a button trade where the button was pressed', async () => {
    const { robot } = state
    const { client, outs, edits, alice, bob } = await discord()
    const elsewhere: Outgoing[] = []
    inGuild(robot, 'g1', ['lounge'], 'casual')
    Object.assign(client.channels.cache.get('lounge') as object, {
      send: async (o: Outgoing) => { elsewhere.push(o); return { id: `e-${elsewhere.length}` } },
      messages: { edit: async (id: string, o: Outgoing) => { edits.push({ id, ...o }) } }
    })
    await say(robot, alice, OPEN)
    await say(robot, bob, 'market #1', 'lounge')
    assert.deepEqual(labels(elsewhere[0]!), ['Bet YES', 'Bet NO', 'Sell', 'Chart', 'Trades', 'Watch'])
    const before = outs.length
    await interact(client, 'ctl|market|no|e-1', 'u2', undefined, { amount: '10' })
    assert.equal(elsewhere[1]!.content, '💬 bob bet D$10 on NO. NO 50% → 55% ▄▅')
    assert.equal(elsewhere[1]!.reply!.messageReference, 'e-1')
    // both cards redrawn, nothing said back home
    assert.deepEqual(edits.map(e => e.id).sort(), ['c-1', 'e-1'])
    assert.equal(outs.length, before)
  })

  it('should answer buttons privately and reactions in the channel', async () => {
    const { robot } = state
    const { client, outs, alice, bob } = await discord()
    await say(robot, alice, OPEN)
    await say(robot, bob, 'bet 50 on yes #1')
    const before = outs.length
    const clicked = await interact(client, 'ctl|market|trades', 'u3', 'c-1')
    assert.match(clicked.edited[0]!.content, /^Trades on #1:\n```\n.+bob {2}bought/)
    assert.equal(outs.length, before)
    client.emit('messageReactionAdd', { emoji: { name: '📜' }, message: { id: 'c-2', channelId: 'room' } }, { id: 'u3', bot: false })
    await tick(30)
    assert.match(outs.at(-1)!.content, /^Trades on #1:/)
    assert.equal(outs.at(-1)!.reply!.messageReference, 'c-2')
    // too soon to say it again
    client.emit('messageReactionAdd', { emoji: { name: '📜' }, message: { id: 'c-2', channelId: 'room' } }, { id: 'u1', bot: false })
    await tick(30)
    assert.equal(outs.length, before + 1)
    const lost = await interact(client, 'ctl|market|trades', 'u3', 'nope')
    assert.match(lost.replies[0]!.content, /too old/)
  })

  it('should dm the people following a market', async () => {
    const { robot } = state
    const { client, dms, alice, bob, carol } = await discord()
    await say(robot, alice, OPEN)
    await say(robot, bob, 'bet 30 on yes #1')
    client.emit('messageReactionAdd', { emoji: { name: '👀' }, message: { id: 'c-1', channelId: 'room' } }, { id: 'u3', bot: false })
    await tick(30)
    assert.deepEqual(watching(market(robot)), ['u2', 'u3'])
    await say(robot, alice, 'bet 60 on no #1')
    assert.deepEqual(dms.map(d => d.to), ['u2', 'u3'])
    assert.match(dms[0]!.content, /^🔔 #1 "will it snow\?": NO \d+% → \d+% .+ after alice bet D\$60\.\nhttps:\/\/discord\.com\/channels\/g1\/room\/c-1$/)
    client.emit('messageReactionRemove', { emoji: { name: '👀' }, message: { id: 'c-1', channelId: 'room' } }, { id: 'u3', bot: false })
    await say(robot, bob, 'unwatch #1')
    assert.deepEqual(watching(market(robot)), ['u1'])
    await say(robot, carol, 'watch #1')
    dms.length = 0
    await say(robot, alice, 'resolve #1 yes')
    assert.deepEqual(dms.map(d => d.to), ['u3'])
    assert.match(dms[0]!.content, /^🔔 #1 "will it snow\?" resolved \*\*YES\*\*\.\n/)
  })
})

describe('Market trading window', () => {
  const state = setupRobot('Market.ts', { envVars: ENV })
  beforeEach(() => inGuild(state.robot, 'g1', ['room'], 'casual'))

  it('should stop trading on a self-settling market ahead of its deadline', async () => {
    const { robot } = state
    const now = Date.now()
    const auto = { ...newMarket({ id: 1, question: 'Will alice log 2 wins?', options: ['YES', 'NO'], creatorId: 'u1', space: 'g:g1', room: 'room', createdAt: now, closesAt: now + 10 * HOUR_MS, oracle: { kind: 'wins', params: { userId: 'u1', count: 2 } } }) }
    saveMarket(store(robot), auto)
    assert.equal(tradingEnds(auto), now + 8 * HOUR_MS)
    assert.equal(tradingEnds({ ...auto, closesAt: now + 30 * DAY_MS }), now + 29 * DAY_MS)
    assert.equal(tradingEnds({ ...auto, oracle: undefined }), auto.closesAt)
    const bob = member(robot, 'u2', 'bob')
    const sent = collect(robot)
    await say(robot, bob, 'bet 5 on yes #1')
    assert.match(sent[0]!, /^Bought/)
    mock.method(Date, 'now', () => now + 9 * HOUR_MS)
    await say(robot, bob, 'bet 5 on yes #1')
    assert.match(sent[1]!, /^Trading on #1 has stopped\. It settles itself after <t:\d+:f>\.$/)
  })
})

describe('Usage', () => {
  const state = setupRobot(['Usage.ts', 'Market.ts'], { owner: 'u1' })
  beforeEach(() => inGuild(state.robot, 'g1', ['room'], 'casual'))

  it('should count commands and misses by id, for the owner', async () => {
    const { robot } = state
    const { alice, bob } = users(robot)
    await say(robot, bob, 'markets')
    await say(robot, bob, 'bet 5 on yes #4')
    await say(robot, bob, 'markets')
    assert.deepEqual(usageFor(robot), { 'market.list': 2, 'market.bet': 1, 'market.fallback': 1, 'market.miss.unknown': 1 })
    const sent = collect(robot)
    await say(robot, bob, 'usage')
    assert.equal(sent[0], 'Only my owner can do that.')
    await say(robot, alice, 'usage market.miss')
    assert.match(sent[1]!, /^Usage in \d{4}-\d\d:\n```\nmarket\.miss\.unknown {2}1\n```$/)
  })
})
