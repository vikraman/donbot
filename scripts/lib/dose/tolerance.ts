import { DAY_MS, HOUR_MS } from '../time.ts'
import { PSYCHEDELIC_COEFF, PSYCHEDELIC_EXP } from './curated.ts'
import type { Profile } from './types.ts'

// tolerance estimates, pure

export interface Use {
  ts: number
  // dose over a common dose, times any cross factor
  weight: number
  profile: Profile
  // share of a cumulative level that carries over
  scale?: number
}

export type Band = 'baseline' | 'low' | 'partial' | 'high'

export const BASELINE = 0.05

export const bandOf = (level: number): Band =>
  level < BASELINE ? 'baseline' : level < 0.35 ? 'low' : level < 0.7 ? 'partial' : 'high'

const clamp = (x: number): number => Math.min(1, Math.max(0, x))

// through (0, 1), (half, 0.5), (zero, 0)
export const acuteDecay = (age: number, half: number, zero: number): number => {
  if (age <= 0) return 1
  if (age >= zero) return 0
  const h = Math.min(half, zero)
  return age <= h ? 1 - 0.5 * age / h : 0.5 * (zero - age) / (zero - h)
}

// tolerance right after a dose
export const acuteStart = (weight: number): number => 1 - Math.exp(-2 * weight)

const acuteOf = (uses: readonly Use[], now: number): number => {
  let rest = 1
  for (const u of uses) {
    if (u.profile.mode !== 'acute' || u.ts > now || u.profile.half === undefined || u.profile.zero === undefined) continue
    rest *= 1 - acuteStart(u.weight) * acuteDecay(now - u.ts, u.profile.half, u.profile.zero)
  }
  return 1 - rest
}

// calculator factor after this long, 1 at baseline
export const psychedelicFactor = (age: number): number =>
  Math.max(1, PSYCHEDELIC_COEFF * Math.max(age / DAY_MS, 0.5) ** PSYCHEDELIC_EXP)

// days until the calculator factor is back to 1
export const PSYCHEDELIC_END_DAYS = PSYCHEDELIC_COEFF ** (-1 / PSYCHEDELIC_EXP)

// common doses a single dose can count for
export const WEIGHT_CAP = 3

// the past dose that sets the psychedelic figure
export const psychedelicDriver = (uses: readonly Use[], now: number): { use: Use, extra: number } | undefined => {
  let best: { use: Use, extra: number } | undefined
  for (const u of uses) {
    if (u.profile.mode !== 'psychedelic' || u.ts > now) continue
    const extra = Math.min(u.weight, WEIGHT_CAP) * (psychedelicFactor(now - u.ts) - 1)
    if (!best || extra > best.extra) best = { use: u, extra }
  }
  return best
}

// extra dose, in common doses, to match a sober one
const psychedelicExtra = (uses: readonly Use[], now: number): number => psychedelicDriver(uses, now)?.extra ?? 0

// a dose counts as a day of exposure
export const EXPOSURE_MS = DAY_MS

// reaches baseline at zero
export const halfLife = (p: Profile): number => Math.min(p.half!, (p.zero ?? Infinity) / 4.5)

const exposureOf = (uses: readonly Use[], now: number): { level: number, peak: number } => {
  const mine = [...uses].sort((a, b) => a.ts - b.ts)
  let level = 0
  let peak = 0
  // end of the exposure so far
  let end = -Infinity
  let last: Use | undefined
  for (const u of mine) {
    if (last && u.ts > end) level *= 0.5 ** ((u.ts - end) / halfLife(last.profile))
    const from = Math.max(u.ts, end)
    const to = Math.min(u.ts + EXPOSURE_MS, now)
    const rate = Math.LN10 / ((u.profile.buildDays ?? 10) * DAY_MS)
    if (to > from) level = 1 - (1 - level) * Math.exp(-rate * (to - from))
    end = Math.max(end, to)
    peak = Math.max(peak, level)
    last = u
  }
  if (last && now > end) level *= 0.5 ** ((now - end) / halfLife(last.profile))
  return { level: clamp(level), peak }
}

// one exposure curve per carry-over share
export const cumulativeOf = (uses: readonly Use[], now: number): { level: number, peak: number } => {
  const byScale = new Map<number, Use[]>()
  for (const u of uses) {
    if (u.profile.mode !== 'cumulative' || u.ts > now || u.profile.half === undefined) continue
    const scale = clamp(u.scale ?? 1)
    byScale.set(scale, [...byScale.get(scale) ?? [], u])
  }
  let rest = 1
  let peak = 0
  for (const [scale, list] of byScale) {
    const e = exposureOf(list, now)
    rest *= 1 - scale * e.level
    peak = Math.max(peak, scale * e.peak)
  }
  return { level: 1 - rest, peak }
}

export interface Tolerance {
  level: number
  band: Band
  // highest cumulative level in the history
  peak: number
  // dose factor for the same effect, psychedelics only
  multiplier?: number
}

export const toleranceAt = (uses: readonly Use[], now: number): Tolerance => {
  const extra = psychedelicExtra(uses, now)
  const cumulative = cumulativeOf(uses, now)
  const level = clamp(1 - (1 - acuteOf(uses, now)) * (1 - cumulative.level) * (1 / (1 + extra)))
  return { level, band: bandOf(level), peak: cumulative.peak, ...uses.some(u => u.profile.mode === 'psychedelic') ? { multiplier: 1 + extra } : {} }
}

// dose needed to feel like `wanted`, in common doses
export const neededFor = (uses: readonly Use[], now: number, wanted: number): number => wanted + psychedelicExtra(uses, now)

const HORIZON_MS = 200 * DAY_MS

// first time under a threshold
export const reachesAt = (uses: readonly Use[], now: number, threshold = BASELINE): number | undefined => {
  if (toleranceAt(uses, now).level < threshold) return now
  if (toleranceAt(uses, now + HORIZON_MS).level >= threshold) return undefined
  let lo = now
  let hi = now + HORIZON_MS
  while (hi - lo > HOUR_MS / 4) {
    const mid = (lo + hi) / 2
    if (toleranceAt(uses, mid).level < threshold) hi = mid
    else lo = mid
  }
  return hi
}

// tolerance has fallen well below where it was
export const hasLost = (t: Tolerance): boolean => t.peak >= 0.5 && t.level <= t.peak * 0.5
