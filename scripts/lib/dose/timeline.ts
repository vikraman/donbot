import { DEPRESSANT_GROUPS, WASHOUT, classOf, groupOf, groupsOf } from './curated.ts'
import { bandOf, bandsFor, inBandUnits } from './parse.ts'
import type { Band } from './parse.ts'
import type { Bands, Entry, Phases, Route, Substance } from './types.ts'

// phases, stacking and interactions, pure

export type Phase = 'onset' | 'come-up' | 'peak' | 'offset' | 'after-effects' | 'over'

export interface Marks {
  // ms after the dose, latest likely values
  onsetEnd?: number
  peakStart?: number
  peakEnd?: number
  end?: number
  afterEnd?: number
}

export const routeFor = (sub: Substance, route: string | undefined): Route | undefined =>
  sub.routes.find(r => r.name === route) ?? sub.routes.find(r => r.name === 'oral') ?? sub.routes[0]

export const marksOf = (p: Phases): Marks => {
  const onsetEnd = p.onset?.max
  const peakStart = onsetEnd !== undefined && p.comeup ? onsetEnd + p.comeup.max : onsetEnd
  const peakEnd = peakStart !== undefined && p.peak ? peakStart + p.peak.max : undefined
  const summed = peakEnd !== undefined && p.offset ? peakEnd + p.offset.max : undefined
  const end = p.total?.max ?? summed
  const afterEnd = end !== undefined && p.afterglow ? end + p.afterglow.max : end
  return {
    ...onsetEnd !== undefined ? { onsetEnd } : {},
    ...peakStart !== undefined && p.comeup ? { peakStart } : {},
    ...peakEnd !== undefined && (end === undefined || peakEnd < end) ? { peakEnd } : {},
    ...end !== undefined ? { end } : {},
    ...afterEnd !== undefined ? { afterEnd } : {}
  }
}

export const phaseAt = (m: Marks, age: number): Phase | undefined => {
  if (m.end === undefined) return undefined
  if (age >= (m.afterEnd ?? m.end)) return 'over'
  if (age >= m.end) return 'after-effects'
  if (m.onsetEnd !== undefined && age < m.onsetEnd) return 'onset'
  if (m.peakStart !== undefined && age < m.peakStart) return 'come-up'
  if (m.peakEnd !== undefined) return age < m.peakEnd ? 'peak' : 'offset'
  return 'peak'
}

// unknown durations count as a day
const UNKNOWN_ACTIVE_MS = 24 * 3_600_000

export interface Active {
  entry: Entry
  sub: Substance
  marks: Marks
  phase: Phase | undefined
  // main effects still running
  active: boolean
}

export const activeOf = (entry: Entry, sub: Substance, now: number): Active => {
  const marks = marksOf(routeFor(sub, entry.route)?.phases ?? {})
  const age = now - entry.ts
  const phase = phaseAt(marks, age)
  return { entry, sub, marks, phase, active: age >= 0 && age < (marks.end ?? UNKNOWN_ACTIVE_MS) }
}

// still relevant to a new dose
export const lingers = (a: Active, now: number): boolean => {
  const age = now - a.entry.ts
  return age >= 0 && age < Math.max(a.marks.afterEnd ?? a.marks.end ?? UNKNOWN_ACTIVE_MS, WASHOUT[a.sub.row ?? ''] ?? 0)
}

export interface Stack {
  total: number
  units: string
  band: Band | undefined
  doses: number
}

// same substance still active, against its dose bands
export const stackOf = (sub: Substance, route: string | undefined, entries: readonly Entry[], now: number): Stack | undefined => {
  const active = entries.filter(e => e.slug === sub.slug && activeOf(e, sub, now).active)
  const scale = (e: Entry | undefined): Bands | undefined => bandsFor(routeFor(sub, route), { value: e?.amount, unit: e?.unit })
  const bands = scale(active.at(-1))
  // compound and material amounts don't add
  if (!bands || active.some(e => scale(e) !== bands)) return undefined
  let total = 0
  let doses = 0
  for (const e of active) {
    const value = e.amount !== undefined && e.unit ? inBandUnits({ value: e.amount, unit: e.unit }, bands) : undefined
    if (value === undefined) return undefined
    total += value
    doses++
  }
  return doses ? { total, units: bands.units, band: bandOf(total, bands), doses } : undefined
}

