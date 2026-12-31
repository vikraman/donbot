import { formatAgo, formatDuration } from '../duration.ts'
import { link, plain } from '../markdown.ts'
import { DAY_MS, formatWhen } from '../time.ts'
import { profileFor, usesDefault } from './catalog.ts'
import { DEPRESSANT_GROUPS, FIXES, PSYCHEDELIC_COEFF, PSYCHEDELIC_EXP, REDOSE, WITHDRAWAL, groupsOf } from './curated.ts'
import type { RedoseNote } from './curated.ts'
import { bandsFor, commonDose, formatAmount, inBandUnits } from './parse.ts'
import type { Amount } from './parse.ts'
import { PW_NOTICE } from './psychonautwiki.ts'
import { SEVERITIES, activeOf, interactionOf, lingers, routeFor, stackOf } from './timeline.ts'
import type { Active, Chart, Interaction, Severity } from './timeline.ts'
import * as model from './tolerance.ts'
import type { Tolerance, Use } from './tolerance.ts'
import { TRIPSIT_NOTICE } from './tripsit.ts'
import type { Bands, Entry, Substance } from './types.ts'
import { windowsAt } from './withdrawal.ts'
import type { Taken, Window } from './withdrawal.ts'

// status text from the log

export const HISTORY_MS = 200 * DAY_MS
// unparsed tolerance text is shown this long
const RECENT_MS = 14 * DAY_MS

export const FOOTER = '-# Estimates from community data, not medical advice. Data: PsychonautWiki, TripSit (`dose sources`).'
export const SOURCES = [
  '**Where the data comes from**',
  `• ${PW_NOTICE}: doses, durations, tolerance and interaction lists. <https://psychonautwiki.org> · <https://creativecommons.org/licenses/by-sa/4.0/>`,
  `• ${TRIPSIT_NOTICE}: aliases, fallback doses and durations, and the combination chart with its notes. <https://tripsit.me> · <https://polyformproject.org/licenses/noncommercial/1.0.0>`,
  '• Withdrawal windows, redose notes and class defaults are curated by hand, each with its own source link.',
  '• The psychedelic dose figure is the calculator curve that circulates online (2.8 × days^-0.41); its origin is unknown.'
].join('\n')
export const PARTIAL = "-# TripSit's combination chart is unreachable right now, so combinations may be missing."
export const EMERGENCY = '🚑 If someone is unresponsive, having a seizure or struggling to breathe, call emergency services and stay with them.'

const GROUP_LABELS: Record<string, string> = {
  psychedelic: 'Psychedelics', stimulant: 'Stimulants', opioid: 'Opioids', dissociative: 'Dissociatives', benzodiazepine: 'Benzodiazepines',
  gaba: 'GABAergic depressants', cannabinoid: 'Cannabinoids', entactogen: 'Entactogens', deliriant: 'Deliriants', nootropic: 'Nootropics',
  racetam: 'Racetams', barbiturate: 'Barbiturates'
}

export interface Context {
  taken: readonly Taken[]
  chart: Chart
  tz: string
  now: number
  // the present, when now is a planned time
  real?: number
  // no combination chart
  partial?: boolean
}

export interface Next {
  sub: Substance
  amount?: Amount
  route?: string
}

export const describeDose = (e: Pick<Entry, 'name' | 'amount' | 'unit' | 'route'>): string =>
  [e.amount !== undefined && e.unit ? formatAmount(e.amount, e.unit) : '', plain(e.name), e.route ?? ''].filter(Boolean).join(' ')

const when = (ms: number, c: Context): string => formatWhen(ms, c.tz, c.real ?? c.now)

// estimates far off get a day, not a minute
const about = (ms: number, c: Context): string => {
  const text = when(ms, c)
  return Math.abs(ms - (c.real ?? c.now)) > 36 * 3_600_000 ? text.replace(/ at .*$/, '') : text
}

// dose over a common one, with how it was worked out
const weightOf = (sub: Substance, e: Pick<Entry, 'amount' | 'unit' | 'route'>): { weight: number, why: string } => {
  const route = routeFor(sub, e.route)
  const bands = bandsFor(route, { value: e.amount, unit: e.unit })
  const common = commonDose(bands)
  const value = bands && e.amount !== undefined && e.unit ? inBandUnits({ value: e.amount, unit: e.unit }, bands) : undefined
  if (!bands || !common || value === undefined) return { weight: 1, why: e.amount === undefined ? 'no amount' : 'amount not comparable' }
  return { weight: value / common, why: `${formatAmount(value, bands.units)} ÷ ${formatAmount(common, bands.units)} common${bands === route?.material ? ', whole material' : ''}` }
}

