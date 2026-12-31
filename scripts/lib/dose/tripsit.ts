import { cmd } from '../redis.ts'
import { DAY_MS, HOUR_MS, MINUTE_MS } from '../time.ts'
import { classOf } from './curated.ts'
import { normalUnit } from './parse.ts'
import { k } from './store.ts'
import type { Chart } from './timeline.ts'
import type { Bands, Phases, Range, Route } from './types.ts'

// tripsit drug data, PolyForm Noncommercial

// Required Notice: Copyright TripSit (https://tripsit.me)
export const TRIPSIT_NOTICE = 'TripSit (Copyright TripSit, PolyForm Noncommercial License 1.0.0)'
const BASE = 'https://raw.githubusercontent.com/TripSit/drugs/main/'
const TIMEOUT_MS = 30_000
const REFRESH_MS = 7 * DAY_MS
const RETRY_MS = 5 * MINUTE_MS

type Timing = Record<string, string | undefined> & { _unit?: string }

interface RawDrug {
  name?: string
  pretty_name?: string
  aliases?: string[] | null
  categories?: string[] | null
  formatted_dose?: Record<string, Record<string, string>> | null
  formatted_onset?: Timing | null
  formatted_duration?: Timing | null
  formatted_aftereffects?: Timing | null
  properties?: { summary?: string } | null
}

// kept per drug
export interface TripsitDrug {
  slug: string
  name: string
  aliases: string[]
  categories: string[]
  routes: Route[]
  summary?: string
}

const META = new Set(['habit-forming', 'research-chemical', 'tentative', 'common', 'inactive'])
const UNIT_MS: Record<string, number> = { seconds: 1000, minutes: MINUTE_MS, hours: HOUR_MS, days: DAY_MS }

const numbers = (text: string): Range | undefined => {
  const m = /(\d+(?:\.\d+)?)(?:\s*-\s*(\d+(?:\.\d+)?))?/.exec(text)
  return m ? { min: Number(m[1]), max: Number(m[2] ?? m[1]) } : undefined
}

const timing = (t: Timing | null | undefined, route: string): Range | undefined => {
  const size = UNIT_MS[t?._unit ?? '']
  const r = numbers(t?.[route] ?? t?.value ?? '')
  return size && r ? { min: r.min * size, max: r.max * size } : undefined
}

// "100-150ug", "250ug+"
export const bandsFrom = (dose: Record<string, string>): Bands | undefined => {
  const unit = (text: string): string | undefined => normalUnit(/[a-zµμ]+/i.exec(text.replace(/\d/g, ' '))?.[0] ?? '')
  const units = unit(dose.Common ?? dose.Light ?? dose.Strong ?? '')
  if (!units) return undefined
  // same unit or skipped
  const band = (key: string): Range | undefined => dose[key] && unit(dose[key]) === units ? numbers(dose[key]) : undefined
  const [threshold, light, common, strong, heavy] = ['Threshold', 'Light', 'Common', 'Strong', 'Heavy'].map(band)
  if (!light && !common && !strong) return undefined
  return {
    units,
    ...threshold ? { threshold: threshold.min } : {},
    ...light ? { light } : {},
    ...common ? { common } : {},
    ...strong ? { strong } : {},
    ...heavy ? { heavy: heavy.min } : {}
  }
}

const ROUTE_NAMES: Record<string, string> = { vapourized: 'smoked', vaporized: 'smoked' }

