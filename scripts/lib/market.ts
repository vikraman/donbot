import type { Robot } from 'hubot'

import { entriesWithPrefix } from './brainScan.ts'
import { ante, cost, prices, proceedsFor, sharesFor, sharesToPrice, withShares } from './lmsr.ts'
import { storeFor as spaceStore } from './spaces.ts'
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
  // creator's cut, inside amount
  fee?: number
  // why, in the trader's words
  note?: string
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
  // fees paid over, or an old minted bonus
  creatorBonus?: number

  // trade fees held for the creator
  fees?: number
  // the market's card, where activity replies
  anchor?: string
  // manual market about someone, who can't trade it
  subject?: string
  watchers?: string[]
  // holders who opted out of updates
  muted?: string[]
}

export type EntryKind = 'start' | 'ante' | 'bet' | 'sell' | 'payout' | 'refund' | 'fees' | 'undo' | 'tip' | 'interest' | 'tax' | 'topup' | 'adjust'

// one line of someone's ledger
export interface Entry {
  ts: number
  kind: EntryKind
  amount: number
  // balance right after
  balance: number
  market?: number
  note?: string
}

export type Why = Pick<Entry, 'kind' | 'market' | 'note'>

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
export const MAX_LEDGER = 500
const MAX_HISTORY = 200
export const ACTIVE_MS = 30 * DAY_MS
const WEEK_MS = 7 * DAY_MS

// zero allowed, blank means the default
const setting = (name: string, fallback: number): number => {
  const value = Number(process.env[name])
  return process.env[name] && Number.isFinite(value) ? value : fallback
}

export const liquidity = (): number => Number(process.env.MARKET_LIQUIDITY) || 30
export const startingBalance = (): number => Number(process.env.MARKET_START) || 100
export const interestRate = (): number => setting('MARKET_INTEREST', 0.01)
export const idleTax = (): number => setting('MARKET_TAX', 0.01)
export const balanceFloor = (): number => setting('MARKET_FLOOR', 10)
export const tipCap = (): number => setting('MARKET_TIP_CAP', 25)
// a bet moving a price this far asks first
export const confirmMove = (): number => setting('MARKET_CONFIRM_MOVE', 0.3)
export const feeRate = (): number => Math.min(0.5, Math.max(0, setting('MARKET_FEE', 0.02)))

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

// a price, with a decimal near the ends
export const odds = (p: number): string => {
  if (p >= 0.9995) return '>99.9%'
  if (p < 0.0005) return '<0.1%'
  return p > 0.99 || p < 0.01 ? `${(p * 100).toFixed(1)}%` : percent(p)
}

const marketKey = (id: number): string => `market:${id}`
const accountKey = (userId: string): string => `market:acct:${userId}`
const ledgerKey = (userId: string): string => `market:ledger:${userId}`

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

// priced above this, a position is parked, not at risk
export const SURE = 0.9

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
      const p = pricesOf(market)
      const worth = positionValue(market, holding)
      const safe = Math.max(0, Math.min(...holding.shares))
      // near-certain outcomes earn nothing
      const earning = market.status === 'open' ? holding.shares.reduce((sum, s, i) => sum + (p[i]! <= SURE ? Math.max(0, s - safe) * p[i]! : 0), 0) : 0
      all.set(userId, { worth: sum.worth + worth, safe: sum.safe + safe, earning: sum.earning + earning })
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
const tick = (store: SpaceStore, userId: string, account: Account, now: number): { account: Account, entries: Entry[] } => {
  if (account.lastTick + WEEK_MS > now) return { account, entries: [] }
  const { worth: invested, safe, earning } = positionsByUser(store).get(userId) ?? { worth: 0, safe: 0, earning: 0 }
  const floor = balanceFloor()
  let { balance, lastTick } = account
  const week: WeekSummary = { weeks: 0, interest: 0, tax: 0, topUp: 0 }
  const entries: Entry[] = []
  const move = (kind: EntryKind, amount: number) => {
    balance = cents(balance + amount)
    if (amount !== 0) entries.push({ ts: lastTick, kind, amount, balance })
  }
  while (lastTick + WEEK_MS <= now) {
    lastTick += WEEK_MS
    const interest = floorCents(earning * interestRate())
    const tax = Math.min(Math.max(0, balance), floorCents(Math.max(0, balance + safe - floor) * idleTax()))
    move('interest', interest)
    move('tax', -tax)
    const topUp = Math.max(0, cents(floor - balance - invested))
    move('topup', topUp)
    week.weeks++
    week.interest = cents(week.interest + interest)
    week.tax = cents(week.tax + tax)
    week.topUp = cents(week.topUp + topUp)
  }
  return { account: { ...account, balance, lastTick, week }, entries }
}

const isEntries = (value: unknown): value is Entry[] => Array.isArray(value)

