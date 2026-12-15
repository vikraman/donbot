// Description:
//   Play-money prediction markets. Trade donbucks (D$) on questions; the prices are the server's forecast.
//
// Commands:
//   hubot market <question> [| <option> | <option> ...] resolves <how you'll decide> [closes <when>] - Opens a yes/no market, or one with up to 10 options. Closes in a week unless you say when. Your ante funds it: you get back what traders don't win, plus a bonus per trader.
//   hubot market bee <user> <goal> [closes <when>] - A market that settles itself: does <user> stay on track on a subscribed Beeminder goal?
//   hubot market pr <owner/repo#n> [closes <when>] - Settles itself: does the pull request merge before the close?
//   hubot market focus <user> <N>h [closes <when>] - Settles itself: does <user> log N hours of focus?
//   hubot market wins <user> <N> [closes <when>] - Settles itself: does <user> log N wins?
//   hubot market standup <N> [closes <when>] - Settles itself: do N people check in at standup in this channel?
//   hubot market help - Explains how shares, prices and payouts work.
//   hubot markets [mine|closed|resolved] - Lists markets, open ones by default.
//   hubot market #<id> - Shows a market's prices, price history, top holders and your position.
//   hubot market #<id> trades [all] - Lists recent trades: who, which side, how much, and how the price moved. `all` attaches every one.
//   hubot market #<id> chart [svg] - Draws the price history as an image.
//   hubot bet <amount> on <outcome> #<id> - Buys shares of <outcome> (or: buy). Each share pays D$1 if it happens. Amounts take up to 2 decimals.
//   hubot sell <shares|D$amount|all> <outcome> #<id> - Sells shares back at the current price: a number of shares, enough to raise D$amount, or `sell all #<id>` for everything you hold there.
//   hubot close #<id> - Stops trading early (creator or a server admin).
//   hubot resolve #<id> <outcome|n/a> - Settles a market (creator or a server admin, who can also re-resolve). n/a refunds everyone. Unresolved 14 days after closing, it's void.
//   hubot balance - Shows your donbucks.
//   hubot tip <user> <amount> [for <reason>] - Gives someone donbucks, up to a weekly cap. You both need to have traded.
//   hubot portfolio [user] - Lists open positions and what they're worth now.
//   hubot market leaderboard [profit|calibration] - Ranks traders by profit, or by Brier score (lower is better).
//   hubot market calibration - Shows how often outcomes priced at each level happened.
//
// Configuration:
//   MARKET_LIQUIDITY - LMSR liquidity at the starting balance; higher means prices move less per trade. Doubles each time the median player's worth does. Defaults to 20.
//   MARKET_START - Donbucks a newcomer starts with. Defaults to 100.
//   MARKET_INTEREST - Weekly interest on what's at risk in markets still trading. Defaults to 0.01.
//   MARKET_TAX - Weekly tax on cash above the floor. Defaults to 0.01.
//   MARKET_FLOOR - Anyone worth less is topped up to this each Monday. Defaults to 10.
//   MARKET_TIP_CAP - Most anyone can tip in a week. Defaults to 25.
//   MARKET_CREATOR_BONUS - Paid to a market's creator per trader when it resolves, up to the ante. Defaults to 1.
//   GITHUB_TOKEN - Used to check pull request markets.
//

import type { Robot, Response } from 'hubot'
import sharp from 'sharp'

import { logEvent } from './lib/eventLog.ts'
import { defineFeature } from './lib/features.ts'
import { defineLines } from './lib/lines.ts'
import {
  YES_NO, allMarkets, balanceFloor, brier, buy, cents, credit, floorCents, forecastOf, formatMoney, formatPrice, formatShares,
  MAX_TRADES, formatSigned, getAccount, getMarket, hasAccount, hasTraded, subjectOf, creatorBonus, idleTax, interestRate, isBinary, ledger, matchOutcome, newMarket, nextMarketId, percent, positionValue, pricesOf, profits,
  everyMarket, marketLiquidity, positionsByUser, saveMarket, sell, settle, sparkline, startingBalance, tip, tipCap, tipsLeft
} from './lib/market.ts'
import type { Market, Outcome } from './lib/market.ts'
import { proceedsFor, sharesToRaise } from './lib/lmsr.ts'
import { chartSvg, tradeRows } from './lib/marketChart.ts'
import { required } from './lib/match.ts'
import { findUser, mentionFor } from './lib/mention.ts'
import { MAX_ORACLE_MS, matchOracle, oracleFor } from './lib/oracles.ts'
import type { Verdict } from './lib/oracles.ts'
import { plain } from './lib/markdown.ts'
import { canManage as mayManage } from './lib/permissions.ts'
import { policyFor, type RawLike } from './lib/policy.ts'
import { postFiles, postToRoom } from './lib/rooms.ts'
import { scheduler } from './lib/schedule.ts'
import { membersOf, spaceOfScope, storeFor, type SpaceId, type SpaceStore } from './lib/spaces.ts'
import { DAY_MS, HOUR_MS, MINUTE_MS, formatWhen } from './lib/time.ts'
import { userTz } from './lib/timezone.ts'
import { parseWhen } from './lib/when.ts'

defineFeature({ id: 'market', label: 'Prediction markets', level: 'casual', help: ['hubot market', 'hubot bet', 'hubot sell', 'hubot close', 'hubot resolve', 'hubot balance', 'hubot tip', 'hubot portfolio'] })

interface MarketJob {
  id: number
  space: SpaceId
  kind: 'close' | 'nag' | 'oracle' | 'void'
}

const DEFAULT_CLOSE_MS = 7 * DAY_MS
const MIN_CLOSE_MS = 5 * MINUTE_MS
const MAX_CLOSE_MS = 365 * DAY_MS
const MAX_QUESTION = 200
const MAX_OPTION = 60
const MAX_CRITERIA = 300
const MAX_REASON = 200
const MAX_OPTIONS = 10
const MAX_OPEN = 10
const MIN_TRADE = 0.01
// one trade moving a price this far is news
const BIG_MOVE = 0.15
// a winner priced this low at close is an upset
const UPSET = 0.2
const NAG_AFTER = [DAY_MS, 3 * DAY_MS]
// unresolved this long after closing, it's void
const VOID_AFTER_MS = 14 * DAY_MS
const MIN_CALIBRATED = 3
const MAX_LISTED = 15
const TREND_WIDTH = 12
const SUMMARY_WIDTH = 6
const SHOWN_TRADES = 15
const MAX_NAME = 16
const ORACLE_RECHECK_MS = 30 * MINUTE_MS
// past the bee derail wait, with room for a poll
const ORACLE_GIVE_UP_MS = 2 * DAY_MS + HOUR_MS