export const SEVERITIES = ['dangerous', 'unsafe', 'caution', 'low'] as const
export type Severity = typeof SEVERITIES[number]

export interface Combo {
  status: string
  note?: string
}

export type Chart = Readonly<Record<string, Readonly<Record<string, Combo>>>>

export interface Interaction {
  a: string
  b: string
  severity: Severity
  // chart wording, e.g. Low Risk & Synergy
  status: string
  note?: string
  sources: string[]
}

const severityOf = (status: string): Severity =>
  /dangerous/i.test(status) ? 'dangerous' : /unsafe/i.test(status) ? 'unsafe' : /caution/i.test(status) ? 'caution' : 'low'

const worse = (a: Severity, b: Severity): boolean => SEVERITIES.indexOf(a) < SEVERITIES.indexOf(b)

// names a source list entry could mean
const namesOf = (sub: Substance): Set<string> =>
  new Set([sub.slug, sub.name.toLowerCase(), ...sub.aliases.map(a => a.toLowerCase()), ...sub.classes, ...sub.cross, ...sub.row ? [sub.row, classOf(sub.row)] : []])

const listed = (list: readonly string[], other: Substance): boolean => {
  const names = namesOf(other)
  return list.some(label => names.has(label.toLowerCase()) || names.has(groupOf(label)) || names.has(classOf(label)))
}

const pwSeverity = (a: Substance, b: Substance): Severity | undefined => {
  const one = (x: Substance, y: Substance): Severity | undefined =>
    listed(x.interactions.dangerous, y) ? 'dangerous' : listed(x.interactions.unsafe, y) ? 'unsafe' : listed(x.interactions.uncertain, y) ? 'caution' : undefined
  const ab = one(a, b)
  const ba = one(b, a)
  return ab && ba ? (worse(ab, ba) ? ab : ba) : ab ?? ba
}

const isDepressant = (sub: Substance): boolean =>
  sub.classes.includes('depressant') || sub.row === 'alcohol' || groupsOf(sub).some(([g]) => DEPRESSANT_GROUPS.has(g))

// worst of the chart and the lists
export const interactionOf = (a: Substance, b: Substance, chart: Chart): Interaction | undefined => {
  if (a.slug === b.slug) return undefined
  const combo = a.row && b.row ? chart[a.row]?.[b.row] ?? chart[b.row]?.[a.row] : undefined
  const pw = pwSeverity(a, b)
  const found: { severity: Severity, status: string, note?: string, source: string }[] = []
  if (combo) found.push({ severity: severityOf(combo.status), status: combo.status, ...combo.note ? { note: combo.note } : {}, source: 'TripSit' })
  if (pw) found.push({ severity: pw, status: pw === 'caution' ? 'Uncertain' : pw === 'dangerous' ? 'Dangerous' : 'Unsafe', source: 'PsychonautWiki' })
  if (!found.length && isDepressant(a) && isDepressant(b)) found.push({ severity: 'caution', status: 'Caution', note: 'Two depressants add up: sedation and slowed breathing are stronger together than either suggests.', source: 'class' })
  if (!found.length) return undefined
  const top = found.reduce((x, y) => worse(y.severity, x.severity) ? y : x)
  const note = top.note ?? found.find(f => f.note)?.note
  return { a: a.name, b: b.name, severity: top.severity, status: top.status, ...note ? { note } : {}, sources: found.filter(f => f.source !== 'class' && f.severity === top.severity).map(f => f.source) }
}