// rebuilt from the markets for accounts older than the ledger
const backfill = (store: SpaceStore, userId: string, account: Account): Entry[] => {
  const moves: Omit<Entry, 'balance'>[] = [{ ts: account.createdAt, kind: 'start', amount: startingBalance() }]
  for (const m of allMarkets(store)) {
    if (m.creatorId === userId) moves.push({ ts: m.createdAt, kind: 'ante', amount: -m.ante, market: m.id })
    for (const t of m.trades) {
      if (t.userId === userId) moves.push({ ts: t.ts, kind: t.amount >= 0 ? 'bet' : 'sell', amount: -t.amount, market: m.id, note: `${formatShares(Math.abs(t.shares))} ${m.options[t.outcome]}` })
    }
    if (m.status !== 'resolved' || m.resolvedAt === undefined) continue
    const paid = m.payouts?.[userId]
    if (paid) moves.push({ ts: m.resolvedAt, kind: 'payout', amount: paid, market: m.id })
    if (m.creatorId !== userId) continue
    if (m.creatorRefund) moves.push({ ts: m.resolvedAt, kind: 'refund', amount: m.creatorRefund, market: m.id })
    if (m.creatorBonus) moves.push({ ts: m.resolvedAt, kind: 'fees', amount: m.creatorBonus, market: m.id })
  }
  // unrecorded moves go first, so the end matches the account
  const gap = cents(account.balance - moves.reduce((sum, e) => sum + e.amount, 0))
  if (gap !== 0) moves.splice(1, 0, { ts: account.createdAt, kind: 'adjust', amount: gap, note: 'tips, interest and tax before the ledger' })
  let balance = 0
  const entries = moves.map((e, i) => ({ e, i })).sort((a, b) => a.e.ts - b.e.ts || a.i - b.i).map(({ e }) => {
    balance = cents(balance + e.amount)
    return { ...e, balance }
  })
  return entries.slice(-MAX_LEDGER)
}

const append = (store: SpaceStore, userId: string, entries: Entry[]) => {
  if (entries.length === 0) return
  const stored = store.get(ledgerKey(userId))
  store.set(ledgerKey(userId), [...isEntries(stored) ? stored : [], ...entries].slice(-MAX_LEDGER))
}

// oldest first
export const ledgerOf = (store: SpaceStore, userId: string): Entry[] => {
  const stored = store.get(ledgerKey(userId))
  if (isEntries(stored)) return stored
  const account = store.get<Account>(accountKey(userId))
  return account && typeof account.balance === 'number' ? backfill(store, userId, account) : []
}

// newcomers get the starting balance; saved once money moves, not on a look
export const getAccount = (store: SpaceStore, userId: string, now = Date.now()): Account => {
  const stored = store.get<Account>(accountKey(userId))
  if (!stored || typeof stored.balance !== 'number') return { balance: startingBalance(), createdAt: now, lastActive: 0, lastTick: weekStart(now) }
  // before anything moves
  if (!isEntries(store.get(ledgerKey(userId)))) store.set(ledgerKey(userId), backfill(store, userId, stored))
  const { account, entries } = tick(store, userId, { ...stored, lastTick: stored.lastTick ?? weekStart(stored.createdAt) }, now)
  if (account.balance !== stored.balance || account.lastTick !== stored.lastTick) store.set(accountKey(userId), account)
  append(store, userId, entries)
  return account
}

export const hasAccount = (store: SpaceStore, userId: string): boolean => store.get(accountKey(userId)) !== null

const isAccount = (v: unknown): v is Account => typeof (v as Account)?.balance === 'number'

export const allAccounts = (store: SpaceStore): [string, Account][] => store.entries('market:acct:', isAccount)

// run the weekly tick for everyone, in every space
export const tickAll = (robot: Robot, now = Date.now()) => {
  for (const [key] of entriesWithPrefix(robot, '', isAccount)) {
    const found = key.match(/^(?:(.*):)?market:acct:([^:]+)$/)
    if (found) getAccount(spaceStore(robot, found[1] ?? ''), found[2]!, now)
  }
}

// active marks a trade or new market
export const credit = (store: SpaceStore, userId: string, amount: number, active?: number, why?: Why) => {
  const fresh = !hasAccount(store, userId)
  const account = getAccount(store, userId, active)
  const balance = cents(account.balance + amount)
  store.set(accountKey(userId), { ...account, balance, lastActive: active ?? account.lastActive })
  const ts = active ?? Date.now()
  append(store, userId, [
    ...fresh ? [{ ts, kind: 'start' as const, amount: account.balance, balance: account.balance }] : [],
    ...why && amount !== 0 ? [{ ts, ...why, amount, balance }] : []
  ])
}

// opened a market or traded in one
export const hasTraded = (store: SpaceStore, userId: string): boolean =>
  allMarkets(store).some(m => m.creatorId === userId || userId in m.holdings)