interface Group {
  uses: Use[]
  subs: Map<string, Substance>
  // where each use came from
  from: Map<Use, Taken & { why: string }>
}

// uses feeding each tolerance group
export const usesByGroup = (taken: readonly Taken[]): Map<string, Group> => {
  const out = new Map<string, Group>()
  for (const { entry, sub } of taken) {
    const profile = profileFor(sub)
    if (profile.mode === 'none') continue
    for (const [group, factor] of groupsOf(sub)) {
      const g = out.get(group) ?? { uses: [], subs: new Map<string, Substance>(), from: new Map<Use, Taken & { why: string }>() }
      const { weight, why } = weightOf(sub, entry)
      const use = { ts: entry.ts, weight: weight * factor, profile, scale: factor }
      g.uses.push(use)
      g.from.set(use, { entry, sub, why: factor === 1 ? why : `${why}, × ${factor} share` })
      g.subs.set(sub.slug, sub)
      out.set(group, g)
    }
  }
  return out
}

export const bar = (level: number): string => {
  const filled = Math.round(Math.min(1, Math.max(0, level)) * 10)
  return `${'▰'.repeat(filled)}${'▱'.repeat(10 - filled)} ${Math.round(level * 100)}%`
}

const groupLabel = (group: string, subs: Map<string, Substance>): string =>
  GROUP_LABELS[group] ?? subs.get(group)?.name ?? group

const LOST = '⚠️ Tolerance has fallen a long way from where it was. A dose that was normal before the break can now be an overdose; start far lower.'

interface GroupLine {
  group: string
  tolerance: Tolerance
  text: string
}

const pct = (x: number): string => `${Math.round(x * 100)}%`
const days = (ms: number): string => `${(ms / DAY_MS).toFixed(1)} d`
const num = (x: number): string => x.toFixed(2)

// where a substance's tolerance times come from
const timesFrom = (sub: Substance): string =>
  !sub.ownTolerance && FIXES[sub.slug] ? 'curated' : usesDefault(sub) ? 'assumed from its class' : sub.custom && sub.ownTolerance ? 'your own' : 'PsychonautWiki'

const SHOWN_DOSES = 3

// the parameters behind one group's figure
const workingOf = (c: Context, g: Group, zero: number | undefined): string[] => {
  const out: string[] = []
  const past = g.uses.filter(u => u.ts <= c.now)
  const said = (u: Use): string => `${describeDose(g.from.get(u)!.entry)}, ${when(u.ts, c)}`
  const driver = model.psychedelicDriver(past, c.now)
  if (driver) {
    const u = driver.use
    const w = Math.min(u.weight, model.WEIGHT_CAP)
    out.push(
      `factor = ${PSYCHEDELIC_COEFF.toFixed(3)} × days^${PSYCHEDELIC_EXP.toFixed(3)} · 1 at ${days(model.PSYCHEDELIC_END_DAYS * DAY_MS)}`,
      `${said(u)} · age ${days(c.now - u.ts)} · factor ${num(model.psychedelicFactor(c.now - u.ts))}`,
      `weight ${num(w)} (${g.from.get(u)!.why}${u.weight > model.WEIGHT_CAP ? `, cap ${model.WEIGHT_CAP}` : ''}) · extra ${num(driver.extra)} · level ${pct(1 - 1 / (1 + driver.extra))}`,
      `baseline <${pct(model.BASELINE)} · factor <${(1 + model.BASELINE / (1 - model.BASELINE) / w).toFixed(3)}${zero ? ` · ${days(zero - u.ts)} after dose` : ''}`
    )
  }
  const acute = past.filter(u => u.profile.mode === 'acute' && u.profile.half !== undefined && u.profile.zero !== undefined && c.now - u.ts < u.profile.zero)
  for (const u of acute.slice(-SHOWN_DOSES)) {
    const f = g.from.get(u)!
    const left = model.acuteStart(u.weight) * model.acuteDecay(c.now - u.ts, u.profile.half!, u.profile.zero!)
    out.push(`${said(u)} · weight ${num(u.weight)} (${f.why}) · half ${days(u.profile.half!)} · zero ${days(u.profile.zero!)} (${timesFrom(f.sub)}) · start ${pct(model.acuteStart(u.weight))} · now ${pct(left)}`)
  }
  if (acute.length > SHOWN_DOSES) out.push(`+ ${acute.length - SHOWN_DOSES} earlier`)
  const cumulative = past.filter(u => u.profile.mode === 'cumulative' && u.profile.half !== undefined)
  if (cumulative.length) {
    const last = cumulative.reduce((a, b) => b.ts > a.ts ? b : a)
    const level = model.cumulativeOf(past, c.now)
    const shares = [...new Set(cumulative.map(u => u.scale ?? 1))].filter(x => x !== 1)
    out.push(
      `exposure ${days(model.EXPOSURE_MS)} per dose · 90% after ${last.profile.buildDays ?? 10} days · halving ${days(model.halfLife(last.profile))}`,
      `${plain(g.from.get(last)!.sub.name)} half ${days(last.profile.half!)}${last.profile.zero ? ` · zero ${days(last.profile.zero)}` : ''} (${timesFrom(g.from.get(last)!.sub)})`,
      `doses ${cumulative.length} · last ${said(last)} · age ${days(c.now - last.ts)} · level ${pct(level.level)} · peak ${pct(level.peak)}${shares.length ? ` · share ${shares.join(', ')}` : ''}`,
      `baseline <${pct(model.BASELINE)}${zero ? ` · ${days(zero - last.ts)} after last dose` : ''}`
    )
  }
  return out.map(line => `  ◦ ${line}`)
}

