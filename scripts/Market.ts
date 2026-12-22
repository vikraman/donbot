// Description:
//   Play-money prediction markets. Trade donbucks (D$) on questions; the prices are the server's forecast.
//
// Commands:
//   hubot market <question> [| <option> | <option> ...] [about <user>] resolves <how you'll decide> [closes <when>] - Opens a yes/no market, or one with up to 10 options. Closes in a week unless you say when. Your ante funds it: you get back what traders don't win, plus a cut of every bet. `about <user>` keeps that person from trading it.
//   hubot market bee <user> <goal> [closes <when>] - A market that settles itself: does <user> stay on track on a subscribed Beeminder goal?
//   hubot market pr <owner/repo#n> [closes <when>] - Settles itself: does the pull request merge before the close?
//   hubot market focus <user> <N>h [closes <when>] - Settles itself: does <user> log N hours of focus?
//   hubot market wins <user> <N> [closes <when>] - Settles itself: does <user> log N wins?
//   hubot market standup <N> [closes <when>] - Settles itself: do N people check in at standup in this channel?
//   hubot market help - Explains how shares, prices and payouts work.
//   hubot markets [mine|closed|resolved|all|new] - Lists markets, open ones by default.
//   hubot market #<id> - Shows a market's card: prices, history, top holders and your position. Reply to any market message to act on that market without its number, or use the buttons and reactions under the card.
//   hubot market #<id> trades [all] - Lists recent trades: who, which side, how much, and how the price moved. `all` attaches every one.
//   hubot market #<id> chart [svg] - Draws the price history as an image.
//   hubot bet <amount> on <outcome> [#<id>] [up to <N>%] [because <why>] - Buys shares of <outcome> (or: buy). Each share pays D$1 if it happens. Leave out the number when replying to the market, when only one is open, or add a word from its question. `up to 80%` stops buying at that price.
//   hubot preview <amount> on <outcome> [#<id>] - Shows what a bet would buy and how it would move the price, without trading. Also `preview sell ...`.
//   hubot sell <shares|D$amount|all> [<outcome>] [#<id>] - Sells shares back at the current price: a number of shares, enough to raise D$amount, or everything you hold there.
//   hubot close [#<id>] - Stops trading early (creator or a server admin).
//   hubot resolve [#<id>] <outcome|n/a> - Settles a market (creator or a server admin, who can also re-resolve). n/a refunds everyone. Unresolved 14 days after closing, it's void.
//   hubot watch [#<id>] - DMs you when a market moves a lot, closes or resolves. Holders get these anyway; `unwatch` stops them.
//   hubot balance - Shows your donbucks.
//   hubot ledger [#<id>] [all] - Lists everything that moved your balance: bets, sales, payouts, antes, fees, tips, interest and tax.
//   hubot tip <user> <amount> [for <reason>] - Gives someone donbucks, up to a weekly cap. You both need to have traded.
//   hubot portfolio [user] - Lists open positions, what they're worth now and what they'd pay.
//   hubot market leaderboard [profit|calibration] - Ranks traders by profit, or by Brier score (lower is better).
//   hubot market calibration - Shows how often outcomes priced at each level happened.
//
// Configuration:
//   MARKET_LIQUIDITY - LMSR liquidity at the starting balance; higher means prices move less per trade. Doubles each time the median player's worth does. Defaults to 30.
//   MARKET_START - Donbucks a newcomer starts with. Defaults to 100.
//   MARKET_INTEREST - Weekly interest on what's at risk in markets still trading. Defaults to 0.01.
//   MARKET_TAX - Weekly tax on cash above the floor. Defaults to 0.01.
//   MARKET_FLOOR - Anyone worth less is topped up to this each Monday. Defaults to 10.
//   MARKET_TIP_CAP - Most anyone can tip in a week. Defaults to 25.
//   MARKET_CONFIRM_MOVE - A bet that would move a price this far asks for a yes first. Defaults to 0.3.
//   MARKET_FEE - Share of every bet that goes to the market's creator. Defaults to 0.02.
//   GITHUB_TOKEN - Used to check pull request markets.
//

import type { MatchArray, Robot, Response, TextMessage } from 'hubot'
import sharp from 'sharp'

import * as anchors from './lib/anchors.ts'
import { addReactions, buttonRows, defineControls, installControls } from './lib/controls.ts'
import type { Answer, ControlContext } from './lib/controls.ts'
import { logEvent } from './lib/eventLog.ts'
import { defineFeature } from './lib/features.ts'
import { defineLines } from './lib/lines.ts'
import * as M from './lib/market.ts'
import type { Entry, Market, Outcome } from './lib/market.ts'
import { proceedsFor, sharesToRaise } from './lib/lmsr.ts'
import { chartSvg, rawText, stamp, tradeRows } from './lib/marketChart.ts'
import { required } from './lib/match.ts'
import { findUser, mentionFor } from './lib/mention.ts'
import { MAX_ORACLE_MS, matchOracle, oracleFor } from './lib/oracles.ts'
import type { Verdict } from './lib/oracles.ts'
import { plain } from './lib/markdown.ts'
import { canManage as mayManage } from './lib/permissions.ts'
import { policyFor, type RawLike } from './lib/policy.ts'
import { editMessage, postFiles, postToUser, type FileOut } from './lib/rooms.ts'
import { scheduler } from './lib/schedule.ts'
import { membersOf, spaceOf, spaceOfScope, storeFor, type SpaceId, type SpaceStore } from './lib/spaces.ts'
import { DAY_MS, HOUR_MS, MINUTE_MS, formatWhen } from './lib/time.ts'
import { userTz } from './lib/timezone.ts'
import { count } from './lib/usage.ts'
import { parseWhen } from './lib/when.ts'

const { cents, floorCents, formatMoney, formatPrice, formatShares, formatSigned, odds, percent } = M

defineFeature({ id: 'market', label: 'Prediction markets', level: 'casual', help: ['hubot market', 'hubot bet', 'hubot preview', 'hubot sell', 'hubot close', 'hubot resolve', 'hubot balance', 'hubot ledger', 'hubot tip', 'hubot portfolio', 'hubot watch'] })

interface MarketJob {
  id: number
  space: SpaceId
  kind: 'close' | 'nag' | 'oracle' | 'void' | 'tick'
}

const KIND = 'market'
const DEFAULT_CLOSE_MS = 7 * DAY_MS
const MIN_CLOSE_MS = 5 * MINUTE_MS
const MAX_CLOSE_MS = 365 * DAY_MS
const WEEK_MS = 7 * DAY_MS
const MAX_QUESTION = 200
const MAX_OPTION = 60
const MAX_CRITERIA = 300
const MAX_REASON = 200
const MAX_OPTIONS = 10
const MAX_OPEN = 10
const MIN_TRADE = 0.01
const DUST = 0.05
// one trade moving a price this far is news
const BIG_MOVE = 0.15
// paying more than this a share leaves almost nothing to win
const TOP_PRICE = 0.95
const CONFIRM_MS = MINUTE_MS
// a winner priced this low at close is an upset
const UPSET = 0.2
const NAG_AFTER = [DAY_MS, 3 * DAY_MS]
// unresolved this long after closing, it's void
const VOID_AFTER_MS = 14 * DAY_MS
const MIN_CALIBRATED = 3
const MAX_LISTED = 15
const MAX_RESULTS = 8
const TREND_WIDTH = 12
const SUMMARY_WIDTH = 6
const SHOWN_TRADES = 15
const SHOWN_ENTRIES = 15
const MAX_NAME = 16
const ORACLE_RECHECK_MS = 30 * MINUTE_MS
// past the bee derail wait, with room for a poll
const ORACLE_GIVE_UP_MS = 2 * DAY_MS + HOUR_MS
const TICK_JOB = 'tick'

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

const AMOUNT = String.raw`(\d+(?:\.\d{1,2})?|\.\d{1,2})`
const BET = String.raw`(?:bet|buy) (?:D\$)?${AMOUNT}\s*(?:D\$|donbucks?)?(?: (.+))?$`
// shares, or D$ to raise
const SELL = String.raw`sell (all|(D\$)?${AMOUNT}(\s*(?:D\$|donbucks?))?)(?: (.+))?$`
const LIMIT = /(?:^|\s+)(?:up ?to|max|until|limit)\s+(\d{1,2}(?:\.\d+)?)\s*%/i
const HINT_SKIP = new Set(['in', 'on', 'of', 'for', 'the', 'a', 'market'])

