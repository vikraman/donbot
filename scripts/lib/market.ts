import type { Robot } from 'hubot'

import { entriesWithPrefix } from './brainScan.ts'
import { ante, prices, proceedsFor, sharesFor, withShares } from './lmsr.ts'
import type { SpaceId, SpaceStore } from './spaces.ts'
import { DAY_MS } from './time.ts'

export interface Holding {
  shares: number[]
  // net donbucks put in, buys minus sells
  spent: number
}

export interface Trade {
  ts: number
  userId: string
  outcome: number
  // negative for sells
  shares: number
  // donbucks paid, negative for sells
  amount: number
  // prices right after
  p: number[]
}

export interface Oracle {
  kind: string
  params: Record<string, string | number>
}

export type Outcome = number | 'na'

export interface Market {
  id: number
  question: string
  // how the creator will decide; auto markets have none
  criteria?: string
  options: string[]
  b: number
  q: number[]
  // donbucks held: ante plus net trading
  pool: number
  ante: number
  creatorId: string
  // always a guild
  space: SpaceId
  room: string
  createdAt: number
  closesAt: number
  status: 'open' | 'closed' | 'resolved'
  closeJob?: string
  closePrices?: number[]
  outcome?: Outcome
  resolvedAt?: number
  resolvedBy?: string
  oracle?: Oracle
  // the data never settled it, so the creator resolves by hand
  oracleGaveUp?: boolean
  holdings: Record<string, Holding>
  trades: Trade[]
  history: { ts: number, p: number[] }[]
  payouts?: Record<string, number>
  creatorRefund?: number
  creatorBonus?: number
}

export interface Account {
  balance: number
  createdAt: number
  lastActive: number
  // monday the last weekly tick covered
  lastTick: number
  // what the last tick did
  week?: WeekSummary
  // tipped so far in the week starting then
  tipped?: { week: number, amount: number }
}

export interface WeekSummary {
  weeks: number
  interest: number
  tax: number
  topUp: number
}

export const CURRENCY = 'D$'
export const YES_NO = ['YES', 'NO']
export const MAX_TRADES = 500
const MAX_HISTORY = 200
export const ACTIVE_MS = 30 * DAY_MS
const WEEK_MS = 7 * DAY_MS

// zero allowed, blank means the default
const setting = (name: string, fallback: number): number => {
  const value = Number(process.env[name])
  return process.env[name] && Number.isFinite(value) ? value : fallback
}

export const liquidity = (): number => Number(process.env.MARKET_LIQUIDITY) || 20
export const startingBalance = (): number => Number(process.env.MARKET_START) || 100
export const interestRate = (): number => setting('MARKET_INTEREST', 0.01)
export const idleTax = (): number => setting('MARKET_TAX', 0.01)
export const balanceFloor = (): number => setting('MARKET_FLOOR', 10)
export const tipCap = (): number => setting('MARKET_TIP_CAP', 25)
export const creatorBonus = (): number => setting('MARKET_CREATOR_BONUS', 1)

// cents; floor where the pool pays out so it never runs short
export const cents = (x: number): number => Math.round(x * 100) / 100
export const floorCents = (x: number): number => Math.floor(x * 100 + 1e-6) / 100
const ceilCents = (x: number): number => Math.ceil(x * 100 - 1e-6) / 100

export const formatMoney = (x: number): string => {
  const r = cents(x)
  return `${CURRENCY}${Number.isInteger(r) ? r : r.toFixed(2)}`
}

export const formatSigned = (x: number): string => `${cents(x) >= 0 ? '+' : '−'}${formatMoney(Math.abs(x))}`

// floored like payouts
export const formatShares = (x: number): string => {
  const r = floorCents(x)
  return Number.isInteger(r) ? r.toString() : r.toFixed(2)
}

// per-share price
export const formatPrice = (amount: number, shares: number): string => formatMoney(shares > 0 ? amount / shares : 0)

export const percent = (p: number): string => `${Math.round(p * 100)}%`

const marketKey = (id: number): string => `market:${id}`
const accountKey = (userId: string): string => `market:acct:${userId}`

const isMarket = (value: unknown): value is Market =>
  typeof value === 'object' && value !== null && Array.isArray((value as Market).q) && typeof (value as Market).id === 'number'

export const getMarket = (store: SpaceStore, id: number): Market | undefined => {
  const stored = store.get(marketKey(id))
  return isMarket(stored) ? stored : undefined
}

export const saveMarket = (store: SpaceStore, market: Market) => store.set(marketKey(market.id), market)