const groupLines = (c: Context, only?: ReadonlySet<string>, direct?: ReadonlySet<string>, working = false): GroupLine[] => {
  const lines: GroupLine[] = []
  for (const [group, g] of usesByGroup(c.taken)) {
    const { uses, subs } = g
    if (only && !only.has(group)) continue
    // a wider group repeats its source unless asked about
    if (!direct?.has(group) && [...subs.values()].every(s => !s.cross.includes(group) && s.slug !== group)) continue
    const t = model.toleranceAt(uses, c.now)
    const lost = model.hasLost(t) && (DEPRESSANT_GROUPS.has(group) || WITHDRAWAL.some(w => w.lost && w.on === group))
    const last = Math.max(...uses.map(u => u.ts))
    if (t.level < model.BASELINE && !(lost && c.now - last < 90 * DAY_MS) && !only) continue
    const half = t.level >= 0.5 ? model.reachesAt(uses, c.now, 0.5) : undefined
    const zero = t.level >= model.BASELINE ? model.reachesAt(uses, c.now) : undefined
    const times = [half ? `under half ${about(half, c)}` : '', zero ? `baseline about ${about(zero, c)}` : ''].filter(Boolean).join(', ')
    const factor = t.multiplier !== undefined && t.multiplier >= 1.05 ? ` · about ×${t.multiplier.toFixed(1)} for the same effect` : ''
    const head = `• **${plain(groupLabel(group, subs))}** ${bar(t.level)} ${t.band}${times ? ` — ${times}` : ''}${factor}`
    lines.push({ group, tolerance: t, text: [lost ? `${head}\n  ${LOST}` : head, ...working ? workingOf(c, g, zero) : []].join('\n') })
  }
  return lines.sort((a, b) => b.tolerance.level - a.tolerance.level)
}

const toleranceSaid = (t: Substance['tolerance']): string =>
  [t?.full ? (/^(rapidly )?develops|^does/.test(t.full) ? t.full : `builds ${t.full}`) : '', t?.half ? `half after ${t.half}` : '', t?.zero ? `baseline after ${t.zero}` : ''].filter(Boolean).join('; ')

// source wording where no curve fits
const textLines = (c: Context, only?: ReadonlySet<string>): string[] => {
  const seen = new Map<string, Substance>()
  for (const { entry, sub } of c.taken) if ((only ? only.has(sub.slug) : c.now - entry.ts < RECENT_MS) && profileFor(sub).mode === 'none') seen.set(sub.slug, sub)
  return [...seen.values()].flatMap(sub => {
    const note = sub.ownTolerance ? undefined : FIXES[sub.slug]?.note
    const t = sub.tolerance
    const said = toleranceSaid(t)
    return note || said ? [`• **${plain(sub.name)}**: ${plain(note ?? `the source says tolerance ${said.replace(/^builds /, 'builds ')}`)}`] : only ? [`• **${plain(sub.name)}**: the sources give no tolerance times.`] : []
  })
}

