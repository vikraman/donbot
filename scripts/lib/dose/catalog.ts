import { DAY_MS } from '../time.ts'
import { parseDuration } from '../when.ts'
import { CLASS_DEFAULTS, FIXES, classCross, classOf, groupOf, isSerotonergic, rowOf } from './curated.ts'
import { materialOf, normalUnit, parseSpan, profileOf } from './parse.ts'
import { fromPw, searchPw } from './psychonautwiki.ts'
import * as store from './store.ts'
import { chartRows, ensureTripsit, tripsitDrug } from './tripsit.ts'
import type { TripsitDrug } from './tripsit.ts'
import { slugOf } from './types.ts'
import type { Phases, Profile, Range, Substance, ToleranceText } from './types.ts'

// substances: user's own, cache, then live lookups

const cacheMs = (): number => (Number(process.env.DOSE_CACHE_DAYS) || 7) * DAY_MS

// a user's substance or changes to a known one
export interface Patch {
  name: string
  // nothing underneath
  own?: boolean
  aliases?: string[]
  classes?: string[]
  cross?: string[]
  unit?: string
  threshold?: number
  light?: Range
  common?: Range
  strong?: Range
  heavy?: number
  phases?: Phases
  tolerance?: ToleranceText
}

const PHASE_FIELDS: Record<string, keyof Phases> = { onset: 'onset', comeup: 'comeup', 'come-up': 'comeup', peak: 'peak', offset: 'offset', duration: 'total', total: 'total', after: 'afterglow', afterglow: 'afterglow' }
const BAND_FIELDS = ['light', 'common', 'strong'] as const
const TOLERANCE_FIELDS: Record<string, keyof ToleranceText> = { full: 'full', builds: 'full', half: 'half', baseline: 'zero', zero: 'zero' }
const LIST_FIELDS: Record<string, 'classes' | 'cross' | 'aliases'> = { class: 'classes', classes: 'classes', cross: 'cross', alias: 'aliases', aliases: 'aliases' }

export const FIELDS: readonly string[] = [...Object.keys(PHASE_FIELDS), ...BAND_FIELDS, 'threshold', 'heavy', 'unit', ...Object.keys(TOLERANCE_FIELDS), ...Object.keys(LIST_FIELDS)]

// "30m", "4-6h", "1h30m"
export const parseSpanRange = (text: string): Range | undefined => {
  const parts = text.trim().split(/\s*(?:-|–|to)\s*/)
  if (parts.length > 2) return undefined
  const unit = /[a-z]+\s*$/i.exec(parts.at(-1)!)?.[0] ?? ''
  const [min, max] = parts.map(p => parseDuration(/[a-z]/i.test(p) ? p : `${p}${unit}`))
  if (min === undefined || (parts.length === 2 && max === undefined)) return undefined
  return { min, max: max ?? min }
}

const parseNumbers = (text: string): Range | undefined => {
  const m = /^(\d+(?:\.\d+)?)(?:\s*(?:-|–|to)\s*(\d+(?:\.\d+)?))?$/.exec(text.trim().replace(/[a-zµμ]+$/i, '').trim())
  if (!m) return undefined
  const range = { min: Number(m[1]), max: Number(m[2] ?? m[1]) }
  return range.max >= range.min ? range : undefined
}

