import { DAY_MS, HOUR_MS, MINUTE_MS } from '../time.ts'
import { findWhen } from '../when.ts'
import type { Bands, Profile, Range, Route, ToleranceText } from './types.ts'

// amounts, source wording and past times

const MASS: Record<string, number> = { ug: 0.001, mg: 1, g: 1000 }
const UNIT_ALIASES: Record<string, string> = {
  'µg': 'ug', 'μg': 'ug', mcg: 'ug', ug: 'ug', microgram: 'ug', micrograms: 'ug',
  mg: 'mg', milligram: 'mg', milligrams: 'mg',
  g: 'g', gram: 'g', grams: 'g',
  ml: 'ml', l: 'l',
  tab: 'tabs', tabs: 'tabs', tablet: 'tabs', tablets: 'tabs', pill: 'pills', pills: 'pills', cap: 'caps', caps: 'caps',
  drink: 'drinks', drinks: 'drinks', unit: 'units', units: 'units', shot: 'shots', shots: 'shots', beer: 'beers', beers: 'beers',
  cup: 'cups', cups: 'cups', hit: 'hits', hits: 'hits', puff: 'puffs', puffs: 'puffs', line: 'lines', lines: 'lines',
  bump: 'bumps', bumps: 'bumps', drop: 'drops', drops: 'drops', seed: 'seeds', seeds: 'seeds', cig: 'cigs', cigs: 'cigs'
}

export const normalUnit = (unit: string): string | undefined => UNIT_ALIASES[unit.toLowerCase()]

export interface Amount {
  value: number
  unit: string
}

// "100ug", "0.5 mg", "2 tabs"
export const parseAmount = (text: string): Amount | undefined => {
  const m = /^(\d+(?:[.,]\d+)?)\s*([a-zµμ]+)$/i.exec(text.trim())
  if (!m) return undefined
  const unit = normalUnit(m[2]!)
  const value = Number(m[1]!.replace(',', '.'))
  return unit && Number.isFinite(value) && value > 0 ? { value, unit } : undefined
}

// mass units only
export const toMg = (value: number, unit: string | undefined): number | undefined => {
  const factor = unit === undefined ? undefined : MASS[normalUnit(unit) ?? '']
  return factor === undefined ? undefined : value * factor
}

// in the bands' units, if comparable
export const inBandUnits = (amount: Amount, bands: Bands): number | undefined => {
  const unit = normalUnit(bands.units)
  if (unit === amount.unit) return amount.value
  const mg = toMg(amount.value, amount.unit)
  const per = toMg(1, bands.units)
  return mg === undefined || per === undefined ? undefined : mg / per
}

export const formatAmount = (value: number, unit: string): string => {
  const shown = value >= 100 ? Math.round(value) : Number(value.toPrecision(3))
  const u = normalUnit(unit) ?? unit
  return u in MASS || u === 'ml' ? `${shown}${u === 'ug' ? 'µg' : u}` : `${shown} ${u}`
}

export type Band = 'threshold' | 'light' | 'common' | 'strong' | 'heavy'

export const bandOf = (value: number, bands: Bands): Band | undefined => {
  if (bands.heavy !== undefined && value >= bands.heavy) return 'heavy'
  if (bands.strong && value >= bands.strong.min) return 'strong'
  if (bands.common && value >= bands.common.min) return 'common'
  if (bands.light && value >= bands.light.min) return 'light'
  if (bands.threshold !== undefined && value >= bands.threshold) return 'threshold'
  return bands.light || bands.common ? 'threshold' : undefined
}

// middle of the common band
export const commonDose = (bands: Bands | undefined): number | undefined =>
  bands?.common ? (bands.common.min + bands.common.max) / 2 : undefined

// a common dose of material this many times the compound's
export const MATERIAL_RATIO = 20

const commonMg = (bands: Bands | undefined): number | undefined => {
  const common = commonDose(bands)
  return common === undefined ? undefined : toMg(common, bands!.units)
}

// whole-material bands, when far heavier than the compound's
export const materialOf = (dose: Bands | undefined, other: Bands | undefined): Bands | undefined => {
  const [a, b] = [commonMg(dose), commonMg(other)]
  return a !== undefined && b !== undefined && b >= a * MATERIAL_RATIO ? other : undefined
}

// the bands an amount is on the scale of
export const bandsFor = (route: Pick<Route, 'dose' | 'material'> | undefined, amount?: Partial<Amount>): Bands | undefined => {
  const mg = amount?.value === undefined ? undefined : toMg(amount.value, amount.unit)
  const [a, b] = [commonMg(route?.dose), commonMg(route?.material)]
  return mg !== undefined && a !== undefined && b !== undefined && mg >= Math.sqrt(a * b) ? route!.material : route?.dose
}

const SPAN_UNITS: Record<string, number> = {
  second: 1000, minute: MINUTE_MS, hour: HOUR_MS, day: DAY_MS, week: 7 * DAY_MS, month: 30 * DAY_MS
}
const VAGUE: Record<string, Range> = {
  a: { min: 1, max: 1 }, an: { min: 1, max: 1 }, one: { min: 1, max: 1 },
  'a couple of': { min: 2, max: 2 }, 'a few': { min: 3, max: 3 }, several: { min: 3, max: 6 }
}