export const allMarkets = (store: SpaceStore): Market[] =>
  store.entries('market:', isMarket).map(([, m]) => m).sort((a, b) => a.id - b.id)

// across guilds, or in one
export const everyMarket = (robot: Robot, space?: SpaceId): Market[] =>
  entriesWithPrefix(robot, space ? `${space}:market:` : '', isMarket).filter(([key, m]) => space ? !key.includes(':') : key === `${m.space}:market:${m.id}`).map(([, m]) => m)

export const nextMarketId = (store: SpaceStore): number => {
  const id = (Number(store.get('market:next')) || 0) + 1
  store.set('market:next', id)
  return id
}

// mondays 00:00 utc; the epoch was a thursday
const MONDAY_MS = 4 * DAY_MS
export const weekStart = (t: number): number => Math.floor((t - MONDAY_MS) / WEEK_MS) * WEEK_MS + MONDAY_MS

export interface Positions {
  worth: number
  // pays out whatever happens, so it's as good as cash
  safe: number
  // at risk in markets still trading; closed ones earn nothing
  earning: number
}

// everyone's unresolved positions at current prices
export const positionsByUser = (store: SpaceStore): Map<string, Positions> => {
  const all = new Map<string, Positions>()
  for (const market of allMarkets(store)) {
    if (market.status === 'resolved') continue
    for (const [userId, holding] of Object.entries(market.holdings)) {
      const sum = all.get(userId) ?? { worth: 0, safe: 0, earning: 0 }
      const worth = positionValue(market, holding)
      const safe = Math.max(0, Math.min(...holding.shares))
      all.set(userId, { worth: sum.worth + worth, safe: sum.safe + safe, earning: sum.earning + (market.status === 'open' ? Math.max(0, worth - safe) : 0) })
    }
  }
  return all
}

// cash plus positions of everyone who traded in the last 30 days
export const medianWealth = (store: SpaceStore, now = Date.now()): number | undefined => {
  const positions = positionsByUser(store)
  const values = allAccounts(store)
    .filter(([, a]) => now - a.lastActive <= ACTIVE_MS)
    .map(([userId, a]) => a.balance + (positions.get(userId)?.worth ?? 0))
    .sort((a, b) => a - b)
  if (values.length === 0) return undefined
  const mid = Math.floor(values.length / 2)
  return values.length % 2 ? values[mid]! : (values[mid - 1]! + values[mid]!) / 2
}

// steps with every doubling of the median, so prices feel the same as the economy grows
export const marketLiquidity = (store: SpaceStore, now = Date.now()): number => {
  const median = medianWealth(store, now)
  if (!median || median <= 0) return liquidity()
  return liquidity() * 2 ** Math.min(6, Math.max(-3, Math.round(Math.log2(median / startingBalance()))))
}

// interest on what's at risk, tax on cash above the floor, then a top-up to it
const tick = (store: SpaceStore, userId: string, account: Account, now: number): Account => {
  if (account.lastTick + WEEK_MS > now) return account
  const { worth: invested, safe, earning } = positionsByUser(store).get(userId) ?? { worth: 0, safe: 0, earning: 0 }
  const floor = balanceFloor()
  let { balance, lastTick } = account
  const week: WeekSummary = { weeks: 0, interest: 0, tax: 0, topUp: 0 }
  while (lastTick + WEEK_MS <= now) {
    lastTick += WEEK_MS
    const interest = floorCents(earning * interestRate())
    const tax = Math.min(Math.max(0, balance), floorCents(Math.max(0, balance + safe - floor) * idleTax()))
    balance = cents(balance + interest - tax)
    const topUp = Math.max(0, cents(floor - balance - invested))
    balance = cents(balance + topUp)
    week.weeks++
    week.interest = cents(week.interest + interest)
    week.tax = cents(week.tax + tax)
    week.topUp = cents(week.topUp + topUp)
  }
  return { ...account, balance, lastTick, week }
}

// newcomers get the starting balance; saved once money moves, not on a look
export const getAccount = (store: SpaceStore, userId: string, now = Date.now()): Account => {
  const stored = store.get<Account>(accountKey(userId))
  if (!stored || typeof stored.balance !== 'number') return { balance: startingBalance(), createdAt: now, lastActive: 0, lastTick: weekStart(now) }
  const account = tick(store, userId, { ...stored, lastTick: stored.lastTick ?? weekStart(stored.createdAt) }, now)
  if (account.balance !== stored.balance || account.lastTick !== stored.lastTick) store.set(accountKey(userId), account)
  return account
}