// "friday" alone means the end of that day
const parseClose = (text: string, tz: string, now: number): number | undefined => {
  const when = parseWhen(text, tz, now, { defaultClock: { hour: 23, minute: 59 } })
  return when && !when.repeat ? when.at : undefined
}

const label = (market: Market, outcome: Outcome): string => outcome === 'na' ? 'N/A' : market.options[outcome]!

const rate = (r: number): string => `${Number((r * 100).toFixed(2))}%`

const people = (n: number, one = 'trader'): string => n === 1 ? `1 ${one}` : `${n} ${one}s`

const others = (market: Market): number => Object.keys(market.holdings).filter(id => id !== market.creatorId).length

// an outcome's price history
const spark = (market: Market, i: number, width = TREND_WIDTH): string => M.sparkline(market.history.map(h => h.p[i]!), width)

// a price move and its history, one short line
const trend = (market: Market, i: number, before: number): string =>
  `${market.options[i]} ${odds(before)} → ${odds(M.pricesOf(market)[i]!)} ${spark(market, i)}`

// sparks once there's history
const priceSummary = (market: Market): string => {
  const p = M.pricesOf(market)
  const width = market.options.length > 2 ? SUMMARY_WIDTH : TREND_WIDTH
  // no is yes upside down
  const sparked = (i: number): boolean => market.history.length > 1 && !(M.isBinary(market) && i === 1)
  return market.options.map((o, i) => `${o} ${odds(p[i]!)}${sparked(i) ? ` ${spark(market, i, width)}` : ''}`).join(' · ')
}