// "5 days", "7-14 days", "1 - 1.5 months", "a couple of days"
export const parseSpan = (text: string | undefined | null): Range | undefined => {
  if (!text) return undefined
  const t = text.toLowerCase()
  const unit = /(second|minute|hour|day|week|month)s?\b/.exec(t)
  if (!unit) return undefined
  const size = SPAN_UNITS[unit[1]!]!
  const before = t.slice(0, unit.index)
  const nums = /(\d+(?:\.\d+)?)\s*(?:-|–|to)\s*(\d+(?:\.\d+)?)\s*$/.exec(before) ?? /(\d+(?:\.\d+)?)\s*$/.exec(before)
  if (nums) {
    const min = Number(nums[1])
    const max = Number(nums[2] ?? nums[1])
    return max >= min && max > 0 ? { min: min * size, max: max * size } : undefined
  }
  const vague = Object.entries(VAGUE).filter(([word]) => new RegExp(`\\b${word}\\s*$`).test(before)).at(-1)?.[1]
  return vague ? { min: vague.min * size, max: vague.max * size } : undefined
}

// source units to ms
export const spanOf = (min: number | null | undefined, max: number | null | undefined, units: string | null | undefined): Range | undefined => {
  const size = SPAN_UNITS[(units ?? '').toLowerCase().replace(/s$/, '')]
  const lo = min ?? max
  const hi = max ?? min
  return size === undefined || lo == null || hi == null ? undefined : { min: lo * size, max: hi * size }
}

const DEFAULT_BUILD_DAYS = 10

// tolerance wording to a decay model
export const profileOf = (text: ToleranceText | undefined): Profile => {
  if (!text) return { mode: 'none' }
  const full = (text.full ?? '').toLowerCase()
  if (/does not|doesn't|no tolerance/.test(full)) return { mode: 'none' }
  const half = parseSpan(text.half)?.max
  const zero = parseSpan(text.zero)?.max
  if (half === undefined && zero === undefined) return { mode: 'none' }
  const times = { half: half ?? zero! / 3, zero: zero ?? half! * 3 }
  if (/immediate/.test(full)) return { mode: 'acute', ...times }
  const build = parseSpan(full)
  return { mode: 'cumulative', ...times, buildDays: build ? Math.max(1, build.max / DAY_MS) : DEFAULT_BUILD_DAYS }
}

export const ROUTES: Record<string, string> = {
  oral: 'oral', orally: 'oral', eaten: 'oral', swallowed: 'oral', drank: 'oral',
  sublingual: 'sublingual', sublingually: 'sublingual', buccal: 'buccal',
  insufflated: 'insufflated', snorted: 'insufflated', nasal: 'insufflated', intranasal: 'insufflated',
  smoked: 'smoked', vaped: 'smoked', vaporized: 'smoked', vapourized: 'smoked', inhaled: 'inhaled',
  iv: 'intravenous', intravenous: 'intravenous', im: 'intramuscular', intramuscular: 'intramuscular',
  rectal: 'rectal', boofed: 'rectal', plugged: 'rectal', transdermal: 'transdermal', patch: 'transdermal'
}

export interface DoseLine {
  name: string
  amount?: Amount
  route?: string
  // taken at
  ts: number
}

const NOON = { hour: 12, minute: 0 }

// "100ug lsd oral 2h ago", "lsd 100 ug", "2 tabs acid at 9pm"
export const parseDoseLine = (text: string, tz: string, now = Date.now(), { planned = false } = {}): DoseLine | undefined => {
  const past = findWhen(text, tz, now, { past: true, defaultClock: NOON })
  const ahead = findWhen(text, tz, now, { defaultClock: NOON })
  // a planned dose reads "jan 6" as the next one
  const later = ahead && (planned || ahead.phrase.length > (past?.phrase.length ?? 0))
  // a time still ahead is no dose yet
  if (later && !planned) return undefined
  const taken = later ? ahead : past
  let words = (taken ? taken.rest : text).trim().split(/\s+/).filter(Boolean)
  let amount: Amount | undefined
  for (let i = 0; i < words.length && !amount; i++) {
    const one = parseAmount(words[i]!)
    const two = i + 1 < words.length && /^\d+(?:[.,]\d+)?$/.test(words[i]!) ? parseAmount(`${words[i]}${words[i + 1]}`) : undefined
    if (one) { amount = one; words = [...words.slice(0, i), ...words.slice(i + 1)] } else if (two) { amount = two; words = [...words.slice(0, i), ...words.slice(i + 2)] }
  }
  let route: string | undefined
  const last = words.at(-1)?.toLowerCase()
  if (words.length > 1 && last && ROUTES[last]) {
    route = ROUTES[last]
    words = words.slice(0, -1)
  }
  if (words[0]?.toLowerCase() === 'of') words = words.slice(1)
  const name = words.join(' ').trim()
  return name && name.length <= 60 ? { name, ...amount ? { amount } : {}, ...route ? { route } : {}, ts: taken?.when.at ?? now } : undefined
}