export const hasAccount = (store: SpaceStore, userId: string): boolean => store.get(accountKey(userId)) !== null

export const allAccounts = (store: SpaceStore): [string, Account][] =>
  store.entries('market:acct:', (v): v is Account => typeof (v as Account)?.balance === 'number')

// active marks a trade or new market
export const credit = (store: SpaceStore, userId: string, amount: number, active?: number) => {
  const account = getAccount(store, userId, active)
  store.set(accountKey(userId), { ...account, balance: cents(account.balance + amount), lastActive: active ?? account.lastActive })
}

// opened a market or traded in one
export const hasTraded = (store: SpaceStore, userId: string): boolean =>
  allMarkets(store).some(m => m.creatorId === userId || userId in m.holdings)

const tippedThisWeek = (account: Account, now: number): number =>
  account.tipped?.week === weekStart(now) ? account.tipped.amount : 0

export const tipsLeft = (account: Account, now = Date.now()): number => cents(Math.max(0, tipCap() - tippedThisWeek(account, now)))

export const tip = (store: SpaceStore, fromId: string, toId: string, amount: number, now = Date.now()) => {
  const from = getAccount(store, fromId, now)
  store.set(accountKey(fromId), { ...from, balance: cents(from.balance - amount), tipped: { week: weekStart(now), amount: cents(tippedThisWeek(from, now) + amount) } })
  credit(store, toId, amount)
}

export const newMarket = (fields: Pick<Market, 'id' | 'question' | 'options' | 'creatorId' | 'space' | 'room' | 'createdAt' | 'closesAt'> & { b?: number, oracle?: Oracle }): Market => {
  const b = fields.b ?? liquidity()
  const stake = ceilCents(ante(fields.options.length, b))
  const q = fields.options.map(() => 0)
  return {
    ...fields,
    b,
    q,
    pool: stake,
    ante: stake,
    status: 'open',
    holdings: {},
    trades: [],
    history: [{ ts: fields.createdAt, p: prices(q, b) }]
  }
}

export const pricesOf = (market: Market): number[] => prices(market.q, market.b)

const record = (market: Market, trade: Omit<Trade, 'p'>): Market => {
  const p = prices(market.q, market.b)
  return {
    ...market,
    trades: [...market.trades, { ...trade, p }].slice(-MAX_TRADES),
    history: [...market.history, { ts: trade.ts, p }].slice(-MAX_HISTORY)
  }
}

const holdingOf = (market: Market, userId: string): Holding =>
  market.holdings[userId] ?? { shares: market.options.map(() => 0), spent: 0 }

export const buy = (market: Market, userId: string, outcome: number, amount: number, ts = Date.now()): { market: Market, shares: number } => {
  const shares = sharesFor(market.q, market.b, outcome, amount)
  const held = holdingOf(market, userId)
  const holding = { shares: withShares(held.shares, outcome, shares), spent: cents(held.spent + amount) }
  const next = { ...market, q: withShares(market.q, outcome, shares), pool: market.pool + amount, holdings: { ...market.holdings, [userId]: holding } }
  return { market: record(next, { ts, userId, outcome, shares, amount }), shares }
}

export const sell = (market: Market, userId: string, outcome: number, shares: number, ts = Date.now()): { market: Market, proceeds: number } => {
  const proceeds = floorCents(proceedsFor(market.q, market.b, outcome, shares))
  const held = holdingOf(market, userId)
  const left = withShares(held.shares, outcome, -shares).map(s => Math.abs(s) < 1e-9 ? 0 : s)
  const holding = { shares: left, spent: cents(held.spent - proceeds) }
  const next = { ...market, q: withShares(market.q, outcome, -shares), pool: market.pool - proceeds, holdings: { ...market.holdings, [userId]: holding } }
  return { market: record(next, { ts, userId, outcome, shares: -shares, amount: -proceeds }), proceeds }
}

export interface Settlement {
  payouts: Record<string, number>
  creatorRefund: number
  // minted per trader, for drawing a crowd
  creatorBonus: number
}