const resolvedLine = defineLines('market.resolved', {
  fallback: [
    'And the answer is {outcome}.',
    'Settled: {outcome}.',
    '{outcome} it is.',
    'The oracle has spoken: {outcome}.',
    'Done and dusted: {outcome}.',
    'Pencils down. {outcome}.'
  ],
  ai: { about: 'a short line announcing which outcome a play-money prediction market resolved to', slots: ['outcome', 'question'] }
})

const upsetLine = defineLines('market.upset', {
  fallback: [
    '😱 Upset! Only {odds} said {outcome}.',
    'Nobody saw that coming: {outcome}, priced at {odds}.',
    'The crowd had {outcome} at {odds}. The crowd was wrong.',
    '{outcome} at {odds}! Somebody is buying the next round.',
    'Long shot lands: {outcome} from {odds}.'
  ],
  ai: { about: 'a short excited line about a prediction market upset, where the outcome that happened was priced as unlikely', slots: ['outcome', 'odds', 'question'] }
})

const ID = String.raw`#(\d+)`
const AMOUNT = String.raw`(\d+(?:\.\d{1,2})?|\.\d{1,2})`
const BET = String.raw`(?:bet|buy) (?:D\$)?${AMOUNT}\s*(?:D\$|donbucks?)? (?:on )?(.+?)\s+(?:in |on )?${ID}$`
// shares, or D$ to raise
const SELL = String.raw`sell (all|(D\$)?${AMOUNT}(\s*(?:D\$|donbucks?))?)(?: (.+?))?\s+(?:in |of |on )?${ID}$`

// "friday" alone means the end of that day
const parseClose = (text: string, tz: string, now: number): number | undefined => {
  const when = parseWhen(text, tz, now, { defaultClock: { hour: 23, minute: 59 } })
  return when && !when.repeat ? when.at : undefined
}

const label = (market: Market, outcome: Outcome): string => outcome === 'na' ? 'N/A' : market.options[outcome]!

const rate = (r: number): string => `${Number((r * 100).toFixed(2))}%`

const traderCount = (market: Market): string => {
  const n = Object.keys(market.holdings).filter(id => id !== market.creatorId).length
  return n === 1 ? '1 trader' : `${n} traders`
}

// a price move and its history, one short line
const trend = (market: Market, i: number, before: number): string =>
  `${market.options[i]} ${percent(before)} → ${percent(pricesOf(market)[i]!)} ${spark(market, i)}`

// an outcome's price history
const spark = (market: Market, i: number, width = TREND_WIDTH): string => sparkline(market.history.map(h => h.p[i]!), width)

// sparks once there's history
const priceSummary = (market: Market): string => {
  const p = pricesOf(market)
  const width = market.options.length > 2 ? SUMMARY_WIDTH : TREND_WIDTH
  // no is yes upside down
  const sparked = (i: number): boolean => market.history.length > 1 && !(isBinary(market) && i === 1)
  return market.options.map((o, i) => `${o} ${percent(p[i]!)}${sparked(i) ? ` ${spark(market, i, width)}` : ''}`).join(' · ')
}