// one field into a patch, or what was wrong
export const setField = (patch: Patch, field: string, value: string): string | undefined => {
  const f = field.toLowerCase()
  const v = value.trim()
  if (!v) return `\`${f}\` needs a value.`
  if (PHASE_FIELDS[f]) {
    const range = parseSpanRange(v)
    if (!range) return `I can't read \`${v}\` as a time; try \`30m\` or \`4-6h\`.`
    patch.phases = { ...patch.phases, [PHASE_FIELDS[f]]: range }
  } else if ((BAND_FIELDS as readonly string[]).includes(f) || f === 'threshold' || f === 'heavy') {
    const range = parseNumbers(v)
    if (!range) return `I can't read \`${v}\` as an amount; try \`10\` or \`10-20\`.`
    const unit = normalUnit(/[a-zµμ]+$/i.exec(v)?.[0] ?? '')
    if (unit) patch.unit = unit
    if (f === 'threshold' || f === 'heavy') patch[f] = range.min
    else patch[f as typeof BAND_FIELDS[number]] = range
  } else if (f === 'unit') {
    const unit = normalUnit(v)
    if (!unit) return `I don't know the unit \`${v}\`.`
    patch.unit = unit
  } else if (TOLERANCE_FIELDS[f]) {
    const key = TOLERANCE_FIELDS[f]
    if (key !== 'full' && !parseSpan(v)) return `I can't read \`${v}\` as a time; try \`5 days\` or \`1-2 weeks\`.`
    patch.tolerance = { ...patch.tolerance, [key]: v }
  } else if (LIST_FIELDS[f]) {
    const list = v.split(/\s*,\s*|\s+and\s+/).map(x => x.trim()).filter(Boolean)
    const key = LIST_FIELDS[f]
    patch[key] = key === 'aliases' ? list.map(a => a.toLowerCase()) : key === 'classes' ? list.map(classOf) : list.map(groupOf)
  } else {
    return `I don't know the field \`${f}\`. Fields: ${FIELDS.join(', ')}.`
  }
  return undefined
}

const blank = (name: string, now: number): Substance => ({
  slug: slugOf(name), name, aliases: [], classes: [], cross: [], routes: [], interactions: { dangerous: [], unsafe: [], uncertain: [] }, urls: {}, fetchedAt: now
})

export const applyPatch = (base: Substance | undefined, patch: Patch, now = Date.now()): Substance => {
  const sub: Substance = structuredClone(base ?? blank(patch.name, now))
  sub.custom = true
  if (patch.aliases) sub.aliases = [...new Set([...sub.aliases, ...patch.aliases])]
  if (patch.classes) sub.classes = patch.classes
  if (patch.cross) sub.cross = patch.cross
  if (patch.tolerance) {
    sub.tolerance = { ...sub.tolerance, ...patch.tolerance }
    sub.ownTolerance = true
  }
  const bands = patch.unit || patch.light || patch.common || patch.strong || patch.threshold !== undefined || patch.heavy !== undefined
  if ((patch.phases || bands) && !sub.routes.length) sub.routes = [{ name: 'any', phases: {} }]
  for (const route of sub.routes) {
    if (patch.phases) route.phases = { ...route.phases, ...patch.phases }
    if (!bands) continue
    // a new unit drops the old bands
    const old = route.dose && (!patch.unit || normalUnit(route.dose.units) === patch.unit) ? route.dose : undefined
    const units = patch.unit ?? old?.units
    if (!units) continue
    route.dose = {
      ...old,
      units,
      ...patch.threshold !== undefined ? { threshold: patch.threshold } : {},
      ...patch.light ? { light: patch.light } : {},
      ...patch.common ? { common: patch.common } : {},
      ...patch.strong ? { strong: patch.strong } : {},
      ...patch.heavy !== undefined ? { heavy: patch.heavy } : {}
    }
  }
  return sub
}

const fill = (sub: Substance, ts: TripsitDrug | undefined, rows: ReadonlySet<string>): Substance => {
  const out = { ...sub }
  if (ts) {
    out.aliases = [...new Set([...sub.aliases, ts.slug, ...ts.aliases])].filter(a => a !== sub.slug)
    if (!out.classes.length) out.classes = ts.categories
    if (!out.routes.some(r => r.dose || Object.keys(r.phases).length)) out.routes = ts.routes
    out.routes = out.routes.map(r => {
      const material = materialOf(r.dose, (ts.routes.find(t => t.name === r.name) ?? (ts.routes.length === 1 ? ts.routes[0] : undefined))?.dose)
      return material ? { ...r, material } : r
    })
    if (!out.summary && ts.summary) out.summary = ts.summary
    out.urls = { ...out.urls, tripsit: `https://tripsit.me/factsheets/${encodeURIComponent(ts.slug)}` }
  }
  const row = rowOf(ts?.slug ?? sub.slug, [...ts?.categories ?? [], ...out.classes, ...out.cross], rows) ?? rowOf(sub.slug, [], rows)
  if (row) out.row = row
  const fix = FIXES[out.slug]
  if (fix?.cross) out.cross = fix.cross
  else if (!out.cross.length) out.cross = classCross(out.classes, out.row)
  return out
}