// n/a refunds what everyone put in, an outcome pays a donbuck a share
export const settle = (market: Market, outcome: Outcome): Settlement => {
  const payouts: Record<string, number> = {}
  for (const [userId, holding] of Object.entries(market.holdings)) {
    const paid = outcome === 'na' ? holding.spent : floorCents(holding.shares[outcome] ?? 0)
    if (paid !== 0) payouts[userId] = paid
  }
  const paidOut = Object.values(payouts).reduce((sum, x) => sum + x, 0)
  const creatorRefund = outcome === 'na' ? market.ante : Math.max(0, floorCents(market.pool - paidOut))
  const traders = Object.keys(market.holdings).filter(id => id !== market.creatorId).length
  const bonus = outcome === 'na' ? 0 : cents(Math.min(market.ante, traders * creatorBonus()))
  return { payouts, creatorRefund, creatorBonus: bonus }
}

// signed donbucks per person a settlement moves
export const ledger = (market: Market, settlement: Settlement, sign = 1): Record<string, number> => {
  const moves: Record<string, number> = {}
  for (const [userId, paid] of Object.entries(settlement.payouts)) moves[userId] = sign * paid
  moves[market.creatorId] = (moves[market.creatorId] ?? 0) + sign * (settlement.creatorRefund + settlement.creatorBonus)
  return moves
}

// what each person made on a resolved market, including the creator's subsidy
export const profits = (market: Market): Record<string, number> => {
  const result: Record<string, number> = {}
  if (market.status !== 'resolved') return result
  for (const [userId, holding] of Object.entries(market.holdings)) {
    result[userId] = cents((market.payouts?.[userId] ?? 0) - holding.spent)
  }
  result[market.creatorId] = cents((result[market.creatorId] ?? 0) + (market.creatorRefund ?? 0) + (market.creatorBonus ?? 0) - market.ante)
  return result
}

// mark to market for unresolved positions
export const positionValue = (market: Market, holding: Holding): number => {
  const p = pricesOf(market)
  return holding.shares.reduce((sum, s, i) => sum + s * p[i]!, 0)
}

const BARS = '▁▂▃▄▅▆▇█'

// narrowest window, so small moves stay small
const MIN_SPAN = 0.25

// scaled to its own range, centred and kept inside 0..1
export const sparkline = (values: number[], width = 16): string => {
  if (values.length === 0) return ''
  const picked = values.length <= width
    ? values
    : Array.from({ length: width }, (_, i) => values[Math.round(i * (values.length - 1) / (width - 1))]!)
  const min = Math.min(...picked)
  const max = Math.max(...picked)
  const span = Math.max(max - min, MIN_SPAN)
  const lo = Math.min(Math.max(0, (min + max - span) / 2), 1 - span)
  return picked.map(v => BARS[Math.min(BARS.length - 1, Math.max(0, Math.floor((v - lo) / span * BARS.length)))]).join('')
}

// sum of squared errors, 0 is perfect
export const brier = (forecast: number[], outcome: number): number =>
  forecast.reduce((sum, p, i) => sum + (p - (i === outcome ? 1 : 0)) ** 2, 0)

// prices after a trader's buys, weighted by stake; sells and dust don't count
export const forecastOf = (market: Market, userId: string): number[] | undefined => {
  const buys = market.trades.filter(t => t.userId === userId && t.amount > 0)
  const total = buys.reduce((sum, t) => sum + t.amount, 0)
  if (total <= 0) return undefined
  return market.options.map((_, i) => buys.reduce((sum, t) => sum + t.amount * t.p[i]!, 0) / total)
}

// whose own doing an auto market is about
export const subjectOf = (market: Market): string | undefined => {
  const id = market.oracle?.params.userId
  return typeof id === 'string' ? id : undefined
}

export const isBinary = (market: Market): boolean => market.options.length === 2 && market.options.join() === YES_NO.join()

// options are stored discord-escaped
const unescaped = (text: string): string => text.replace(/\\(.)/g, '$1').replace(/\u200b/g, '')

// index, yes/no, exact text or a unique prefix
export const matchOutcome = (market: Market, text: string): number | undefined => {
  const t = unescaped(text.trim().toLowerCase().replace(/^["']|["']$/g, ''))
  if (!t) return undefined
  if (isBinary(market)) {
    if (/^(?:y|yes)$/.test(t)) return 0
    if (/^(?:n|no)$/.test(t)) return 1
  }
  if (/^\d+$/.test(t)) {
    const i = Number(t) - 1
    if (i >= 0 && i < market.options.length && !market.options.some(o => unescaped(o.toLowerCase()) === t)) return i
  }
  const options = market.options.map(o => unescaped(o.toLowerCase()))
  const exact = options.indexOf(t)
  if (exact !== -1) return exact
  const prefixed = options.flatMap((o, i) => o.startsWith(t) ? [i] : [])
  return prefixed.length === 1 ? prefixed[0] : undefined
}