export default async (robot: Robot) => {
  // skipped where markets are off by now
  const post = (market: Market, text: string): Promise<unknown> => postToRoom(robot, market.room, text, 'market')

  // display name, no ping
  const nameIn = (space: SpaceId, id: string): string => plain(membersOf(robot, space)[id]?.name ?? robot.brain.data.users[id]?.name ?? 'someone')

  // for code blocks, where escapes show
  const rawName = (space: SpaceId, id: string): string => {
    const name = membersOf(robot, space)[id]?.name ?? robot.brain.data.users[id]?.name ?? 'someone'
    return name.length > MAX_NAME ? `${name.slice(0, MAX_NAME - 1)}…` : name
  }

  const voidsOn = (market: Market): string => formatWhen(market.closesAt + VOID_AFTER_MS, userTz(robot, market.creatorId))

  const jobs = scheduler<MarketJob>(robot, 'market', async job => {
    const market = getMarket(storeFor(robot, job.data.space), job.data.id)
    if (!market) return
    if (job.data.kind === 'close' && market.status === 'open') await (market.oracle ? consult(market) : closeMarket(market))
    if (job.data.kind === 'oracle' && market.status === 'closed') await consult(market)
    if (job.data.kind === 'nag' && market.status === 'closed') {
      await post(market, `⏰ ${mentionFor({ id: market.creatorId })}, market #${market.id} "${market.question}" is still waiting for an answer: \`${robot.name} resolve #${market.id} <outcome|n/a>\`. If it's still open ${voidsOn(market)}, I'll call it void.`)
    }
    if (job.data.kind === 'void' && market.status === 'closed') {
      await post(market, `⌛ Nobody resolved #${market.id} within ${VOID_AFTER_MS / DAY_MS} days of closing, so it's void.\n${resolveMarket(market, 'na', 'timeout')}`)
    }
  })

  const announce = async (market: Market, text: string, fromRoom?: string) => {
    if (fromRoom !== market.room) await post(market, text)
  }

  const closeMarket = async (market: Market, now = Date.now()) => {
    const store = storeFor(robot, market.space)
    if (market.closeJob) jobs.remove(market.closeJob)
    const closed: Market = { ...market, status: 'closed', closesAt: Math.min(market.closesAt, now), closePrices: pricesOf(market), closeJob: undefined }
    saveMarket(store, closed)
    if (market.oracle) {
      await post(market, `🔒 Market #${market.id} "${market.question}" closed at ${priceSummary(closed)}. I'll settle it once the data is in.`)
      return closed
    }
    for (const after of NAG_AFTER) jobs.add({ at: closed.closesAt + after, tz: 'UTC', data: { id: market.id, space: market.space, kind: 'nag' } })
    jobs.add({ at: closed.closesAt + VOID_AFTER_MS, tz: 'UTC', data: { id: market.id, space: market.space, kind: 'void' } })
    await post(market, `🔒 Market #${market.id} "${market.question}" closed at ${priceSummary(closed)}. ${mentionFor({ id: market.creatorId })}, \`${robot.name} resolve #${market.id} <outcome|n/a>\` once you know${market.criteria ? ` (it resolves ${market.criteria})` : ''}.`)
    return closed
  }

  // by space and id
  const consulting = new Set<string>()

  // settles from the data when it can, else closes on time and keeps checking
  const consult = async (market: Market, now = Date.now()) => {
    const key = `${market.space}#${market.id}`
    if (consulting.has(key)) return
    consulting.add(key)
    const store = storeFor(robot, market.space)
    try {
      let verdict: Verdict
      try {
        verdict = await oracleFor(market.oracle!.kind)?.check(robot, market, now)
      } catch (error) {
        robot.logger.warn(`market: checking #${market.id} failed: ${String(error)}`)
      }
      // trades may have landed while checking
      let fresh = getMarket(store, market.id)
      if (!fresh || fresh.status === 'resolved' || fresh.oracleGaveUp) return
      if (verdict) {
        await post(fresh, resolveMarket(fresh, verdict === 'yes' ? 0 : 1, 'oracle', now))
        return
      }
      if (now < fresh.closesAt) return
      if (fresh.status === 'open') fresh = await closeMarket(fresh, now)
      if (now - fresh.closesAt >= ORACLE_GIVE_UP_MS) {
        saveMarket(store, { ...fresh, oracleGaveUp: true })
        jobs.add({ at: fresh.closesAt + VOID_AFTER_MS, tz: 'UTC', data: { id: fresh.id, space: fresh.space, kind: 'void' } })
        await post(fresh, `🤷 I couldn't settle #${fresh.id} "${fresh.question}" from the data. ${mentionFor({ id: fresh.creatorId })}, please \`${robot.name} resolve #${fresh.id} <yes|no|n/a>\` by ${voidsOn(fresh)}.`)
        return
      }
      jobs.add({ id: `oracle-${fresh.space}-${fresh.id}`, at: now + ORACLE_RECHECK_MS, tz: 'UTC', data: { id: fresh.id, space: fresh.space, kind: 'oracle' } })
    } finally {
      consulting.delete(key)
    }
  }

  // other scripts emit this after logging something an auto market might watch; dms and no space mean every guild
  robot.on('market:check', (kind?: string, space?: SpaceId) => {
    for (const market of everyMarket(robot, space?.startsWith('dm:') ? undefined : space)) {
      if (market.oracle && market.status !== 'resolved' && !market.oracleGaveUp && (!kind || market.oracle.kind === kind)) void consult(market)
    }
  })

  // pays out, undoing an earlier resolution first
  const resolveMarket = (market: Market, outcome: Outcome, by: string, now = Date.now()): string => {
    const store = storeFor(robot, market.space)
    if (market.closeJob) jobs.remove(market.closeJob)
    if (market.status === 'resolved' && market.payouts) {
      const undo = ledger(market, { payouts: market.payouts, creatorRefund: market.creatorRefund ?? 0, creatorBonus: market.creatorBonus ?? 0 }, -1)
      for (const [userId, amount] of Object.entries(undo)) credit(store, userId, amount)
    }
    const settlement = settle(market, outcome)
    for (const [userId, amount] of Object.entries(ledger(market, settlement))) credit(store, userId, amount)
    const closePrices = market.closePrices ?? pricesOf(market)
    const resolved: Market = {
      ...market,
      status: 'resolved',
      closesAt: Math.min(market.closesAt, now),
      closePrices,
      closeJob: undefined,
      outcome,
      resolvedAt: now,
      resolvedBy: by,
      payouts: settlement.payouts,
      creatorRefund: settlement.creatorRefund,
      creatorBonus: settlement.creatorBonus
    }
    saveMarket(store, resolved)

    const head = `#${market.id} "${market.question}"`
    if (outcome === 'na') {
      logEvent(robot, 'market', { room: market.room, space: market.space, id: market.id, question: market.question, outcome: 'N/A' })
      return `↩️ Market ${head} resolved N/A. Everyone got their donbucks back.`
    }
    const odds = closePrices[outcome]!
    const made = Object.entries(profits(resolved)).filter(([userId]) => market.holdings[userId]).sort((a, b) => b[1] - a[1])
    const top = made[0] && made[0][1] > 0 ? made[0] : undefined
    logEvent(robot, 'market', { room: market.room, space: market.space, id: market.id, question: market.question, outcome: label(market, outcome), odds, topId: top?.[0], topProfit: top?.[1] })
    const vars = { outcome: `**${label(market, outcome)}**`, odds: percent(odds), question: market.question }
    const line = odds <= UPSET ? upsetLine(vars, { room: market.room }) : resolvedLine(vars, { room: market.room })
    const paid = Object.values(settlement.payouts).filter(x => x > 0)
    const total = paid.reduce((sum, x) => sum + x, 0)
    const payout = paid.length
      ? `Paid ${formatMoney(total)} to ${paid.length === 1 ? '1 person' : `${paid.length} people`}.${top ? ` Biggest win: ${nameIn(market.space, top[0])} ${formatSigned(top[1])}.` : ''}`
      : 'Nobody held the winning side.'
    const bonus = settlement.creatorBonus ? `\n${nameIn(market.space, market.creatorId)} gets ${formatMoney(settlement.creatorBonus)} for drawing ${traderCount(market)}.` : ''
    return `✅ Market ${head} resolved. ${line} (It closed at ${percent(odds)} ${spark(market, outcome)}.)\n${payout}${bonus}`
  }

  // markets live in servers; each server has its own
  const guildStore = async (res: Response): Promise<SpaceStore | undefined> => {
    const scope = policyFor(robot).scopeOf(res.message.room, res.message.user?.message as RawLike | undefined)
    if (scope.kind === 'guild') return storeFor(robot, spaceOfScope(scope))
    await res.send('Markets only run in Discord servers. Try this in a channel there.')
    return undefined
  }

  const lookup = async (res: Response, store: SpaceStore, id: string): Promise<Market | undefined> => {
    const market = getMarket(store, Number(id))
    if (!market) await res.send(`There's no market #${id}.`)
    return market
  }

  const tradable = async (res: Response, market: Market): Promise<boolean> => {
    if (market.status === 'open' && Date.now() < market.closesAt) return true
    await res.send(`Market #${market.id} is ${market.status === 'resolved' ? 'resolved' : 'closed'}, so no more trading.`)
    return false
  }

  const canManage = (res: Response, market: Market): boolean => res.message.user.id === market.creatorId || mayManage(res, 'guild')

  const automatic = (market: Market): boolean => Boolean(market.oracle) && !market.oracleGaveUp

  // "market is down today" is Roles' business; a ? or resolves makes it a question
  robot.respond(/market (?!#?\d+(?:$|\s+(?:trades|chart|graph)\b)|help$|leaderboard(?: \w+)?$|calibration$|(?:is|are|was|were) (?!.*(?:\?|\sresolves?\s)))(.+)$/i, { id: 'market.create' }, async res => {
    const store = await guildStore(res)
    if (!store) return
    const userId = res.message.user.id
    const now = Date.now()
    const tz = userTz(robot, userId)
    let text = required(res.match, 1).trim()

    let closesAt = now + DEFAULT_CLOSE_MS
    const closing = text.match(/^(.*\S)\s+closes\s+(.+)$/i)
    if (closing) {
      const at = parseClose(required(closing, 2), tz, now)
      if (at === undefined) {
        await res.send(`I don't understand "${closing[2]}". Try \`closes in 3 days\`, \`closes friday\` or \`closes tomorrow at 5pm\`.`)
        return
      }
      closesAt = at
      text = required(closing, 1)
    }
    if (closesAt - now < MIN_CLOSE_MS) {
      await res.send('Give it at least 5 minutes before it closes.')
      return
    }
    if (closesAt - now > MAX_CLOSE_MS) {
      await res.send('Markets can stay open for at most a year.')
      return
    }

    const auto = matchOracle(text)
    let criteria: string | undefined
    if (!auto) {
      // first "resolves", so the criteria may say it again
      const resolving = text.match(/^(.*?\S)\s+resolves?\s+(.+)$/i)
      if (!resolving) {
        await res.send(`Say how you'll decide it, after \`resolves\`: \`${robot.name} market will it snow this week? resolves yes if Heathrow records snowfall closes sunday\``)
        return
      }
      text = required(resolving, 1)
      criteria = plain(required(resolving, 2))
      if (criteria.length > MAX_CRITERIA) {
        await res.send(`Keep the resolution under ${MAX_CRITERIA} characters.`)
        return
      }
    }
    let made: { params: Record<string, string | number>, question: string } | undefined
    if (auto) {
      if (closesAt - now > MAX_ORACLE_MS) {
        await res.send('Markets that settle themselves can run for at most 30 days.')
        return
      }
      const result = await auto.spec.create(robot, auto.match, { space: store.space, room: res.message.room, now, closesAt })
      if (typeof result === 'string') {
        await res.send(result)
        return
      }
      made = result
    }

    const [question = '', ...given] = made ? [made.question] : text.split('|').map(s => plain(s.trim()))
    if (!question || given.some(o => !o)) {
      await res.send(`Usage: \`${robot.name} market <question> [| <option> | <option> ...] resolves <how you'll decide> [closes <when>]\``)
      return
    }
    if (question.length > MAX_QUESTION) {
      await res.send(`Keep the question under ${MAX_QUESTION} characters.`)
      return
    }
    if (given.length === 1 || given.length > MAX_OPTIONS) {
      await res.send(`A market needs no options (yes/no) or between 2 and ${MAX_OPTIONS}.`)
      return
    }
    if (given.some(o => o.length > MAX_OPTION) || new Set(given.map(o => o.toLowerCase())).size !== given.length) {
      await res.send(`Options need to be different and under ${MAX_OPTION} characters each.`)
      return
    }
    const open = allMarkets(store).filter(m => m.creatorId === userId && m.status !== 'resolved').length
    if (open >= MAX_OPEN && !mayManage(res, 'guild')) {
      await res.send(`You already have ${open} unresolved markets. Resolve some first.`)
      return
    }

    const options = given.length ? given : YES_NO
    const draft = newMarket({ id: 0, question, options, creatorId: userId, space: store.space, room: res.message.room, createdAt: now, closesAt, b: marketLiquidity(store, now) })
    const account = getAccount(store, userId, now)
    if (account.balance < draft.ante) {
      await res.send(`Opening a market takes ${formatMoney(draft.ante)} and you have ${formatMoney(account.balance)}.`)
      return
    }
    const market: Market = { ...draft, id: nextMarketId(store), criteria, oracle: auto && made ? { kind: auto.spec.kind, params: made.params } : undefined }
    market.closeJob = jobs.add({ at: closesAt, tz: 'UTC', data: { id: market.id, space: market.space, kind: 'close' } }).id
    saveMarket(store, market)
    credit(store, userId, -market.ante, now)
    const example = isBinary(market) ? 'yes' : market.options[0]!.toLowerCase()
    await res.send([
      `🔮 Market #${market.id} is open: "${question}"`,
      ...criteria ? [`Resolves ${criteria}`] : [],
      priceSummary(market),
      `Closes ${formatWhen(closesAt, tz, now)}. You put up ${formatMoney(market.ante)} to seed it. You get back whatever the traders don't win (less if they call it right, more if they don't), plus ${formatMoney(creatorBonus())} per trader up to the ante.${market.oracle ? ' I settle this one myself from the data.' : ''}`,
      `Each share pays ${formatMoney(1)} if its answer wins, and its price is the odds. Trade with \`${robot.name} bet <amount> on ${example} #${market.id}\`, or see \`${robot.name} market help\`.`
    ].join('\n'))
  })

  robot.respond(new RegExp(`market #?(\\d+)$`, 'i'), { id: 'market.show' }, async res => {
    const store = await guildStore(res)
    if (!store) return
    const market = await lookup(res, store, required(res.match, 1))
    if (!market) return
    const userId = res.message.user.id
    const tz = userTz(robot, userId)
    const p = pricesOf(market)
    const width = Math.max(...market.options.map(o => o.length))
    const rows = market.options.map((o, i) =>
      `\`${o.padEnd(width)} ${percent(p[i]!).padStart(4)}\` ${sparkline(market.history.map(h => h.p[i]!))}`)
    const status = market.status === 'resolved'
      ? `resolved **${label(market, market.outcome!)}**`
      : market.status === 'closed' ? `closed ${formatWhen(market.closesAt, tz)}, waiting to resolve` : `closes ${formatWhen(market.closesAt, tz)}`
    const settles = automatic(market) ? ', settles itself' : ''
    const volume = market.trades.reduce((sum, t) => sum + Math.abs(t.amount), 0)
    const holders = Object.entries(market.holdings)
      .map(([id, h]) => ({ id, i: h.shares.indexOf(Math.max(...h.shares)), shares: Math.max(...h.shares) }))
      .filter(h => h.shares >= 0.05)
      .sort((a, b) => b.shares - a.shares)
      .slice(0, 5)
    const mine = market.holdings[userId]
    const lines = [
      `🔮 #${market.id} ${market.question}`,
      `by ${nameIn(market.space, market.creatorId)}, ${status}${settles}`,
      ...market.criteria ? [`Resolves ${market.criteria}`] : [],
      ...rows,
      `Volume ${formatMoney(volume)} from ${Object.keys(market.holdings).length === 1 ? '1 trader' : `${Object.keys(market.holdings).length} traders`}.`
    ]
    if (holders.length) lines.push(`Top holders: ${holders.map(h => `${nameIn(market.space, h.id)} ${formatShares(h.shares)} ${market.options[h.i]}`).join(', ')}`)
    if (mine && mine.shares.some(s => s >= 0.05)) {
      const held = mine.shares.flatMap((s, i) => s >= 0.05 ? [`${formatShares(s)} ${market.options[i]}`] : [])
      const pays = mine.shares.flatMap((s, i) => s >= 0.05 ? [`${formatMoney(floorCents(s))} if ${market.options[i]} wins`] : [])
      const worth = market.status === 'resolved' ? '' : ` Worth ${formatMoney(positionValue(market, mine))} at today's prices; pays ${pays.join(', ')}.`
      lines.push(`You hold ${held.join(' and ')}, paid ${formatMoney(mine.spent)}.${worth}`)
    }
    if (market.trades.length) lines.push(`\`${robot.name} market #${market.id} chart\` draws it, \`trades\` lists who traded.`)
    await res.send(lines.join('\n'))
  })

  robot.respond(/market #?(\d+) trades( all)?$/i, { id: 'market.trades' }, async res => {
    const store = await guildStore(res)
    if (!store) return
    const market = await lookup(res, store, required(res.match, 1))
    if (!market) return
    const rows = tradeRows(market, id => rawName(store.space, id), userTz(robot, res.message.user.id))
    if (rows.length === 0) {
      await res.send(`No trades on #${market.id} yet.`)
      return
    }
    const capped = market.trades.length >= MAX_TRADES ? ` (I keep the last ${MAX_TRADES})` : ''
    if (res.match[2] && rows.length > SHOWN_TRADES) {
      await postFiles(robot, res.message.room, `All ${rows.length} trades on #${market.id}${capped}:`, [{ data: new TextEncoder().encode(`${rows.join('\n')}\n`), name: `market-${market.id}-trades.txt` }])
      return
    }
    const shown = rows.slice(-SHOWN_TRADES)
    const head = shown.length < rows.length
      ? `Last ${shown.length} of ${rows.length} trades on #${market.id}${capped}. \`${robot.name} market #${market.id} trades all\` has the rest.`
      : `Trades on #${market.id}:`
    await res.send([head, '```', ...shown, '```'].join('\n'))
  })

  robot.respond(/market #?(\d+) (?:chart|graph)(?: (png|svg))?$/i, { id: 'market.chart' }, async res => {
    const store = await guildStore(res)
    if (!store) return
    const market = await lookup(res, store, required(res.match, 1))
    if (!market) return
    const kind = (res.match[2] ?? 'png').toLowerCase()
    try {
      const svg = chartSvg(market, userTz(robot, res.message.user.id))
      // 2x for sharp text
      const data = kind === 'svg' ? new TextEncoder().encode(svg) : new Uint8Array(await sharp(Buffer.from(svg), { density: 144 }).png().toBuffer())
      await postFiles(robot, res.message.room, '', [{ data, name: `market-${market.id}.${kind}` }])
    } catch (error) {
      robot.logger.error(`market: drawing #${market.id} failed: ${String(error)}`)
      await res.send(`I couldn't draw #${market.id}.`)
    }
  })

  robot.respond(/markets(?: (mine|closed|resolved|all))?$/i, { id: 'market.list' }, async res => {
    const store = await guildStore(res)
    if (!store) return
    const filter = (res.match[1] ?? 'open').toLowerCase()
    const userId = res.message.user.id
    const tz = userTz(robot, userId)
    const markets = allMarkets(store).filter(m =>
      filter === 'all' ? true
        : filter === 'mine' ? m.creatorId === userId || Boolean(m.holdings[userId])
          : m.status === filter)
    if (markets.length === 0) {
      await res.send(filter === 'open' ? `No open markets. Start one with \`${robot.name} market <question>\`.` : `No ${filter} markets.`)
      return
    }
    const sorted = filter === 'open' ? [...markets].sort((a, b) => a.closesAt - b.closesAt) : [...markets].reverse()
    const lines = sorted.slice(0, MAX_LISTED).map(m => {
      const p = pricesOf(m)
      const i = isBinary(m) ? 0 : p.indexOf(Math.max(...p))
      const lead = `${m.options[i]} ${percent(p[i]!)}${m.history.length > 1 ? ` ${spark(m, i)}` : ''}`
      const tail = m.status === 'resolved' ? `→ ${label(m, m.outcome!)}` : m.status === 'closed' ? 'closed' : `closes ${formatWhen(m.closesAt, tz)}`
      return `#${m.id} ${m.question} — ${lead} · ${tail}`
    })
    if (sorted.length > MAX_LISTED) lines.push(`…and ${sorted.length - MAX_LISTED} more`)
    await res.send(lines.join('\n'))
  })

  robot.respond(new RegExp(BET, 'i'), { id: 'market.bet' }, async res => {
    const store = await guildStore(res)
    if (!store) return
    const userId = res.message.user.id
    const amount = cents(Number(required(res.match, 1)))
    const market = await lookup(res, store, required(res.match, 3))
    if (!market || !await tradable(res, market)) return
    const outcome = matchOutcome(market, required(res.match, 2))
    if (outcome === undefined) {
      await res.send(`#${market.id} has no outcome "${res.match[2]}". Pick one of: ${market.options.join(', ')}.`)
      return
    }
    // backing yourself, never betting on your own failure
    if (subjectOf(market) === userId && outcome !== 0) {
      await res.send(`#${market.id} is about you, so you can only bet YES on it. Back yourself!`)
      return
    }
    if (amount < MIN_TRADE) {
      await res.send(`Bet at least ${formatMoney(MIN_TRADE)}.`)
      return
    }
    const now = Date.now()
    const account = getAccount(store, userId, now)
    if (amount > account.balance) {
      const invested = positionsByUser(store).get(userId)?.worth ?? 0
      await res.send(account.balance >= MIN_TRADE
        ? `You only have ${formatMoney(account.balance)} to bet.`
        : account.balance + invested < balanceFloor()
          ? `You're out of donbucks for now. I top everyone back up to ${formatMoney(balanceFloor())} on Mondays.`
          : `Your donbucks are all in markets. \`${robot.name} portfolio\` shows them; selling frees some up.`)
      return
    }
    const before = pricesOf(market)
    const { market: next, shares } = buy(market, userId, outcome, amount, now)
    saveMarket(store, next)
    credit(store, userId, -amount, now)
    const after = pricesOf(next)
    const name = market.options[outcome]!
    const payout = floorCents(shares)
    await res.send([
      `Bought ${formatShares(shares)} ${name} shares on #${market.id} for ${formatMoney(amount)} (${formatPrice(amount, shares)} each).`,
      `If ${name} wins you get ${formatMoney(payout)}, a ${formatMoney(payout - amount)} profit. Balance ${formatMoney(cents(account.balance - amount))}.`,
      trend(next, outcome, before[outcome]!)
    ].join('\n'))
    if (Math.abs(after[outcome]! - before[outcome]!) >= BIG_MOVE) {
      await announce(next, `📈 #${market.id} "${market.question}": ${trend(next, outcome, before[outcome]!)} after ${nameIn(market.space, userId)} bet ${formatMoney(amount)}.`, res.message.room)
    }
  })

  robot.respond(new RegExp(SELL, 'i'), { id: 'market.sell' }, async res => {
    const store = await guildStore(res)
    if (!store) return
    const userId = res.message.user.id
    const market = await lookup(res, store, required(res.match, 6))
    if (!market || !await tradable(res, market)) return
    const holding = market.holdings[userId]
    const held = (holding?.shares ?? []).flatMap((s, i) => s > 1e-9 ? [i] : [])
    if (held.length === 0) {
      await res.send(`You don't hold anything on #${market.id}.`)
      return
    }
    const all = required(res.match, 1).toLowerCase() === 'all'
    let outcomes: number[]
    const money = !all && Boolean(res.match[2] || res.match[4])
    if (res.match[5]) {
      const outcome = matchOutcome(market, res.match[5])
      if (outcome === undefined) {
        await res.send(`#${market.id} has no outcome "${res.match[5]}". Pick one of: ${market.options.join(', ')}.`)
        return
      }
      outcomes = [outcome]
    } else if (all || held.length === 1) {
      outcomes = held
    } else {
      await res.send(`Which side? You hold ${held.map(i => market.options[i]).join(' and ')} on #${market.id}.`)
      return
    }

    const now = Date.now()
    let next = market
    let total = 0
    let count = 0
    const sold: string[] = []
    for (const outcome of outcomes) {
      const owned = next.holdings[userId]?.shares[outcome] ?? 0
      // a hair over, so floored proceeds still reach the amount
      const raising = money ? sharesToRaise(next.q, next.b, outcome, Number(res.match[3]) + 0.005) : undefined
      if (money && (raising === undefined || raising > owned + 1e-6)) {
        await res.send(`Your ${formatShares(owned)} ${market.options[outcome]} on #${market.id} fetch at most ${formatMoney(floorCents(proceedsFor(next.q, next.b, outcome, owned)))}.`)
        return
      }
      const shares = all ? owned : money ? Math.min(raising!, owned) : Number(res.match[3])
      if (shares > owned + 1e-9 || owned <= 1e-9) {
        await res.send(`You only have ${formatShares(owned)} ${market.options[outcome]} on #${market.id}.`)
        return
      }
      const result = sell(next, userId, outcome, Math.min(shares, owned), now)
      next = result.market
      total += result.proceeds
      count += Math.min(shares, owned)
      sold.push(`${formatShares(shares)} ${market.options[outcome]}`)
    }
    saveMarket(store, next)
    credit(store, userId, total, now)
    const balance = getAccount(store, userId).balance
    const each = outcomes.length === 1 ? ` (${formatPrice(total, count)} each)` : ''
    const moved = outcomes.length === 1 ? trend(next, outcomes[0]!, pricesOf(market)[outcomes[0]!]!) : `Now ${priceSummary(next)}.`
    await res.send(`Sold ${sold.join(' and ')} shares on #${market.id} for ${formatMoney(total)}${each}. Balance ${formatMoney(balance)}.\n${moved}`)
  })

  // trade-shaped but missing the market or the outcome
  robot.respond(/((?:bet|buy|sell) (?:all\b|D\$|\.?\d).*)$/i, { id: 'market.usage' }, async res => {
    const store = await guildStore(res)
    if (!store) return
    const text = required(res.match, 1)
    if (new RegExp(`^${BET}`, 'i').test(text) || new RegExp(`^${SELL}`, 'i').test(text)) return
    if (/\d\.\d{3}/.test(text)) {
      await res.send(`Amounts go to two decimal places, like ${formatMoney(1.25)}.`)
      return
    }
    const id = text.match(/#(\d+)\s*$/)?.[1]
    const market = id ? getMarket(store, Number(id)) : undefined
    if (market) {
      await res.send(`Which outcome? \`${robot.name} bet 10 on <${market.options.map(o => o.toLowerCase()).join('|')}> #${market.id}\``)
      return
    }
    const open = allMarkets(store).filter(m => m.status === 'open')
    const example = open.length === 1 ? `#${open[0]!.id}` : '#<id>'
    await res.send(`Which market? End with its number, like \`${robot.name} bet 10 on yes ${example}\`. \`${robot.name} markets\` lists the open ones.`)
  })

  robot.respond(/market help$/i, { id: 'market.help' }, async res => {
    const name = robot.name
    await res.send([
      '🔮 *How markets work*',
      `• Each share pays ${formatMoney(1)} if its answer turns out right, and nothing if not.`,
      `• A share's price is the market's odds: YES at 70% costs about ${formatMoney(0.7)}. Buying pushes the price up, selling pushes it down.`,
      `• Buy what you think is too cheap: \`${name} bet 10 on yes #3\`. Sell any time before the close at the going price: \`${name} sell all #3\`, or \`${name} sell D$5 yes #3\`.`,
      `• Opening a market costs an ante that funds the trading. You get back whatever traders don't win, so less when the crowd calls it right and more when it doesn't, plus ${formatMoney(creatorBonus())} per trader. Say how you'll decide: \`${name} market will it snow? resolves yes if Heathrow records snowfall\`.`,
      `• You start with ${formatMoney(startingBalance())}. Every Monday, money at risk in open markets earns ${rate(interestRate())} and cash above ${formatMoney(balanceFloor())} loses ${rate(idleTax())}, so keep it moving. Anyone worth less than ${formatMoney(balanceFloor())} is topped back up. Nothing here is real money.`,
      `• \`${name} markets\` lists what's open, \`${name} market <question>\` starts one, \`${name} portfolio\` shows your positions, \`${name} tip @someone 5 for <reason>\` says thanks.`
    ].join('\n'))
  })

  robot.respond(new RegExp(`close ${ID}$`, 'i'), { id: 'market.close' }, async res => {
    const store = await guildStore(res)
    if (!store) return
    const market = await lookup(res, store, required(res.match, 1))
    if (!market) return
    if (!canManage(res, market)) {
      await res.send('Only whoever opened the market, or a server admin, can close it.')
      return
    }
    if (market.status !== 'open') {
      await res.send(`Market #${market.id} is already ${market.status}.`)
      return
    }
    if (market.oracle) {
      await res.send('Markets that settle themselves close on schedule.')
      return
    }
    await closeMarket(market)
    if (res.message.room !== market.room) await res.send(`Closed #${market.id}.`)
  })

  robot.respond(new RegExp(`resolve ${ID}(?: as| to)? (.+?)\\s*$`, 'i'), { id: 'market.resolve' }, async res => {
    const store = await guildStore(res)
    if (!store) return
    const market = await lookup(res, store, required(res.match, 1))
    if (!market) return
    if (market.status === 'resolved' && !mayManage(res, 'guild')) {
      await res.send(`Market #${market.id} already resolved ${label(market, market.outcome!)}. Only a server admin can change that.`)
      return
    }
    if (!canManage(res, market)) {
      await res.send('Only whoever opened the market, or a server admin, can resolve it.')
      return
    }
    if (automatic(market) && market.status !== 'resolved' && !mayManage(res, 'guild')) {
      await res.send('This one settles itself from the data. Only a server admin can step in.')
      return
    }
    const answer = required(res.match, 2)
    const outcome = /^(?:n\/?a|cancel(?:led)?|void)$/i.test(answer) ? 'na' : matchOutcome(market, answer)
    if (outcome === undefined) {
      await res.send(`#${market.id} has no outcome "${answer}". Pick one of: ${market.options.join(', ')}, or n/a.`)
      return
    }
    const text = resolveMarket(market, outcome, res.message.user.id)
    await post(market, text)
    if (res.message.room !== market.room) await res.send(`Resolved #${market.id} as ${label(market, outcome)}.`)
  })

  robot.respond(/(?:my )?balance$/i, { id: 'market.balance' }, async res => {
    const store = await guildStore(res)
    if (!store) return
    const userId = res.message.user.id
    const account = getAccount(store, userId)
    const open = allMarkets(store).filter(m => m.status !== 'resolved' && m.holdings[userId]?.shares.some(s => s >= 0.05))
    const worth = open.reduce((sum, m) => sum + positionValue(m, m.holdings[userId]!), 0)
    const lines = [open.length
      ? `You have ${formatMoney(account.balance)} to spend, plus ${formatMoney(worth)} in ${open.length === 1 ? 'one open market' : `${open.length} open markets`} (\`${robot.name} portfolio\`).`
      : `You have ${formatMoney(account.balance)} to spend.`]
    const week = account.week
    if (week) {
      const parts = [
        week.interest ? `${formatSigned(week.interest)} interest` : '',
        week.tax ? `${formatSigned(-week.tax)} idle cash tax` : '',
        week.topUp ? `${formatSigned(week.topUp)} top-up` : ''
      ].filter(Boolean)
      if (parts.length) lines.push(`${week.weeks === 1 ? 'Last Monday' : `Over the last ${week.weeks} Mondays`}: ${parts.join(', ')}.`)
    }
    await res.send(lines.join('\n'))
  })

  robot.respond(new RegExp(String.raw`tip (<@!?\d+>|@?[\w.-]+) (?:D\$)?${AMOUNT}\s*(?:D\$|donbucks?)?(?: for (.+))?$`, 'i'), { id: 'market.tip' }, async res => {
    const store = await guildStore(res)
    if (!store) return
    const now = Date.now()
    const from = res.message.user
    const to = findUser(robot, store.space, required(res.match, 1))
    if (typeof to === 'string') {
      await res.send(to)
      return
    }
    const amount = cents(Number(required(res.match, 2)))
    const account = getAccount(store, from.id, now)
    const left = tipsLeft(account, now)
    // first failing check wins
    const refusal = ([
      [to.id === from.id, "You can't tip yourself."],
      [amount < MIN_TRADE, `Tip at least ${formatMoney(MIN_TRADE)}.`],
      [!hasTraded(store, from.id), 'Make a trade or open a market first, then you can tip.'],
      [!hasTraded(store, to.id), `${to.name ?? 'They'} hasn't traded yet, so can't take tips.`],
      [left <= 0, `You've tipped your ${formatMoney(tipCap())} for this week. More on Monday.`],
      [amount > left, `You can tip ${formatMoney(left)} more this week.`],
      [amount > account.balance, `You only have ${formatMoney(account.balance)}.`]
    ] as const).find(([failed]) => failed)?.[1]
    if (refusal) {
      await res.send(refusal)
      return
    }
    tip(store, from.id, to.id, amount, now)
    const reason = res.match[3]?.trim().slice(0, MAX_REASON)
    const text = `💸 ${nameIn(store.space, from.id)} tipped ${mentionFor(to)} ${formatMoney(amount)}${reason ? ` for ${plain(reason)}` : ''}.`
    await res.send(text)
  })

  robot.respond(/portfolio(?: (?:for )?@?(.+?))?\s*$/i, { id: 'market.portfolio' }, async res => {
    const store = await guildStore(res)
    if (!store) return
    let user: { id: string, name?: string } = res.message.user
    if (res.match[1]) {
      const found = findUser(robot, store.space, res.match[1])
      if (typeof found === 'string') {
        await res.send(found)
        return
      }
      user = found
    }
    const self = user.id === res.message.user.id
    if (!self && !hasAccount(store, user.id)) {
      await res.send(`${nameIn(store.space, user.id)} hasn't traded here yet.`)
      return
    }
    const account = getAccount(store, user.id)
    const positions = allMarkets(store).filter(m => m.status !== 'resolved' && m.holdings[user.id]?.shares.some(s => s >= 0.05))
    let worth = 0
    const lines = positions.map(m => {
      const h = m.holdings[user.id]!
      const value = positionValue(m, h)
      worth += value
      const held = h.shares.flatMap((s, i) => s >= 0.05 ? [`${formatShares(s)} ${m.options[i]}`] : [])
      const top = h.shares.indexOf(Math.max(...h.shares))
      return `#${m.id} ${m.question} ${spark(m, top)} — ${held.join(', ')}, worth ${formatMoney(value)} (paid ${formatMoney(h.spent)})`
    })
    const who = self ? 'You have' : `${nameIn(store.space, user.id)} has`
    const head = `${who} ${formatMoney(account.balance)}${positions.length ? ` plus ${formatMoney(worth)} in ${positions.length === 1 ? 'one market' : `${positions.length} markets`}` : ', no open positions'}.`
    await res.send([head, ...lines].join('\n'))
  })

  robot.respond(/market leaderboard(?: (profit|calibration))?$/i, { id: 'market.leaderboard' }, async res => {
    const store = await guildStore(res)
    if (!store) return
    const markets = allMarkets(store)
    if ((res.match[1] ?? 'profit').toLowerCase() === 'calibration') {
      const scores = new Map<string, number[]>()
      for (const m of markets) {
        if (m.status !== 'resolved' || m.outcome === 'na') continue
        for (const userId of Object.keys(m.holdings)) {
          const forecast = forecastOf(m, userId)
          if (forecast) scores.set(userId, [...scores.get(userId) ?? [], brier(forecast, m.outcome!)])
        }
      }
      const rows = [...scores].filter(([, s]) => s.length >= MIN_CALIBRATED)
        .map(([userId, s]) => ({ userId, score: s.reduce((a, b) => a + b, 0) / s.length, n: s.length }))
        .sort((a, b) => a.score - b.score)
        .slice(0, 10)
      await res.send(rows.length === 0
        ? `Nobody has traded in ${MIN_CALIBRATED} resolved markets yet.`
        : ['Best calibrated (Brier, lower is better):', ...rows.map((r, i) => `${i + 1}. ${nameIn(store.space, r.userId)} ${r.score.toFixed(3)} over ${r.n} markets`)].join('\n'))
      return
    }
    const totals = new Map<string, number>()
    const add = (userId: string, x: number) => totals.set(userId, (totals.get(userId) ?? 0) + x)
    for (const m of markets) {
      if (m.status === 'resolved') {
        for (const [userId, x] of Object.entries(profits(m))) add(userId, x)
      } else {
        for (const [userId, h] of Object.entries(m.holdings)) add(userId, positionValue(m, h) - h.spent)
      }
    }
    const rows = [...totals].filter(([, x]) => Math.abs(x) >= 0.01).sort((a, b) => b[1] - a[1]).slice(0, 10)
    await res.send(rows.length === 0
      ? 'No trades yet.'
      : ['Top traders (open positions at current prices):', ...rows.map(([userId, x], i) => `${i + 1}. ${nameIn(store.space, userId)} ${formatSigned(x)}`)].join('\n'))
  })

  robot.respond(/market calibration$/i, { id: 'market.calibration' }, async res => {
    const store = await guildStore(res)
    if (!store) return
    const buckets = Array.from({ length: 10 }, () => ({ n: 0, hits: 0 }))
    for (const m of allMarkets(store)) {
      if (m.status !== 'resolved' || m.outcome === 'na' || !m.closePrices) continue
      m.closePrices.forEach((p, i) => {
        const bucket = buckets[Math.min(9, Math.floor(p * 10))]!
        bucket.n++
        if (i === m.outcome) bucket.hits++
      })
    }
    const rows = buckets.flatMap((b, i) => b.n
      ? [`${i * 10}–${i * 10 + 10}%: happened ${b.hits} of ${b.n} (${percent(b.hits / b.n)})`]
      : [])
    await res.send(rows.length === 0 ? 'No resolved markets yet.' : ['Priced at close → how often it happened:', ...rows].join('\n'))
  })
}