export type Lookup =
  | { sub: Substance, stale?: boolean }
  | { sub?: undefined, down?: boolean }

// from the sources, cached
const fetched = async (name: string, now: number, refresh: boolean): Promise<Lookup> => {
  const slug = slugOf(name)
  const old = await store.cached(slug)
  if (old && !refresh && now - old.fetchedAt < cacheMs()) return { sub: old }
  if (!old && !refresh && await store.missed(slug)) return {}
  const haveTripsit = await ensureTripsit(now)
  let down = false
  const hit = await searchPw(name).catch(() => { down = true; return undefined })
  const ts = haveTripsit ? await tripsitDrug([slug, name.toLowerCase(), ...hit ? [slugOf(hit.name), hit.name.toLowerCase()] : [], ...old ? old.aliases.map(slugOf) : []]) : undefined
  // a class page is no substance
  const pw = hit && (hit.roas?.length || !ts) ? hit : undefined
  if (!pw && down && old) return { sub: old, stale: true }
  if (!pw && !ts) {
    if (!down) await store.markMissed(slug)
    return down ? { down } : {}
  }
  const rows = haveTripsit ? await chartRows() : new Set<string>()
  const sub = fill(pw ? fromPw(pw, now) : { ...blank(ts!.name, now), slug: ts!.slug }, ts, rows)
  // a failed lookup isn't kept for long
  if (!pw && down) return { sub, stale: true }
  await store.cache(sub, [slug, ...sub.aliases.map(slugOf)])
  return { sub }
}

const patchFor = (patches: Record<string, Patch>, slug: string): Patch | undefined =>
  patches[slug] ?? Object.values(patches).find(p => p.aliases?.some(a => slugOf(a) === slug))

// the user's version of a substance
export const resolve = async (uid: string, name: string, { now = Date.now(), refresh = false } = {}): Promise<Lookup> => {
  const patches = await store.customOf<Patch>(uid)
  const direct = patchFor(patches, slugOf(name))
  if (direct?.own) return { sub: applyPatch(undefined, direct, now) }
  const found = await fetched(direct?.name ?? name, now, refresh)
  if (!found.sub) return found
  const patch = direct ?? patchFor(patches, found.sub.slug)
  return patch ? { ...found, sub: applyPatch(found.sub, patch, now) } : found
}

// class default when the source gives no times
const defaulted = (sub: Substance): Profile | undefined => {
  if (sub.ownTolerance || sub.tolerance?.half || sub.tolerance?.zero || /does not/i.test(sub.tolerance?.full ?? '')) return undefined
  const group = sub.cross.find(g => CLASS_DEFAULTS[g])
  return group ? CLASS_DEFAULTS[group] : undefined
}

export const usesDefault = (sub: Substance): boolean => !sub.ownTolerance && !FIXES[sub.slug]?.profile && defaulted(sub) !== undefined

// tolerance model for a substance
export const profileFor = (sub: Substance): Profile => {
  const fix = sub.ownTolerance ? undefined : FIXES[sub.slug]?.profile
  if (fix) return fix
  const parsed = defaulted(sub) ?? profileOf(sub.tolerance)
  return parsed.mode === 'acute' && isSerotonergic(sub) ? { ...parsed, mode: 'psychedelic' } : parsed
}

export const savePatch = async (uid: string, patch: Patch): Promise<boolean> => store.setCustom(uid, slugOf(patch.name), patch)
export const dropPatch = async (uid: string, name: string): Promise<boolean> => store.dropCustom(uid, slugOf(name))
export const patchesOf = (uid: string): Promise<Record<string, Patch>> => store.customOf<Patch>(uid)