const tippedThisWeek = (account: Account, now: number): number =>
  account.tipped?.week === weekStart(now) ? account.tipped.amount : 0

export const tipsLeft = (account: Account, now = Date.now()): number => cents(Math.max(0, tipCap() - tippedThisWeek(account, now)))

export const tip = (store: SpaceStore, fromId: string, toId: string, amount: number, now = Date.now(), names: { from?: string, to?: string } = {}) => {
  const from = getAccount(store, fromId, now)
  credit(store, fromId, -amount, undefined, { kind: 'tip', note: names.to ? `to ${names.to}` : undefined })
  store.set(accountKey(fromId), { ...getAccount(store, fromId, now), tipped: { week: weekStart(now), amount: cents(tippedThisWeek(from, now) + amount) } })
  credit(store, toId, amount, undefined, { kind: 'tip', note: names.from ? `from ${names.from}` : undefined })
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

// the creator's cut of a bet
export const feeOn = (market: Market, userId: string, amount: number): number =>
  userId === market.creatorId ? 0 : floorCents(amount * feeRate())

export const buy = (market: Market, userId: string, outcome: number, amount: number, ts = Date.now(), note?: string): { market: Market, shares: number, fee: number } => {
  const fee = feeOn(market, userId, amount)
  const net = cents(amount - fee)
  const shares = sharesFor(market.q, market.b, outcome, net)
  const held = holdingOf(market, userId)
  const holding = { shares: withShares(held.shares, outcome, shares), spent: cents(held.spent + amount) }
  const next = { ...market, q: withShares(market.q, outcome, shares), pool: market.pool + net, fees: cents((market.fees ?? 0) + fee), holdings: { ...market.holdings, [userId]: holding } }
  return { market: record(next, { ts, userId, outcome, shares, amount, ...fee ? { fee } : {}, ...note ? { note } : {} }), shares, fee }
}

// most a bet can spend before outcome's price passes the limit
export const spendToPrice = (market: Market, userId: string, outcome: number, limit: number): number => {
  const shares = sharesToPrice(market.q, market.b, outcome, limit)
  if (shares <= 0) return 0
  const net = cost(withShares(market.q, outcome, shares), market.b) - cost(market.q, market.b)
  return floorCents(userId === market.creatorId ? net : net / (1 - feeRate()))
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
  // the creator's trade fees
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
  // n/a refunds spent, fees included
  return { payouts, creatorRefund, creatorBonus: outcome === 'na' ? 0 : cents(market.fees ?? 0) }
}

// signed donbucks per person a settlement moves
export const ledger = (market: Market, settlement: Settlement, sign = 1): Record<string, number> => {
  const moves: Record<string, number> = {}
  for (const [userId, paid] of Object.entries(settlement.payouts)) moves[userId] = sign * paid
  moves[market.creatorId] = (moves[market.creatorId] ?? 0) + sign * (settlement.creatorRefund + settlement.creatorBonus)
  return moves
}

// the same, piece by piece for the ledgers
export const movesOf = (market: Market, settlement: Settlement, sign = 1): { userId: string, amount: number, kind: EntryKind }[] => [
  ...Object.entries(settlement.payouts).map(([userId, paid]) => ({ userId, amount: sign * paid, kind: sign < 0 ? 'undo' as const : 'payout' as const })),
  { userId: market.creatorId, amount: sign * settlement.creatorRefund, kind: sign < 0 ? 'undo' as const : 'refund' as const },
  { userId: market.creatorId, amount: sign * settlement.creatorBonus, kind: sign < 0 ? 'undo' as const : 'fees' as const }
].filter(m => m.amount !== 0)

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
  const id = market.subject ?? market.oracle?.params.userId
  return typeof id === 'string' ? id : undefined
}

// auto markets stop trading ahead of the deadline
const LOCK_MS = DAY_MS
const LOCK_SHARE = 0.2
export const tradingEnds = (market: Market): number =>
  market.oracle ? market.closesAt - Math.min(LOCK_MS, (market.closesAt - market.createdAt) * LOCK_SHARE) : market.closesAt

const DUST = 0.05

// holders and watchers, minus opt-outs
export const watching = (market: Market): string[] => {
  const holders = Object.entries(market.holdings).filter(([, h]) => h.shares.some(s => s >= DUST)).map(([id]) => id)
  const muted = new Set(market.muted ?? [])
  return [...new Set([...holders, ...market.watchers ?? []])].filter(id => !muted.has(id))
}

export const setWatching = (market: Market, userId: string, on: boolean): Market => ({
  ...market,
  watchers: on ? [...new Set([...market.watchers ?? [], userId])] : (market.watchers ?? []).filter(id => id !== userId),
  muted: on ? (market.muted ?? []).filter(id => id !== userId) : [...new Set([...market.muted ?? [], userId])]
})

export const volumeOf = (market: Market): number => market.trades.reduce((sum, t) => sum + Math.abs(t.amount), 0)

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