// the wanted dose against current tolerance, psychedelics only
const neededLine = (c: Context, next: Next): string | undefined => {
  const profile = profileFor(next.sub)
  const bands = bandsFor(routeFor(next.sub, next.route), next.amount)
  const common = commonDose(bands)
  if (profile.mode !== 'psychedelic' || !bands || !common) return undefined
  const group = usesByGroup(c.taken).get('psychedelic')
  const uses = group?.uses ?? []
  if (!group || !uses.length) return undefined
  const wanted = next.amount ? inBandUnits(next.amount, bands) : undefined
  const needed = model.neededFor(uses, c.now, (wanted ?? common) / common) * common
  const target = wanted ?? common
  if (needed < target * 1.05) return undefined
  const zero = model.reachesAt(uses, c.now)
  const driver = model.psychedelicDriver(uses, c.now)!
  const sum = `\n  ◦ ${formatAmount(target, bands.units)} + ${num(driver.extra)} × ${formatAmount(common, bands.units)} common = ${formatAmount(needed, bands.units)} · factor ${num(model.psychedelicFactor(c.now - driver.use.ts))} · weight ${num(Math.min(driver.use.weight, model.WEIGHT_CAP))} from ${describeDose(group.from.get(driver.use)!.entry)}`
  const what = `${formatAmount(target, bands.units)}${wanted === undefined ? ' (a common dose)' : ''}`
  if (bands.heavy !== undefined && needed >= bands.heavy) {
    return `With current tolerance, matching ${what} would take more than a heavy dose (${formatAmount(bands.heavy, bands.units)}+); waiting is the safer way.${zero ? ` Tolerance is back to baseline about ${about(zero, c)}.` : ''}${sum}`
  }
  return `With current tolerance, the effect of ${what} would take roughly ${formatAmount(needed, bands.units)} (a folklore curve, not a measurement).${zero ? ` Baseline about ${about(zero, c)}.` : ''}${sum}`
}

const SEVERITY_ICON: Record<Severity, string> = { dangerous: '☠️', unsafe: '🛑', caution: '⚠️', low: '🟢' }

const interactionLine = (i: Interaction): string =>
  `${SEVERITY_ICON[i.severity]} **${plain(i.a)} + ${plain(i.b)}**: ${i.status}${i.note ? ` — ${plain(i.note)}` : ''}${i.sources.length ? ` (${i.sources.join(', ')})` : ''}`

const latest = (list: readonly Active[]): Active[] => {
  const bySlug = new Map<string, Active>()
  for (const a of list) if (!bySlug.has(a.sub.slug) || a.entry.ts > bySlug.get(a.sub.slug)!.entry.ts) bySlug.set(a.sub.slug, a)
  return [...bySlug.values()]
}

const lingering = (c: Context): Active[] => c.taken.map(t => activeOf(t.entry, t.sub, c.now)).filter(a => lingers(a, c.now))

// a new substance against what is still around
export const interactionsWith = (c: Context, sub: Substance): Interaction[] =>
  latest(lingering(c)).flatMap(a => interactionOf(sub, a.sub, c.chart) ?? []).sort((x, y) => SEVERITIES.indexOf(x.severity) - SEVERITIES.indexOf(y.severity))

const pairs = (c: Context): Interaction[] => {
  const subs = latest(lingering(c)).map(a => a.sub)
  const out: Interaction[] = []
  for (let i = 0; i < subs.length; i++) for (let j = i + 1; j < subs.length; j++) {
    const found = interactionOf(subs[i]!, subs[j]!, c.chart)
    if (found && found.severity !== 'low') out.push(found)
  }
  return out
}

const redoseNote = (sub: Substance): RedoseNote | undefined => {
  const keys = new Set(sub.cross)
  return REDOSE.find(r => r.on === sub.slug) ?? REDOSE.find(r => r.on === sub.row) ?? REDOSE.find(r => keys.has(r.on))
}