export const trim = (slug: string, raw: RawDrug): TripsitDrug => {
  const names = new Set([...Object.keys(raw.formatted_dose ?? {}), ...[raw.formatted_onset, raw.formatted_duration].flatMap(t => Object.keys(t ?? {}).filter(key => key !== '_unit' && key !== 'value'))])
  if (!names.size) names.add('Oral')
  const routes: Route[] = [...names].filter(n => /^[a-z]+$/i.test(n)).map(n => {
    const phases: Phases = {}
    const onset = timing(raw.formatted_onset, n)
    const total = timing(raw.formatted_duration, n)
    const afterglow = timing(raw.formatted_aftereffects, n)
    if (onset) phases.onset = onset
    if (total) phases.total = total
    if (afterglow) phases.afterglow = afterglow
    const dose = raw.formatted_dose?.[n] ? bandsFrom(raw.formatted_dose[n]) : undefined
    const name = n.toLowerCase()
    return { name: ROUTE_NAMES[name] ?? name, ...dose ? { dose } : {}, phases }
  })
  return {
    slug,
    name: raw.pretty_name ?? raw.name ?? slug,
    aliases: (raw.aliases ?? []).map(a => a.toLowerCase()),
    categories: (raw.categories ?? []).filter(c => !META.has(c)).map(classOf),
    routes,
    ...raw.properties?.summary ? { summary: raw.properties.summary } : {}
  }
}

const get = async <T>(file: string): Promise<T> => {
  const res = await fetch(`${BASE}${file}`, { signal: AbortSignal.timeout(TIMEOUT_MS) })
  if (!res.ok) throw new Error(`tripsit ${file} ${res.status}`)
  return await res.json() as T
}

const chunks = <T>(list: T[], n: number): T[][] => {
  const out: T[][] = []
  for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n))
  return out
}

let loading: Promise<boolean> | null = null

const load = async (): Promise<boolean> => {
  const [drugs, combos] = await Promise.all([get<Record<string, RawDrug>>('drugs.json'), get<Chart>('combos.json')])
  const slugs = Object.keys(drugs)
  for (const part of chunks(slugs, 100)) {
    await cmd(['HSET', k('tripsit', 'drugs'), ...part.flatMap(slug => [slug, JSON.stringify(trim(slug, drugs[slug]!))])])
    const aliases = part.flatMap(slug => (drugs[slug]!.aliases ?? []).flatMap(a => [a.toLowerCase(), slug]))
    if (aliases.length) await cmd(['HSET', k('tripsit', 'alias'), ...aliases])
  }
  await cmd(['HSET', k('tripsit', 'combos'), ...Object.entries(combos).flatMap(([row, cells]) => [row, JSON.stringify(cells)])])
  return true
}

// fetched whole at most weekly, kept in redis
export const ensureTripsit = async (now = Date.now()): Promise<boolean> => {
  const [at, tried] = await cmd<(string | null)[]>(['HMGET', k('tripsit', 'meta'), 'at', 'tried'])
  const have = at !== null && at !== undefined
  if (have && now - Number(at) < REFRESH_MS) return true
  if (tried && now - Number(tried) < RETRY_MS) return have
  await cmd(['HSET', k('tripsit', 'meta'), 'tried', String(now)])
  loading ??= load().finally(() => { loading = null })
  try {
    await loading
    await cmd(['HSET', k('tripsit', 'meta'), 'at', String(now)])
    return true
  } catch {
    return have
  }
}

// by slug or alias
export const tripsitDrug = async (names: readonly string[]): Promise<TripsitDrug | undefined> => {
  for (const name of names) {
    const direct = await cmd<string | null>(['HGET', k('tripsit', 'drugs'), name])
    if (direct) return JSON.parse(direct) as TripsitDrug
  }
  for (const name of names) {
    const slug = await cmd<string | null>(['HGET', k('tripsit', 'alias'), name])
    const found = slug ? await cmd<string | null>(['HGET', k('tripsit', 'drugs'), slug]) : null
    if (found) return JSON.parse(found) as TripsitDrug
  }
  return undefined
}

export const chartRows = async (): Promise<Set<string>> => new Set(await cmd<string[]>(['HKEYS', k('tripsit', 'combos')]))

// rows needed for some substances
export const chartFor = async (rows: readonly string[]): Promise<Chart> => {
  const wanted = [...new Set(rows)]
  if (!wanted.length) return {}
  const raw = await cmd<(string | null)[]>(['HMGET', k('tripsit', 'combos'), ...wanted])
  return Object.fromEntries(wanted.flatMap((row, i) => raw[i] ? [[row, JSON.parse(raw[i]) as Chart[string]]] : []))
}