// lowercase words that could name a market
const wordsOf = (text: string): string[] =>
  rawText(text).toLowerCase().split(/\s+/).map(w => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')).filter(w => w && !HINT_SKIP.has(w))

const hinted = (market: Market, words: string[]): boolean => {
  const question = rawText(market.question).toLowerCase()
  return words.every(w => question.includes(w))
}

const held = (market: Market, userId: string): number[] =>
  (market.holdings[userId]?.shares ?? []).flatMap((s, i) => s > 1e-9 ? [i] : [])

const discordTime = (ms: number, style: string): string => `<t:${Math.floor(ms / 1000)}:${style}>`

type Quantity = 'all' | { money: number } | { shares: number }

interface Target {
  market: Market
  outcome?: number
}

interface Done {
  text: string
  // what changed, if anything did
  market?: Market
  // one line for the channel
  news?: string
  // a big move, for the market's room
  moved?: string
}

interface Pending {
  space: SpaceId
  id: number
  outcome: number
  amount: number
  limit?: number
  note?: string
  expires: number
}

export default async (robot: Robot) => {
  // display name, no ping
  const nameIn = (space: SpaceId, id: string): string => plain(membersOf(robot, space)[id]?.name ?? robot.brain.data.users[id]?.name ?? 'someone')

  // for code blocks, where escapes show
  const rawName = (space: SpaceId, id: string): string => {
    const name = membersOf(robot, space)[id]?.name ?? robot.brain.data.users[id]?.name ?? 'someone'
    return name.length > MAX_NAME ? `${name.slice(0, MAX_NAME - 1)}…` : name
  }

  const linkOf = (market: Market): string | undefined =>
    market.anchor && market.space.startsWith('g:') ? anchors.messageLink(market.space.slice(2), market.room, market.anchor) : undefined

  // #id, a jump to the card where there is one
  const tag = (market: Market): string => {
    const link = linkOf(market)
    return link ? `[#${market.id}](<${link}>)` : `#${market.id}`
  }

  const tradable = (market: Market, now = Date.now()): string | undefined => {
    if (market.status === 'open' && now < M.tradingEnds(market)) return undefined
    if (market.status === 'open' && now < market.closesAt) return `Trading on #${market.id} has stopped. It settles itself after ${discordTime(market.closesAt, 'f')}.`
    return `Market #${market.id} is ${market.status === 'resolved' ? 'resolved' : 'closed'}, so no more trading.`
  }

  const statusOf = (market: Market): string => {
    if (market.status === 'resolved') return `resolved **${label(market, market.outcome!)}**`
    if (market.status === 'closed') return `closed ${discordTime(market.closesAt, 'R')}, waiting to resolve`
    const ends = M.tradingEnds(market)
    return ends < market.closesAt
      ? `trading until ${discordTime(ends, 'f')}, settles ${discordTime(market.closesAt, 'R')}`
      : `closes ${discordTime(market.closesAt, 'f')}, ${discordTime(market.closesAt, 'R')}`
  }

  // the market at a glance, redrawn as it changes
  const card = (market: Market): string => {
    const p = M.pricesOf(market)
    const width = Math.max(...market.options.map(o => o.length))
    const pad = Math.max(...p.map(x => odds(x).length))
    const rows = market.options.map((o, i) => `\`${o.padEnd(width)} ${odds(p[i]!).padStart(pad)}\` ${M.sparkline(market.history.map(h => h.p[i]!))}`)
    const subject = market.subject ? [`About ${nameIn(market.space, market.subject)}, who can't trade on it.`] : []
    const open = !tradable(market)
    const example = M.isBinary(market) ? 'yes' : rawText(market.options[0]!).toLowerCase()
    return [
      `🔮 **#${market.id}** ${market.question}`,
      market.criteria ? `Resolves ${market.criteria}` : 'Settles itself from the data.',
      ...rows,
      `by ${nameIn(market.space, market.creatorId)} · ${market.trades.length ? `${formatMoney(M.volumeOf(market))} traded by ${Object.keys(market.holdings).length}` : 'no trades yet'} · ${statusOf(market)}`,
      ...subject,
      ...open ? [`↩️ Reply here to trade: \`bet 10 on ${example}\`, \`preview 10 on ${example}\`, \`sell all\`. Or use the buttons.`] : []
    ].join('\n')
  }

  const buttons = (market: Market): unknown[] => {
    const trading = tradable(market) ? [] : M.isBinary(market) ? ['yes', 'no', 'sell'] : ['bet', 'sell']
    return buttonRows(KIND, [...trading, 'chart', 'trades', 'watch'])
  }

  const pointer = (market: Market, room = market.room) => ({ kind: KIND, ref: String(market.id), room })

  // redraw the card after a change
  const refresh = (market: Market) => {
    if (market.anchor) void editMessage(robot, market.room, market.anchor, card(market), { components: buttons(market) })
  }

  // reply to the card in the market's room
  const post = (market: Market, text: string, { pings, files = [] }: { pings?: string[], files?: FileOut[] } = {}): Promise<string[]> =>
    anchors.postAnchored(robot, market.room, text, { ...pointer(market), files, feature: 'market', replyTo: market.anchor, pings })

  // answer under the card when in its room
  const tell = async (res: Response, market: Market, text: string) => {
    if (market.anchor && res.message.room === market.room) {
      await post(market, text)
      return
    }
    anchors.anchorSent(robot, await res.send(text), pointer(market, res.message.room))
  }

  // dm everyone following a market
  const notify = (market: Market, text: string, except?: string) => {
    const link = linkOf(market)
    for (const id of M.watching(market)) {
      if (id !== except) void postToUser(robot, id, `🔔 ${text}${link ? `\n${link}` : ''}`)
    }
  }

  const voidsOn = (market: Market): string => formatWhen(market.closesAt + VOID_AFTER_MS, userTz(robot, market.creatorId))

  const nextTick = (now = Date.now()): number => M.weekStart(now) + WEEK_MS

  const jobs = scheduler<MarketJob>(robot, 'market', async job => {
    if (job.data.kind === 'tick') {
      M.tickAll(robot)
      jobs.add({ id: TICK_JOB, at: nextTick(), tz: 'UTC', data: job.data })
      return
    }
    const market = M.getMarket(storeFor(robot, job.data.space), job.data.id)
    if (!market) return
    if (job.data.kind === 'close' && market.status === 'open') await (market.oracle ? consult(market) : closeMarket(market))
    if (job.data.kind === 'oracle' && market.status === 'closed') await consult(market)
    if (job.data.kind === 'nag' && market.status === 'closed') {
      await post(market, `⏰ ${mentionFor({ id: market.creatorId })}, market #${market.id} "${market.question}" is still waiting for an answer: \`${robot.name} resolve #${market.id} <outcome|n/a>\`. If it's still open ${voidsOn(market)}, I'll call it void.`, { pings: [market.creatorId] })
    }
    if (job.data.kind === 'void' && market.status === 'closed') {
      await post(market, `⌛ Nobody resolved #${market.id} within ${VOID_AFTER_MS / DAY_MS} days of closing, so it's void.\n${resolveMarket(market, 'na', 'timeout')}`)
    }
  })

  // weekly tick for everyone at once
  robot.brain.on('connected', () => {
    if (!jobs.get(TICK_JOB)) jobs.add({ id: TICK_JOB, at: nextTick(), tz: 'UTC', data: { id: 0, space: '', kind: 'tick' } })
  })

  const announce = async (market: Market, text: string, fromRoom?: string) => {
    if (fromRoom !== market.room) await post(market, text)
  }

  const closeMarket = async (market: Market, now = Date.now()) => {
    const store = storeFor(robot, market.space)
    if (market.closeJob) jobs.remove(market.closeJob)
    const closed: Market = { ...market, status: 'closed', closesAt: Math.min(market.closesAt, now), closePrices: M.pricesOf(market), closeJob: undefined }
    M.saveMarket(store, closed)
    refresh(closed)
    notify(closed, `#${market.id} "${market.question}" closed at ${priceSummary(closed)}.`, market.creatorId)
    if (market.oracle) {
      await post(market, `🔒 Market #${market.id} "${market.question}" closed at ${priceSummary(closed)}. I'll settle it once the data is in.`)
      return closed
    }
    for (const after of NAG_AFTER) jobs.add({ at: closed.closesAt + after, tz: 'UTC', data: { id: market.id, space: market.space, kind: 'nag' } })
    jobs.add({ at: closed.closesAt + VOID_AFTER_MS, tz: 'UTC', data: { id: market.id, space: market.space, kind: 'void' } })
    await post(market, `🔒 Market #${market.id} "${market.question}" closed at ${priceSummary(closed)}. ${mentionFor({ id: market.creatorId })}, \`${robot.name} resolve #${market.id} <outcome|n/a>\` once you know${market.criteria ? ` (it resolves ${market.criteria})` : ''}.`, { pings: [market.creatorId] })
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
      let fresh = M.getMarket(store, market.id)
      if (!fresh || fresh.status === 'resolved' || fresh.oracleGaveUp) return
      if (verdict) {
        await post(fresh, resolveMarket(fresh, verdict === 'yes' ? 0 : 1, 'oracle', now))
        return
      }
      if (now < fresh.closesAt) return
      if (fresh.status === 'open') fresh = await closeMarket(fresh, now)
      if (now - fresh.closesAt >= ORACLE_GIVE_UP_MS) {
        M.saveMarket(store, { ...fresh, oracleGaveUp: true })
        jobs.add({ at: fresh.closesAt + VOID_AFTER_MS, tz: 'UTC', data: { id: fresh.id, space: fresh.space, kind: 'void' } })
        await post(fresh, `🤷 I couldn't settle #${fresh.id} "${fresh.question}" from the data. ${mentionFor({ id: fresh.creatorId })}, please \`${robot.name} resolve #${fresh.id} <yes|no|n/a>\` by ${voidsOn(fresh)}.`, { pings: [fresh.creatorId] })
        return
      }
      jobs.add({ id: `oracle-${fresh.space}-${fresh.id}`, at: now + ORACLE_RECHECK_MS, tz: 'UTC', data: { id: fresh.id, space: fresh.space, kind: 'oracle' } })
    } finally {
      consulting.delete(key)
    }
  }

  // other scripts emit this after logging something an auto market might watch; dms and no space mean every guild
  robot.on('market:check', (kind?: string, space?: SpaceId) => {
    for (const market of M.everyMarket(robot, space?.startsWith('dm:') ? undefined : space)) {
      if (market.oracle && market.status !== 'resolved' && !market.oracleGaveUp && (!kind || market.oracle.kind === kind)) void consult(market)
    }
  })

  // pays out, undoing an earlier resolution first
  const resolveMarket = (market: Market, outcome: Outcome, by: string, now = Date.now()): string => {
    const store = storeFor(robot, market.space)
    if (market.closeJob) jobs.remove(market.closeJob)
    // nothing left to chase
    for (const job of jobs.list()) {
      if (job.data.id === market.id && job.data.space === market.space && job.data.kind !== 'tick') jobs.remove(job.id)
    }
    if (market.status === 'resolved' && market.payouts) {
      const undo = M.movesOf(market, { payouts: market.payouts, creatorRefund: market.creatorRefund ?? 0, creatorBonus: market.creatorBonus ?? 0 }, -1)
      for (const move of undo) M.credit(store, move.userId, move.amount, undefined, { kind: move.kind, market: market.id })
    }
    const settlement = M.settle(market, outcome)
    for (const move of M.movesOf(market, settlement)) M.credit(store, move.userId, move.amount, undefined, { kind: move.kind, market: market.id, note: move.kind === 'payout' ? label(market, outcome) : undefined })
    const closePrices = market.closePrices ?? M.pricesOf(market)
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
    M.saveMarket(store, resolved)
    refresh(resolved)

    const head = `#${market.id} "${market.question}"`
    if (outcome === 'na') {
      logEvent(robot, 'market', { room: market.room, space: market.space, id: market.id, question: market.question, outcome: 'N/A' })
      notify(resolved, `${head} resolved N/A. You got your donbucks back.`, by)
      return `↩️ Market ${head} resolved N/A. Everyone got their donbucks back.`
    }
    const odd = closePrices[outcome]!
    const made = Object.entries(M.profits(resolved)).filter(([userId]) => market.holdings[userId]).sort((a, b) => b[1] - a[1])
    const top = made[0] && made[0][1] > 0 ? made[0] : undefined
    logEvent(robot, 'market', { room: market.room, space: market.space, id: market.id, question: market.question, outcome: label(market, outcome), odds: odd, topId: top?.[0], topProfit: top?.[1] })
    const vars = { outcome: `**${label(market, outcome)}**`, odds: odds(odd), question: market.question }
    const line = odd <= UPSET ? upsetLine(vars, { room: market.room }) : resolvedLine(vars, { room: market.room })
    const paid = Object.values(settlement.payouts).filter(x => x > 0)
    const total = paid.reduce((sum, x) => sum + x, 0)
    const results = made.filter(([, x]) => Math.abs(x) >= 0.01).slice(0, MAX_RESULTS).map(([userId, x]) => `${nameIn(market.space, userId)} ${formatSigned(x)}`)
    const payout = paid.length
      ? `Paid ${formatMoney(total)} to ${people(paid.length, 'person').replace('persons', 'people')}.${results.length ? ` Results: ${results.join(', ')}${made.length > results.length ? ', …' : ''}.` : ''}`
      : 'Nobody held the winning side.'
    // the judge's own stake, in the open
    const stake = (market.holdings[by]?.shares ?? []).flatMap((s, i) => s >= DUST ? [`${formatShares(s)} ${market.options[i]}`] : [])
    const judge = stake.length ? `\nResolved by ${nameIn(market.space, by)}, who held ${stake.join(' and ')}.` : ''
    const fees = settlement.creatorBonus ? `\n${nameIn(market.space, market.creatorId)} earned ${formatMoney(settlement.creatorBonus)} in fees from ${people(others(market))}.` : ''
    for (const id of M.watching(resolved)) {
      const mine = M.profits(resolved)[id]
      if (id !== by) void postToUser(robot, id, `🔔 ${head} resolved **${label(market, outcome)}**.${mine !== undefined && market.holdings[id] ? ` You made ${formatSigned(mine)}.` : ''}${linkOf(market) ? `\n${linkOf(market)}` : ''}`)
    }
    return `✅ Market ${head} resolved. ${line} (It closed at ${odds(odd)} ${spark(market, outcome)}.)\n${payout}${judge}${fees}`
  }

  // markets live in servers; each server has its own
  const guildStore = async (res: Response): Promise<SpaceStore | undefined> => {
    const scope = policyFor(robot).scopeOf(res.message.room, res.message.user?.message as RawLike | undefined)
    if (scope.kind === 'guild') return storeFor(robot, spaceOfScope(scope))
    await res.send('Markets only run in Discord servers. Try this in a channel there.')
    return undefined
  }

  const miss = (why: string) => count(robot, `market.miss.${why}`)

  const choices = (markets: Market[]): string[] =>
    markets.slice(0, 5).map(m => `${tag(m)} ${m.question}`).concat(markets.length > 5 ? [`…and ${markets.length - 5} more`] : [])

  // market by #id, reply, sole candidate or question words
  const locate = async (res: Response, store: SpaceStore, text: string, pool: () => Market[], want: 'outcome' | 'maybe' | 'none'): Promise<Target | undefined> => {
    const tail = text.trim()
    const numbered = tail.match(/^(.*?)\s*(?:\b(?:in|of|on)\s+)?#(\d+)$/i)
    const replied = numbered ? undefined : anchors.replyAnchor(robot, res, KIND)
    const candidates = numbered || replied ? [] : pool()
    const only = candidates.length === 1 ? candidates[0] : undefined
    const id = numbered ? Number(numbered[2]) : replied ? Number(replied.ref) : undefined

    // outcome words then question words, longest outcome first
    const fit = (market: Market, words: string[]): Target | undefined => {
      for (let k = want === 'none' ? 0 : words.length; k >= 0; k--) {
        const outcome = k ? M.matchOutcome(market, words.slice(0, k).join(' ')) : undefined
        if (k ? outcome === undefined : want === 'outcome') continue
        if (hinted(market, wordsOf(words.slice(k).join(' ')))) return { market, outcome }
      }
      return undefined
    }

    if (id === undefined) {
      const words = tail.split(/\s+/).filter(Boolean)
      const fits = candidates.flatMap(m => fit(m, words) ?? [])
      if (fits.length === 1) return fits[0]
      if (!only || fits.length) {
        miss(fits.length ? 'ambiguous' : candidates.length ? 'unknown' : 'none')
        const listed = fits.length ? fits.map(f => f.market) : candidates
        await res.send(listed.length
          ? ['Which market? Reply to its message, add its number, or a word from its question:', ...choices(listed)].join('\n')
          : `There's no market that fits. \`${robot.name} markets\` lists the open ones.`)
        return undefined
      }
    }

    const market = only ?? M.getMarket(store, id!)
    if (!market) {
      miss('unknown')
      await res.send(`There's no market #${id}.`)
      return undefined
    }
    const said = (numbered ? numbered[1]! : tail).trim()
    if (want === 'none' || (!said && want === 'maybe')) return { market }
    const outcome = said ? M.matchOutcome(market, said) : undefined
    if (outcome === undefined) {
      miss('outcome')
      await res.send(said
        ? `#${market.id} has no outcome "${said}". Pick one of: ${market.options.join(', ')}.`
        : `Which outcome? Pick one of: ${market.options.join(', ')}.`)
      return undefined
    }
    return { market, outcome }
  }

  // waiting on a yes, by room and user
  const pending = new Map<string, Pending>()

  // buy, or just work out what buying would do
  const doBuy = async (store: SpaceStore, userId: string, room: string, id: number, outcome: number, wanted: number, { limit, note, mode = 'go' }: { limit?: number, note?: string, mode?: 'go' | 'force' | 'preview' } = {}): Promise<Done> => {
    const market = M.getMarket(store, id)
    if (!market) return { text: `There's no market #${id}.` }
    const closed = tradable(market)
    if (closed) return { text: closed }
    const name = market.options[outcome]!
    const subject = M.subjectOf(market)
    if (subject === userId && market.subject) return { text: `#${market.id} is about you, so you can't trade on it.` }
    // backing yourself, never betting on your own failure
    if (subject === userId && outcome !== 0) return { text: `#${market.id} is about you, so you can only bet YES on it. Back yourself!` }
    if (wanted < MIN_TRADE) return { text: `Bet at least ${formatMoney(MIN_TRADE)}.` }
    const now = Date.now()
    const before = M.pricesOf(market)
    let amount = wanted
    if (limit !== undefined) {
      if (before[outcome]! >= limit) return { text: `${name} is already at ${odds(before[outcome]!)} on #${market.id}, at or above your ${percent(limit)} limit. Nothing bought.` }
      amount = Math.min(wanted, M.spendToPrice(market, userId, outcome, limit))
      if (amount < MIN_TRADE) return { text: `${name} is too close to your ${percent(limit)} limit on #${market.id} to buy anything.` }
    }
    const account = M.getAccount(store, userId, now)
    if (amount > account.balance && mode !== 'preview') {
      const invested = M.positionsByUser(store).get(userId)?.worth ?? 0
      return {
        text: account.balance >= MIN_TRADE
          ? `You only have ${formatMoney(account.balance)} to bet.`
          : account.balance + invested < M.balanceFloor()
            ? `You're out of donbucks for now. I top everyone back up to ${formatMoney(M.balanceFloor())} on Mondays.`
            : `Your donbucks are all in markets. \`${robot.name} portfolio\` shows them; selling frees some up.`
      }
    }
    const { market: next, shares, fee } = M.buy(market, userId, outcome, amount, now, note)
    const after = M.pricesOf(next)
    const payout = floorCents(shares)
    const stopped = amount < wanted ? `Stopped at your ${percent(limit!)} limit, so ${formatMoney(amount)} of ${formatMoney(wanted)}. ` : ''
    const each = `${formatPrice(amount, shares)} each${fee ? `, ${formatMoney(fee)} of it the creator's fee` : ''}`
    const wins = `If ${name} wins you get ${formatMoney(payout)}, a ${formatMoney(cents(payout - amount))} profit.`
    const again = `bet ${amount} on ${rawText(name).toLowerCase()} #${market.id}`

    if (mode === 'preview') {
      return {
        text: [
          `Preview for #${market.id} "${market.question}": ${stopped}${formatMoney(amount)} on ${name} buys ${formatShares(shares)} shares (${each}).`,
          `${wins} ${trend(next, outcome, before[outcome]!)}`,
          `Nothing has been traded. \`${robot.name} ${again}\` goes ahead.`
        ].join('\n')
      }
    }

    const dear = amount / shares > TOP_PRICE
    if (mode !== 'force' && (dear || after[outcome]! - before[outcome]! >= M.confirmMove())) {
      pending.set(`${room}:${userId}`, { space: store.space, id, outcome, amount, limit, note, expires: now + CONFIRM_MS })
      count(robot, `market.confirm.${dear ? 'top' : 'move'}`)
      const why = dear
        ? `at ${formatPrice(amount, shares)} a share you'd risk ${formatMoney(amount)} to win ${formatMoney(cents(payout - amount))}`
        : `it would move ${name} from ${odds(before[outcome]!)} to ${odds(after[outcome]!)} in one go`
      return { text: `⚠️ Hold on: ${formatMoney(amount)} on ${name} in #${market.id} buys ${formatShares(shares)} shares, and ${why}.\nSay \`yes\` within a minute to go ahead, \`no\` to drop it. \`up to 70%\` on the end of a bet stops it at a price.` }
    }

    M.saveMarket(store, next)
    M.credit(store, userId, -amount, now, { kind: 'bet', market: market.id, note: `${formatShares(shares)} ${rawText(name)}` })
    refresh(next)
    const because = note ? ` because ${note}` : ''
    const moved = Math.abs(after[outcome]! - before[outcome]!) >= BIG_MOVE
    const story = `#${market.id} "${market.question}": ${trend(next, outcome, before[outcome]!)} after ${nameIn(market.space, userId)} bet ${formatMoney(amount)}${because}.`
    if (moved) notify(next, story, userId)
    return {
      market: next,
      moved: moved ? `📈 ${story}` : undefined,
      news: `${moved ? '📈' : '💬'} ${nameIn(market.space, userId)} bet ${formatMoney(amount)} on ${name}${because}. ${trend(next, outcome, before[outcome]!)}`,
      text: [
        `${stopped}Bought ${formatShares(shares)} ${name} shares on #${market.id} for ${formatMoney(amount)} (${each}).`,
        `${wins} Balance ${formatMoney(cents(account.balance - amount))}.`,
        trend(next, outcome, before[outcome]!)
      ].join('\n')
    }
  }

  // sell, or just work out what selling would fetch
  const doSell = (store: SpaceStore, userId: string, id: number, quantity: Quantity, outcome?: number, preview = false): Done => {
    const market = M.getMarket(store, id)
    if (!market) return { text: `There's no market #${id}.` }
    const closed = tradable(market)
    if (closed) return { text: closed }
    const mine = held(market, userId)
    if (mine.length === 0) return { text: `You don't hold anything on #${market.id}.` }
    const all = quantity === 'all'
    const money = !all && 'money' in quantity ? quantity.money : undefined
    if (outcome === undefined && !all && mine.length > 1) return { text: `Which side? You hold ${mine.map(i => market.options[i]).join(' and ')} on #${market.id}.` }
    const outcomes = outcome !== undefined ? [outcome] : mine

    const now = Date.now()
    let next = market
    let total = 0
    let sharesSold = 0
    const sold: string[] = []
    for (const i of outcomes) {
      const owned = next.holdings[userId]?.shares[i] ?? 0
      // a hair over, so floored proceeds still reach the amount
      const raising = money !== undefined ? sharesToRaise(next.q, next.b, i, money + 0.005) : undefined
      if (money !== undefined && (raising === undefined || raising > owned + 1e-6)) {
        return { text: `Your ${formatShares(owned)} ${market.options[i]} on #${market.id} fetch at most ${formatMoney(floorCents(proceedsFor(next.q, next.b, i, owned)))}.` }
      }
      const shares = all ? owned : money !== undefined ? Math.min(raising!, owned) : (quantity as { shares: number }).shares
      if (shares > owned + 1e-9 || owned <= 1e-9) return { text: `You only have ${formatShares(owned)} ${market.options[i]} on #${market.id}.` }
      const result = M.sell(next, userId, i, Math.min(shares, owned), now)
      next = result.market
      total += result.proceeds
      sharesSold += Math.min(shares, owned)
      sold.push(`${formatShares(shares)} ${market.options[i]}`)
    }
    const each = outcomes.length === 1 ? ` (${formatPrice(total, sharesSold)} each)` : ''
    const moved = outcomes.length === 1 ? trend(next, outcomes[0]!, M.pricesOf(market)[outcomes[0]!]!) : `Now ${priceSummary(next)}.`
    if (preview) return { text: `Preview for #${market.id} "${market.question}": selling ${sold.join(' and ')} shares would fetch ${formatMoney(total)}${each}.\n${moved}\nNothing has been traded.` }
    M.saveMarket(store, next)
    M.credit(store, userId, total, now, { kind: 'sell', market: market.id, note: sold.map(rawText).join(', ') })
    refresh(next)
    const balance = M.getAccount(store, userId).balance
    return {
      market: next,
      news: `💬 ${nameIn(market.space, userId)} sold ${sold.join(' and ')} for ${formatMoney(total)}. ${moved}`,
      text: `Sold ${sold.join(' and ')} shares on #${market.id} for ${formatMoney(total)}${each}. Balance ${formatMoney(balance)}.\n${moved}`
    }
  }

  const chartOf = async (market: Market, tz: string, kind = 'png'): Promise<FileOut> => {
    const svg = chartSvg(market, tz)
    // 2x for sharp text
    const data = kind === 'svg' ? new TextEncoder().encode(svg) : new Uint8Array(await sharp(Buffer.from(svg), { density: 144 }).png().toBuffer())
    return { data, name: `market-${market.id}.${kind}` }
  }

  const tradesOf = (market: Market, tz: string, all = false): Answer => {
    const rows = tradeRows(market, id => rawName(market.space, id), tz)
    if (rows.length === 0) return { text: `No trades on #${market.id} yet.` }
    const capped = market.trades.length >= M.MAX_TRADES ? ` (I keep the last ${M.MAX_TRADES})` : ''
    if (all && rows.length > SHOWN_TRADES) {
      return { text: `All ${rows.length} trades on #${market.id}${capped}:`, files: [{ data: new TextEncoder().encode(`${rows.join('\n')}\n`), name: `market-${market.id}-trades.txt` }] }
    }
    const shown = rows.slice(-SHOWN_TRADES)
    const head = shown.length < rows.length
      ? `Last ${shown.length} of ${rows.length} trades on #${market.id}${capped}. \`${robot.name} market #${market.id} trades all\` has the rest.`
      : `Trades on #${market.id}:`
    return { text: [head, '```', ...shown, '```'].join('\n') }
  }

  const canManage = (res: Response, market: Market): boolean => res.message.user.id === market.creatorId || mayManage(res, 'guild')

  const automatic = (market: Market): boolean => Boolean(market.oracle) && !market.oracleGaveUp

  const unresolved = (store: SpaceStore) => (): Market[] => M.allMarkets(store).filter(m => m.status !== 'resolved')
  const everything = (store: SpaceStore) => (): Market[] => M.allMarkets(store)
  const trading = (store: SpaceStore) => (): Market[] => M.allMarkets(store).filter(m => !tradable(m))

  // card plus the asker's position
  const show = async (res: Response, store: SpaceStore, market: Market, extra: string[] = []) => {
    const userId = res.message.user.id
    const holders = Object.entries(market.holdings)
      .map(([id, h]) => ({ id, i: h.shares.indexOf(Math.max(...h.shares)), shares: Math.max(...h.shares) }))
      .filter(h => h.shares >= DUST)
      .sort((a, b) => b.shares - a.shares)
      .slice(0, 5)
    const mine = market.holdings[userId]
    const lines = [card(market)]
    if (holders.length) lines.push(`Top holders: ${holders.map(h => `${nameIn(market.space, h.id)} ${formatShares(h.shares)} ${market.options[h.i]}`).join(', ')}`)
    if (mine && mine.shares.some(s => s >= DUST)) {
      const holding = mine.shares.flatMap((s, i) => s >= DUST ? [`${formatShares(s)} ${market.options[i]}`] : [])
      const pays = mine.shares.flatMap((s, i) => s >= DUST ? [`${formatMoney(floorCents(s))} if ${market.options[i]} wins`] : [])
      const worth = market.status === 'resolved' ? '' : ` Worth ${formatMoney(M.positionValue(market, mine))} at today's prices; pays ${pays.join(', ')}.`
      lines.push(`You hold ${holding.join(' and ')}, paid ${formatMoney(mine.spent)}.${worth}`)
    }
    if (market.trades.length) lines.push(`\`${robot.name} market #${market.id} chart\` draws it, \`trades\` lists who traded.`)
    const room = res.message.room
    const sent = await postFiles(robot, room, [...lines, ...extra].join('\n'), [], { feature: 'market', components: buttons(market), ...market.anchor && room === market.room ? { replyTo: market.anchor } : {} })
    const ids = anchors.anchorSent(robot, sent, pointer(market, room))
    await addReactions(sent, KIND)
    if (!market.anchor && room === market.room && ids[0]) M.saveMarket(store, { ...M.getMarket(store, market.id)!, anchor: ids[0] })
  }

  // "market is down today" is Roles' business; a ? or resolves makes it a question
  robot.respond(/market (?!#?\d+(?:$|\s+(?:trades|chart|graph)\b)|(?:trades|chart|graph)(?: \w+)?$|help$|leaderboard(?: \w+)?$|calibration$|(?:is|are|was|were) (?!.*(?:\?|\sresolves?\s)))(.+)$/i, { id: 'market.create' }, async res => {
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
    let subject: string | undefined
    if (!auto) {
      // first "resolves", so the criteria may say it again
      const resolving = text.match(/^(.*?\S)\s+resolves?\s+(.+)$/i)
      if (!resolving) {
        // maybe they mean one that's already there
        const words = wordsOf(text)
        const known = words.length ? unresolved(store)().filter(m => hinted(m, words)) : []
        const fresh = `To open a new one, say how you'll decide it after \`resolves\`.`
        if (known.length === 1) await show(res, store, known[0]!, [fresh])
        else if (known.length) await res.send(['Markets like that:', ...choices(known), fresh].join('\n'))
        else await res.send(`Say how you'll decide it, after \`resolves\`: \`${robot.name} market will it snow this week? resolves yes if Heathrow records snowfall closes sunday\``)
        return
      }
      text = required(resolving, 1)
      criteria = plain(required(resolving, 2))
      if (criteria.length > MAX_CRITERIA) {
        await res.send(`Keep the resolution under ${MAX_CRITERIA} characters.`)
        return
      }
      const about = text.match(/^(.*\S)\s+about\s+(<@!?\d+>|@[\w.-]+)$/i)
      if (about) {
        const found = findUser(robot, store.space, required(about, 2))
        if (typeof found === 'string') {
          await res.send(found)
          return
        }
        subject = found.id
        text = required(about, 1)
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
    const open = unresolved(store)().filter(m => m.creatorId === userId).length
    if (open >= MAX_OPEN && !mayManage(res, 'guild')) {
      await res.send(`You already have ${open} unresolved markets. Resolve some first.`)
      return
    }

    const options = given.length ? given : M.YES_NO
    const draft = M.newMarket({ id: 0, question, options, creatorId: userId, space: store.space, room: res.message.room, createdAt: now, closesAt, b: M.marketLiquidity(store, now) })
    const account = M.getAccount(store, userId, now)
    if (account.balance < draft.ante) {
      await res.send(`Opening a market takes ${formatMoney(draft.ante)} and you have ${formatMoney(account.balance)}.`)
      return
    }
    const market: Market = { ...draft, id: M.nextMarketId(store), criteria, subject, oracle: auto && made ? { kind: auto.spec.kind, params: made.params } : undefined }
    market.closeJob = jobs.add({ at: closesAt, tz: 'UTC', data: { id: market.id, space: market.space, kind: 'close' } }).id
    M.saveMarket(store, market)
    M.credit(store, userId, -market.ante, now, { kind: 'ante', market: market.id })
    const cut = M.feeRate() ? `, plus ${rate(M.feeRate())} of every bet` : ''
    const sent = await postFiles(robot, market.room, [
      card(market),
      `${nameIn(market.space, userId)} put up ${formatMoney(market.ante)} to seed it, and gets back whatever the traders don't win (less if they call it right, more if they don't)${cut}.${market.oracle ? ' I settle this one myself from the data.' : ''}`,
      `Each share pays ${formatMoney(1)} if its answer wins, and its price is the odds. \`${robot.name} market help\` has more.`
    ].join('\n'), [], { feature: 'market', components: buttons(market) })
    const ids = anchors.anchorSent(robot, sent, pointer(market))
    if (ids[0]) M.saveMarket(store, { ...M.getMarket(store, market.id)!, anchor: ids[0] })
    await addReactions(sent, KIND)
  })

  robot.respond(/market(?: #?(\d+))?$/i, { id: 'market.show' }, async res => {
    const store = await guildStore(res)
    if (!store) return
    const found = await locate(res, store, res.match[1] ? `#${res.match[1]}` : '', everything(store), 'none')
    if (found) await show(res, store, found.market)
  })

  robot.respond(/(?:market )?(?:#?(\d+) )?(trades|chart|graph)(?: (all|png|svg))?(?: #?(\d+))?$/i, { id: 'market.detail' }, async res => {
    const store = await guildStore(res)
    if (!store) return
    const id = res.match[1] ?? res.match[4]
    const found = await locate(res, store, id ? `#${id}` : '', everything(store), 'none')
    if (!found) return
    const { market } = found
    const tz = userTz(robot, res.message.user.id)
    const option = (res.match[3] ?? '').toLowerCase()
    if (required(res.match, 2).toLowerCase() === 'trades') {
      const answer = tradesOf(market, tz, option === 'all')
      if (answer.files) await postFiles(robot, res.message.room, answer.text, answer.files)
      else await tell(res, market, answer.text)
      return
    }
    try {
      await postFiles(robot, res.message.room, '', [await chartOf(market, tz, option === 'svg' ? 'svg' : 'png')])
    } catch (error) {
      robot.logger.error(`market: drawing #${market.id} failed: ${String(error)}`)
      await res.send(`I couldn't draw #${market.id}.`)
    }
  })

  robot.respond(/markets(?: (mine|closed|resolved|all|new))?$/i, { id: 'market.list' }, async res => {
    const store = await guildStore(res)
    if (!store) return
    const filter = (res.match[1] ?? 'open').toLowerCase()
    const userId = res.message.user.id
    const tz = userTz(robot, userId)
    const markets = M.allMarkets(store).filter(m =>
      filter === 'all' ? true
        : filter === 'mine' ? m.creatorId === userId || Boolean(m.holdings[userId])
          : filter === 'new' ? m.status === 'open' : m.status === filter)
    if (markets.length === 0) {
      await res.send(filter === 'open' || filter === 'new' ? `No open markets. Start one with \`${robot.name} market <question>\`.` : `No ${filter} markets.`)
      return
    }
    const sorted = filter === 'open' ? [...markets].sort((a, b) => a.closesAt - b.closesAt) : [...markets].reverse()
    const lines = sorted.slice(0, MAX_LISTED).map(m => {
      const p = M.pricesOf(m)
      const i = M.isBinary(m) ? 0 : p.indexOf(Math.max(...p))
      const lead = `${m.options[i]} ${odds(p[i]!)}${m.history.length > 1 ? ` ${spark(m, i)}` : ''}`
      const tail = m.status === 'resolved' ? `→ ${label(m, m.outcome!)}` : m.status === 'closed' ? 'closed' : `closes ${formatWhen(m.closesAt, tz)}`
      const volume = m.trades.length ? ` · ${formatMoney(M.volumeOf(m))} by ${Object.keys(m.holdings).length}` : ''
      const mine = (m.holdings[userId]?.shares ?? []).flatMap((s, k) => s >= DUST ? [`${formatShares(s)} ${m.options[k]}`] : [])
      return `${tag(m)} ${m.question} — ${lead} · ${tail}${volume}${mine.length ? ` · you hold ${mine.join(', ')}` : ''}`
    })
    if (sorted.length > MAX_LISTED) lines.push(`…and ${sorted.length - MAX_LISTED} more`)
    await res.send(lines.join('\n'))
  })

  // outcome, market, limit and reason after the amount
  const betParts = (text: string): { tail: string, limit?: number, note?: string } => {
    const because = text.match(/^(.*?)\s*\bbecause\s+(.+)$/i)
    const rest = because ? because[1]! : text
    const capped = rest.match(LIMIT)
    const limit = capped ? Number(capped[1]) / 100 : undefined
    const tail = (capped ? rest.replace(LIMIT, ' ') : rest).trim().replace(/^on\s+/i, '')
    return { tail, limit: limit && limit > 0 && limit < 1 ? limit : undefined, note: because ? plain(because[2]!.trim().slice(0, MAX_REASON)) : undefined }
  }

  const bet = async (res: Response, amountText: string, rest: string, preview: boolean) => {
    const store = await guildStore(res)
    if (!store) return
    const userId = res.message.user.id
    const { tail, limit, note } = betParts(rest)
    const found = await locate(res, store, tail, trading(store), 'outcome')
    if (!found) return
    const done = await doBuy(store, userId, res.message.room, found.market.id, found.outcome!, cents(Number(amountText)), { limit, note, mode: preview ? 'preview' : 'go' })
    await tell(res, done.market ?? found.market, done.text)
    if (done.market && done.moved) await announce(done.market, done.moved, res.message.room)
  }

  const quantityOf = (match: MatchArray, at: number): Quantity =>
    required(match, at).toLowerCase() === 'all' ? 'all' : match[at + 1] || match[at + 3] ? { money: Number(match[at + 2]) } : { shares: Number(match[at + 2]) }

  const sellFrom = async (res: Response, quantity: Quantity, rest: string, preview: boolean) => {
    const store = await guildStore(res)
    if (!store) return
    const userId = res.message.user.id
    const found = await locate(res, store, rest.replace(/^(?:of|on|in)\s+(?!#)/i, ''), () => trading(store)().filter(m => held(m, userId).length), 'maybe')
    if (!found) return
    const done = doSell(store, userId, found.market.id, quantity, found.outcome, preview)
    await tell(res, done.market ?? found.market, done.text)
  }

  robot.respond(new RegExp(BET, 'i'), { id: 'market.bet' }, res => bet(res, required(res.match, 1), res.match[2] ?? '', false))

  robot.respond(new RegExp(SELL, 'i'), { id: 'market.sell' }, res => sellFrom(res, quantityOf(res.match, 1), res.match[5] ?? '', false))

  robot.respond(new RegExp(`(?:preview|what if i) ${SELL}`, 'i'), { id: 'market.preview.sell' }, res => sellFrom(res, quantityOf(res.match, 1), res.match[5] ?? '', true))

  robot.respond(new RegExp(String.raw`(?:preview|what if i) (?:(?:bet|buy) )?(?:D\$)?${AMOUNT}\s*(?:D\$|donbucks?)?(?: (.+))?$`, 'i'), { id: 'market.preview' }, res => bet(res, required(res.match, 1), res.match[2] ?? '', true))

  // a yes or no, only while a bet is waiting on one
  robot.listen((message: TextMessage) => {
    const waiting = pending.get(`${message.room}:${message.user?.id}`)
    if (!waiting || typeof message.text !== 'string') return false
    return message.text.match(/^\s*(?:\S+[:,]?\s+)?(yes|y|yep|yeah|ok|confirm|go ahead|no|n|nope|cancel)[.!]?\s*$/i) ?? false
  }, { id: 'market.confirm' }, async res => {
    const key = `${res.message.room}:${res.message.user.id}`
    const waiting = pending.get(key)
    pending.delete(key)
    if (!waiting) return
    if (waiting.expires < Date.now()) {
      await res.send('That bet timed out. Say it again if you still want it.')
      return
    }
    if (/^(?:no|n|nope|cancel)$/i.test(required(res.match, 1))) {
      await res.send('Dropped, nothing was bought.')
      return
    }
    const store = storeFor(robot, waiting.space)
    const done = await doBuy(store, res.message.user.id, res.message.room, waiting.id, waiting.outcome, waiting.amount, { limit: waiting.limit, note: waiting.note, mode: 'force' })
    const market = done.market ?? M.getMarket(store, waiting.id)
    if (market) await tell(res, market, done.text)
    else await res.send(done.text)
    if (done.market && done.moved) await announce(done.market, done.moved, res.message.room)
  })

  // trade-shaped but not quite
  robot.respond(/((?:bet|buy|sell) (?:all\b|D\$|\.?\d).*)$/i, { id: 'market.fallback' }, async res => {
    const text = required(res.match, 1)
    if (new RegExp(`^${BET}`, 'i').test(text) || new RegExp(`^${SELL}`, 'i').test(text)) return
    const store = await guildStore(res)
    if (!store) return
    miss('usage')
    await res.send(/\d\.\d{3}/.test(text)
      ? `Amounts go to two decimal places, like ${formatMoney(1.25)}.`
      : `Try \`${robot.name} bet 10 on yes #<id>\` or \`${robot.name} sell all #<id>\`. \`${robot.name} markets\` lists the open ones.`)
  })

  robot.respond(/market help$/i, { id: 'market.help' }, async res => {
    const name = robot.name
    await res.send([
      '🔮 *How markets work*',
      `• Each share pays ${formatMoney(1)} if its answer turns out right, and nothing if not.`,
      `• A share's price is the market's odds: YES at 70% costs about ${formatMoney(0.7)}. Buying pushes the price up, selling pushes it down.`,
      `• Buy what you think is too cheap: \`${name} bet 10 on yes #3\`. \`${name} preview 10 on yes #3\` shows what you'd get first, and \`up to 80%\` on the end stops buying at that price. Sell any time before the close at the going price: \`${name} sell all #3\`, or \`${name} sell D$5 yes #3\`.`,
      '• You can skip the number: reply to any message about a market (`bet 10 on yes`), use the buttons under its card, or add a word from its question. React 📈 for the chart, 📜 for the trades, 👀 to follow it.',
      `• Opening a market costs an ante that funds the trading. You get back whatever traders don't win, so less when the crowd calls it right and more when it doesn't, plus ${rate(M.feeRate())} of every bet. Say how you'll decide: \`${name} market will it snow? resolves yes if Heathrow records snowfall\`.`,
      `• You start with ${formatMoney(M.startingBalance())}. Every Monday, money at risk in open markets earns ${rate(M.interestRate())} (not on outcomes priced above ${percent(M.SURE)}) and cash above ${formatMoney(M.balanceFloor())} loses ${rate(M.idleTax())}, so keep it moving. Anyone worth less than ${formatMoney(M.balanceFloor())} is topped back up. Nothing here is real money.`,
      `• \`${name} markets\` lists what's open, \`${name} portfolio\` shows your positions, \`${name} ledger\` everything that moved your balance, \`${name} tip @someone 5 for <reason>\` says thanks.`
    ].join('\n'))
  })

  robot.respond(/close(?: #(\d+))?$/i, { id: 'market.close' }, async res => {
    const store = await guildStore(res)
    if (!store) return
    const found = await locate(res, store, res.match[1] ? `#${res.match[1]}` : '', () => M.allMarkets(store).filter(m => m.status === 'open' && canManage(res, m)), 'none')
    if (!found) return
    const { market } = found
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

  robot.respond(/resolve (.+?)\s*$/i, { id: 'market.resolve' }, async res => {
    const store = await guildStore(res)
    if (!store) return
    const said = required(res.match, 1)
    // number first or last
    const led = said.match(/^#(\d+)(?: as| to)?\s+(.+)$/i)
    const trailed = led ? undefined : said.match(/^(?:as |to )?(.+?)\s+#(\d+)$/i)
    const id = led?.[1] ?? trailed?.[2]
    const answer = (led?.[2] ?? trailed?.[1] ?? said.replace(/^(?:as|to)\s+/i, '')).trim()
    const found = await locate(res, store, id ? `#${id}` : '', () => unresolved(store)().filter(m => canManage(res, m) && !automatic(m)), 'none')
    if (!found) return
    const { market } = found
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
    const outcome = /^(?:n\/?a|cancel(?:led)?|void)$/i.test(answer) ? 'na' : M.matchOutcome(market, answer)
    if (outcome === undefined) {
      await res.send(`#${market.id} has no outcome "${answer}". Pick one of: ${market.options.join(', ')}, or n/a.`)
      return
    }
    const text = resolveMarket(market, outcome, res.message.user.id)
    await post(market, text)
    if (res.message.room !== market.room) await res.send(`Resolved #${market.id} as ${label(market, outcome)}.`)
  })

  robot.respond(/(un)?watch(?: (.+))?$/i, { id: 'market.watch' }, async res => {
    const store = await guildStore(res)
    if (!store) return
    const found = await locate(res, store, res.match[2] ?? '', unresolved(store), 'none')
    if (!found) return
    const on = !res.match[1]
    M.saveMarket(store, M.setWatching(found.market, res.message.user.id, on))
    await tell(res, found.market, on
      ? `👀 Watching #${found.market.id} "${found.market.question}". I'll DM you when it moves a lot, closes or resolves.`
      : `Muted #${found.market.id}. No more DMs about it.`)
  })

  robot.respond(/(?:my )?balance$/i, { id: 'market.balance' }, async res => {
    const store = await guildStore(res)
    if (!store) return
    const userId = res.message.user.id
    const account = M.getAccount(store, userId)
    const open = unresolved(store)().filter(m => m.holdings[userId]?.shares.some(s => s >= DUST))
    const worth = open.reduce((sum, m) => sum + M.positionValue(m, m.holdings[userId]!), 0)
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

  const ENTRY_LABEL: Record<Entry['kind'], string> = { start: 'start', ante: 'ante', bet: 'bought', sell: 'sold', payout: 'payout', refund: 'ante back', fees: 'fees', undo: 'reversed', tip: 'tip', interest: 'interest', tax: 'tax', topup: 'top-up', adjust: 'earlier' }

  robot.respond(/ledger(?: #(\d+))?( all)?$/i, { id: 'market.ledger' }, async res => {
    const store = await guildStore(res)
    if (!store) return
    const tz = userTz(robot, res.message.user.id)
    const id = res.match[1] ? Number(res.match[1]) : undefined
    const entries = M.ledgerOf(store, res.message.user.id).filter(e => id === undefined || e.market === id)
    if (entries.length === 0) {
      await res.send(id === undefined ? 'Nothing has moved your balance yet.' : `Nothing on #${id} has moved your balance.`)
      return
    }
    const cells = entries.map(e => [stamp(e.ts, tz), ENTRY_LABEL[e.kind], e.market ? `#${e.market}` : '', (e.note ?? '').replace(/`/g, "'"), formatSigned(e.amount), formatMoney(e.balance)])
    const widths = cells.reduce((w, r) => r.map((c, i) => Math.max(w[i] ?? 0, c.length)), [] as number[])
    const rows = cells.map(r => r.map((c, i) => i >= 4 ? c.padStart(widths[i]!) : c.padEnd(widths[i]!)).join('  ').trimEnd())
    const about = id === undefined ? 'your ledger' : `your ledger for #${id}`
    if (res.match[2] && rows.length > SHOWN_ENTRIES) {
      await postFiles(robot, res.message.room, `All ${rows.length} lines of ${about}:`, [{ data: new TextEncoder().encode(`${rows.join('\n')}\n`), name: 'ledger.txt' }])
      return
    }
    const shown = rows.slice(-SHOWN_ENTRIES)
    const head = shown.length < rows.length
      ? `Last ${shown.length} of ${rows.length} lines of ${about}, balance on the right. \`${robot.name} ledger${id === undefined ? '' : ` #${id}`} all\` has the rest.`
      : `${about[0]!.toUpperCase()}${about.slice(1)}, balance on the right:`
    await res.send([head, '```', ...shown, '```'].join('\n'))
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
    const account = M.getAccount(store, from.id, now)
    const left = M.tipsLeft(account, now)
    // first failing check wins
    const refusal = ([
      [to.id === from.id, "You can't tip yourself."],
      [amount < MIN_TRADE, `Tip at least ${formatMoney(MIN_TRADE)}.`],
      [!M.hasTraded(store, from.id), 'Make a trade or open a market first, then you can tip.'],
      [!M.hasTraded(store, to.id), `${to.name ?? 'They'} hasn't traded yet, so can't take tips.`],
      [left <= 0, `You've tipped your ${formatMoney(M.tipCap())} for this week. More on Monday.`],
      [amount > left, `You can tip ${formatMoney(left)} more this week.`],
      [amount > account.balance, `You only have ${formatMoney(account.balance)}.`]
    ] as const).find(([failed]) => failed)?.[1]
    if (refusal) {
      await res.send(refusal)
      return
    }
    M.tip(store, from.id, to.id, amount, now, { from: rawName(store.space, from.id), to: rawName(store.space, to.id) })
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
    if (!self && !M.hasAccount(store, user.id)) {
      await res.send(`${nameIn(store.space, user.id)} hasn't traded here yet.`)
      return
    }
    const account = M.getAccount(store, user.id)
    const positions = unresolved(store)().filter(m => m.holdings[user.id]?.shares.some(s => s >= DUST))
    let worth = 0
    const lines = positions.map(m => {
      const h = m.holdings[user.id]!
      const value = M.positionValue(m, h)
      worth += value
      const holding = h.shares.flatMap((s, i) => s >= DUST ? [`${formatShares(s)} ${m.options[i]}`] : [])
      const pays = h.shares.flatMap((s, i) => s >= DUST ? [`${formatMoney(floorCents(s))} if ${m.options[i]}`] : [])
      const top = h.shares.indexOf(Math.max(...h.shares))
      return `${tag(m)} ${m.question} ${spark(m, top)} — ${holding.join(', ')}, worth ${formatMoney(value)} (paid ${formatMoney(h.spent)}, ${formatSigned(value - h.spent)}), pays ${pays.join(', ')}`
    })
    const who = self ? 'You have' : `${nameIn(store.space, user.id)} has`
    const head = `${who} ${formatMoney(account.balance)}${positions.length ? ` plus ${formatMoney(worth)} in ${positions.length === 1 ? 'one market' : `${positions.length} markets`}` : ', no open positions'}.`
    await res.send([head, ...lines].join('\n'))
  })

  robot.respond(/market leaderboard(?: (profit|calibration))?$/i, { id: 'market.leaderboard' }, async res => {
    const store = await guildStore(res)
    if (!store) return
    const markets = M.allMarkets(store)
    if ((res.match[1] ?? 'profit').toLowerCase() === 'calibration') {
      const scores = new Map<string, number[]>()
      for (const m of markets) {
        if (m.status !== 'resolved' || m.outcome === 'na') continue
        for (const userId of Object.keys(m.holdings)) {
          const forecast = M.forecastOf(m, userId)
          if (forecast) scores.set(userId, [...scores.get(userId) ?? [], M.brier(forecast, m.outcome!)])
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
        for (const [userId, x] of Object.entries(M.profits(m))) add(userId, x)
      } else {
        for (const [userId, h] of Object.entries(m.holdings)) add(userId, M.positionValue(m, h) - h.spent)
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
    for (const m of M.allMarkets(store)) {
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

  // the market a button or reaction is on
  const behind = (ctx: ControlContext): { store: SpaceStore, market: Market } | undefined => {
    const space = spaceOf(robot, ctx.anchor.room)
    if (!space.startsWith('g:')) return undefined
    const store = storeFor(robot, space)
    const market = M.getMarket(store, Number(ctx.anchor.ref))
    return market && { store, market }
  }

  const GONE = "I can't find that market any more."

  // button trades get a public line where they were made
  const traded = async (ctx: ControlContext, done: Done): Promise<string> => {
    const market = done.market
    if (!market || !done.news) return done.text
    await anchors.postAnchored(robot, ctx.room, done.news, { ...pointer(market, ctx.room), feature: 'market', replyTo: ctx.messageId })
    // a card elsewhere than the anchor
    if (ctx.messageId !== market.anchor) void editMessage(robot, ctx.room, ctx.messageId, card(market), { components: buttons(market) })
    if (done.moved) await announce(market, done.moved, ctx.room)
    return done.text
  }

  const amountField = { id: 'amount', label: 'Donbucks to bet', placeholder: '10', required: true }
  const limitField = { id: 'limit', label: 'Stop buying at this price (optional)', placeholder: '80%' }
  const noteField = { id: 'note', label: 'Why? Shown with the trade (optional)' }

  const buyWith = (pick: (market: Market, values: Record<string, string>) => number | undefined) => async (ctx: ControlContext): Promise<string> => {
    const at = behind(ctx)
    if (!at) return GONE
    const amount = ctx.values.amount?.match(new RegExp(String.raw`^(?:D\$)?\s*${AMOUNT}$`, 'i'))
    if (!amount) return `"${ctx.values.amount}" isn't an amount. Try something like 10 or 2.50.`
    const outcome = pick(at.market, ctx.values)
    if (outcome === undefined) return `#${at.market.id} has no outcome "${ctx.values.outcome}". Pick one of: ${at.market.options.join(', ')}.`
    const capped = ctx.values.limit?.match(/^(\d{1,2}(?:\.\d+)?)\s*%?$/)
    if (ctx.values.limit && !capped) return `"${ctx.values.limit}" isn't a price. Try something like 80%.`
    const note = ctx.values.note ? plain(ctx.values.note.slice(0, MAX_REASON)) : undefined
    return traded(ctx, await doBuy(at.store, ctx.userId, ctx.room, at.market.id, outcome, cents(Number(amount[1])), { limit: capped ? Number(capped[1]) / 100 : undefined, note }))
  }

  const betForm = (side: string) => (anchor: anchors.Anchor) => ({ title: `Bet ${side} on #${anchor.ref}`, fields: [amountField, limitField, noteField] })

  defineControls({
    kind: KIND,
    feature: 'market',
    controls: [
      { id: 'yes', label: 'Bet YES', style: 'success', form: betForm('YES'), run: buyWith(() => 0) },
      { id: 'no', label: 'Bet NO', style: 'danger', form: betForm('NO'), run: buyWith(() => 1) },
      {
        id: 'bet',
        label: 'Bet',
        style: 'primary',
        form: anchor => ({ title: `Bet on #${anchor.ref}`, fields: [{ id: 'outcome', label: 'Which outcome', required: true }, amountField, limitField, noteField] }),
        run: buyWith((market, values) => M.matchOutcome(market, values.outcome ?? ''))
      },
      {
        id: 'sell',
        label: 'Sell',
        form: anchor => ({
          title: `Sell on #${anchor.ref}`,
          fields: [
            { id: 'what', label: 'How much: all, shares, or D$ to raise', value: 'all', required: true },
            { id: 'outcome', label: 'Which outcome (if you hold several)' }
          ]
        }),
        run: async ctx => {
          const at = behind(ctx)
          if (!at) return GONE
          const what = (ctx.values.what ?? 'all').match(new RegExp(String.raw`^(all|(D\$)?\s*${AMOUNT}(\s*(?:D\$|donbucks?))?)$`, 'i'))
          if (!what) return `"${ctx.values.what}" isn't something I can sell. Try all, 5 (shares) or D$5.`
          const outcome = ctx.values.outcome ? M.matchOutcome(at.market, ctx.values.outcome) : undefined
          if (ctx.values.outcome && outcome === undefined) return `#${at.market.id} has no outcome "${ctx.values.outcome}". Pick one of: ${at.market.options.join(', ')}.`
          return traded(ctx, doSell(at.store, ctx.userId, at.market.id, quantityOf(what, 1), outcome))
        }
      },
      {
        id: 'chart',
        label: 'Chart',
        emoji: '📈',
        reaction: true,
        run: async ctx => {
          const at = behind(ctx)
          if (!at) return GONE
          return { text: `#${at.market.id} "${at.market.question}"`, files: [await chartOf(at.market, userTz(robot, ctx.userId))] }
        }
      },
      {
        id: 'trades',
        label: 'Trades',
        emoji: '📜',
        reaction: true,
        run: ctx => {
          const at = behind(ctx)
          return at ? tradesOf(at.market, userTz(robot, ctx.userId)) : GONE
        }
      },
      {
        id: 'watch',
        label: 'Watch',
        emoji: '👀',
        reaction: true,
        undoable: true,
        run: ctx => {
          const at = behind(ctx)
          if (!at) return GONE
          // a button flips it, a reaction says which way
          const on = ctx.via === 'reaction' ? !ctx.removed : !M.watching(at.market).includes(ctx.userId)
          M.saveMarket(at.store, M.setWatching(at.market, ctx.userId, on))
          if (ctx.via === 'reaction') return undefined
          return on ? `👀 Watching #${at.market.id}. I'll DM you when it moves a lot, closes or resolves.` : `Muted #${at.market.id}. No more DMs about it.`
        }
      }
    ]
  })
  installControls(robot)
  anchors.hearReplies(robot, KIND, /^\s*(bet|buy|sell|preview|close|resolve|watch|unwatch|chart|graph|trades)\b/i)
}