const activeLine = (a: Active, c: Context): string => {
  const m = a.marks
  const at = (offset: number | undefined): string => offset === undefined ? '' : when(a.entry.ts + offset, c)
  const parts = [`• **${describeDose(a.entry)}** — ${a.phase && a.phase !== 'over' ? `${a.phase}, ` : ''}taken ${formatAgo(a.entry.ts, c.now)}`]
  if (a.phase === 'onset') parts.push(`onset window until ${at(m.onsetEnd)}`)
  if (a.active && m.end !== undefined) parts.push(`main effects until about ${at(m.end)}`)
  if (m.afterEnd !== undefined && m.afterEnd !== m.end && a.phase !== 'over') parts.push(`after-effects until about ${at(m.afterEnd)}`)
  if (m.end === undefined) parts.push('no duration data')
  return parts.join(' · ')
}

const redoseLines = (c: Context, actives: readonly Active[]): string[] => {
  const out: string[] = []
  const entries = c.taken.map(t => t.entry)
  for (const a of latest(actives.filter(x => x.active))) {
    const bits: string[] = []
    if (a.phase === 'onset' && a.marks.onsetEnd !== undefined) bits.push(`still inside the onset window (until ${when(a.entry.ts + a.marks.onsetEnd, c)}), too early to judge its strength`)
    const stack = stackOf(a.sub, a.entry.route, entries, c.now)
    if (stack && (stack.doses > 1 || stack.band === 'heavy')) {
      bits.push(`${stack.doses > 1 ? `${stack.doses} doses` : 'one dose'} active, ${formatAmount(stack.total, stack.units)} in all${stack.band ? `, in the ${stack.band} range` : ''}`)
    }
    const note = redoseNote(a.sub)
    if (!bits.length && !note) continue
    out.push(`• **${plain(a.sub.name)}**: ${[...bits.length ? [`${bits.join('; ')}.`] : [], ...note ? [`${note.text} (${link('source', note.source)})`] : []].join(' ').replace(/^./, ch => ch.toUpperCase())}`)
  }
  return out
}

const MEDICAL = 'Stopping abruptly can cause seizures. Tapering with a doctor is the safe way down.'
const PRESCRIBER = 'Stopping abruptly makes this worse; the prescriber can plan a taper.'

export const windowLine = (w: Window, c: Context): string => {
  const p = w.profile
  const used = `used on ${w.days} of the ${p.of} days before the last dose`
  const care = p.medical ? ` ${MEDICAL}` : p.prescriber ? ` ${PRESCRIBER}` : ''
  const src = ` (${link('source', p.source)})`
  if (w.stage === 'using') return `• **${p.label}**: ${used}, so dependence is plausible.${care || ` Without another dose, withdrawal may begin around ${about(w.onsetAt, c)}.`}${src}`
  if (w.stage === 'before') return `• **${p.label}**: ${used}. Without another dose, withdrawal may begin around ${about(w.onsetAt, c)}.${care}${src}`
  const stage = w.stage === 'early' ? `likely building, usually worst until about ${about(w.peakUntil, c)}` : w.stage === 'peak' ? `likely near its worst, until about ${about(w.peakUntil, c)}` : 'likely past its worst'
  return `• **${p.label}**: withdrawal window open (${used}); ${stage}, easing by about ${about(w.endsAt, c)}. Common signs: ${p.symptoms}.${care}${src}`
}

const section = (title: string, lines: readonly string[]): string[] => lines.length ? [`**${title}**`, ...lines] : []

const needsEmergency = (list: readonly Interaction[], windows: readonly Window[]): boolean =>
  list.some(i => i.severity === 'dangerous') || windows.some(w => w.profile.medical && w.stage !== 'using' && w.stage !== 'before')

// everything current
export const statusText = (c: Context, { who }: { who?: string } = {}): string => {
  const actives = c.taken.map(t => activeOf(t.entry, t.sub, c.now)).filter(a => a.phase ? a.phase !== 'over' : a.active).sort((a, b) => b.entry.ts - a.entry.ts)
  const combos = pairs(c)
  const windows = windowsAt(c.taken, c.tz, c.now)
  const body = [
    ...section('Active now', actives.map(a => activeLine(a, c))),
    ...section('Combinations', combos.map(interactionLine)),
    ...section('Redosing', redoseLines(c, actives)),
    ...section('Tolerance (estimates)', [...groupLines(c).map(l => l.text), ...textLines(c)]),
    ...section('Withdrawal', windows.map(w => windowLine(w, c)))
  ]
  if (!body.length) return `${who ? `${who} has` : 'You have'} nothing active, no tolerance above baseline and no withdrawal window open.`
  return [...who ? [`Status for ${who}:`] : [], ...body, ...needsEmergency(combos, windows) ? [EMERGENCY] : [], ...c.partial ? [PARTIAL] : [], FOOTER].join('\n')
}

// a dose about to be taken, or just logged
export const doseText = (c: Context, next: Next, { logged }: { logged?: Entry } = {}): string => {
  const { sub } = next
  const out: string[] = []
  const combos = interactionsWith(c, sub)
  const route = routeFor(sub, next.route)
  const entry = logged ?? { ts: c.now, amount: next.amount?.value, unit: next.amount?.unit, route: next.route, name: sub.name }
  const active = activeOf({ id: '', slug: sub.slug, space: '', room: '', at: c.now, ...entry }, sub, c.now)
  out.push(logged ? `💊 Logged **${describeDose(logged)}**${c.now - logged.ts > 60_000 ? `, taken ${when(logged.ts, c)}` : ''}.` : `**${describeDose({ ...entry, name: sub.name })}**, if taken ${c.real === undefined ? 'now' : when(c.now, c)}:`)
  if (next.amount && route?.dose) {
    const stack = stackOf(sub, next.route, [...c.taken.map(t => t.entry), ...logged ? [] : [{ ...entry, id: '', slug: sub.slug, space: '', room: '', at: c.now }]], c.now)
    if (stack) out.push(`• ${stack.doses > 1 ? `${stack.doses} doses active, ${formatAmount(stack.total, stack.units)} in all` : formatAmount(stack.total, stack.units)}: ${stack.band ? `in the ${stack.band} range` : 'outside the listed ranges'} for ${route.name === 'any' ? 'this substance' : `${route.name} use`}.`)
  }
  const m = active.marks
  const age = c.now - entry.ts
  if (m.end !== undefined && age < (m.afterEnd ?? m.end)) {
    const t = (offset: number): string => when(entry.ts + offset, c)
    const bits = [
      age < m.end ? `main effects until about ${t(m.end)}` : '',
      m.afterEnd !== undefined && m.afterEnd !== m.end ? `after-effects until about ${t(m.afterEnd)}` : ''
    ].filter(Boolean)
    if (m.onsetEnd !== undefined && age < m.onsetEnd) out.push(`• It can take until ${t(m.onsetEnd)} (${formatDuration(m.onsetEnd)}) to come on. Feeling nothing before then says little about the dose.`)
    if (bits.length) out.push(`• ${bits.join(', ').replace(/^./, ch => ch.toUpperCase())}.`)
  } else if (m.end === undefined) {
    out.push('• The sources give no durations for this, so there is no timeline.')
  }
  out.push(...combos.map(i => `• ${interactionLine(i)}`))
  const note = redoseNote(sub)
  const again = c.taken.some(t => t.entry.slug === sub.slug && t.entry.id !== logged?.id && activeOf(t.entry, t.sub, c.now).active)
  if (note && again) out.push(`• ${note.text} (${link('source', note.source)})`)
  const groups = new Set(groupsOf(sub).map(([g]) => g))
  const direct = new Set([...sub.cross, sub.slug])
  const tolerance = groupLines(c, groups, direct).filter(l => l.tolerance.level >= model.BASELINE || l.text.includes(LOST))
  out.push(...tolerance.map(l => l.text))
  if (profileFor(sub).mode === 'none') out.push(...textLines({ ...c, taken: [{ entry: { ...entry, id: '', slug: sub.slug, space: '', room: '', at: c.now }, sub }] }, new Set([sub.slug])))
  if (!logged) {
    const needed = neededLine(c, next)
    if (needed) out.push(`• ${needed}`)
  }
  const windows = windowsAt(c.taken, c.tz, c.now).filter(w => groups.has(w.profile.on) || w.profile.on === sub.slug || w.profile.on === sub.row)
  out.push(...windows.map(w => windowLine(w, c)))
  if (needsEmergency(combos, [])) out.push(EMERGENCY)
  if (c.partial) out.push(PARTIAL)
  out.push(FOOTER)
  return out.join('\n')
}

// tolerance detail, all groups or one substance's
export const toleranceText = (c: Context, sub?: Substance, working = false): string => {
  const groups = sub ? new Set(groupsOf(sub).map(([g]) => g)) : undefined
  const lines = [...groupLines(c, groups, sub ? new Set([...sub.cross, sub.slug]) : undefined, working).map(l => l.text), ...sub && profileFor(sub).mode === 'none' ? textLines({ ...c, taken: [{ entry: { id: '', ts: c.now, slug: sub.slug, name: sub.name, space: '', room: '', at: c.now }, sub }] }, new Set([sub.slug])) : sub ? [] : textLines(c)]
  if (!lines.length) return sub ? `No logged doses bear on ${plain(sub.name)} tolerance.` : 'No tolerance above baseline from what is logged.'
  const needed = sub ? neededLine(c, { sub }) : undefined
  const cross = sub && sub.cross.length ? [`Cross-tolerance: ${sub.cross.map(g => GROUP_LABELS[g]?.toLowerCase() ?? g).join(', ')}.`] : []
  const hint = working ? [`bands: baseline <${pct(model.BASELINE)} · low <35% · partial <70% · high`] : ['-# `tolerance details` shows the curve and numbers behind this.']
  return [`**Tolerance${sub ? ` for ${plain(sub.name)}` : ''} (estimates)**`, ...lines, ...needed ? [`• ${needed}`] : [], ...cross, ...hint, FOOTER].join('\n')
}

const rangeText = (r: { min: number, max: number } | undefined, units: string): string | undefined =>
  r ? (r.min === r.max ? formatAmount(r.min, units) : `${formatAmount(r.min, units).replace(/[^\d.]+$/, '')}–${formatAmount(r.max, units)}`) : undefined

const spanText = (r: { min: number, max: number } | undefined): string | undefined =>
  r ? (r.min === r.max ? formatDuration(r.min) : `${formatDuration(r.min)}–${formatDuration(r.max)}`) : undefined

// what is known about a substance
export const substanceText = (sub: Substance): string => {
  const out = [`**${plain(sub.name)}**${sub.custom ? ' (with your changes)' : ''}${sub.classes.length ? ` — ${sub.classes.join(', ')}` : ''}`]
  for (const r of sub.routes.slice(0, 4)) {
    const bandsText = (d: Bands | undefined): string =>
      d ? [['light', rangeText(d.light, d.units)], ['common', rangeText(d.common, d.units)], ['strong', rangeText(d.strong, d.units)], ['heavy', d.heavy !== undefined ? `${formatAmount(d.heavy, d.units)}+` : undefined]].filter(([, v]) => v).map(([label, v]) => `${label} ${v}`).join(', ') : ''
    const dose = [bandsText(r.dose), r.material ? `whole material ${bandsText(r.material)}` : ''].filter(Boolean).join('; ')
    const p = r.phases
    const time = [['onset', spanText(p.onset)], ['total', spanText(p.total)], ['after-effects', spanText(p.afterglow)]].filter(([, v]) => v).map(([label, v]) => `${label} ${v}`).join(', ')
    if (dose || time) out.push(`• ${r.name}: ${[dose, time].filter(Boolean).join(' · ')}`)
  }
  const profile = profileFor(sub)
  const t = sub.tolerance
  const fix = sub.ownTolerance ? undefined : FIXES[sub.slug]?.note
  if (fix) out.push(`• Tolerance: ${fix}`)
  else if (t || profile.mode !== 'none') out.push(`• Tolerance: ${[plain(toleranceSaid(t)), usesDefault(sub) ? 'times assumed from its class' : ''].filter(Boolean).join('; ') || 'your own times'}${profile.mode === 'none' ? '' : ` (${profile.mode} model)`}`)
  if (sub.cross.length) out.push(`• Cross-tolerance: ${sub.cross.map(g => GROUP_LABELS[g]?.toLowerCase() ?? g).join(', ')}`)
  const risky = [...sub.interactions.dangerous.map(n => `☠️ ${n}`), ...sub.interactions.unsafe.map(n => `🛑 ${n}`)]
  if (risky.length) out.push(`• Avoid with: ${plain(risky.slice(0, 12).join(', '))}`)
  if (sub.addiction) out.push(`• Dependence: ${plain(sub.addiction)}`)
  const links = [sub.urls.pw ? link('PsychonautWiki', sub.urls.pw) : '', sub.urls.tripsit ? link('TripSit', sub.urls.tripsit) : '', link('Erowid search', `https://www.erowid.org/search.php?q=${encodeURIComponent(sub.name)}`)].filter(Boolean)
  out.push(`• ${links.join(' · ')}`, FOOTER)
  return out.join('\n')
}
