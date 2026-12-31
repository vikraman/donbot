import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { classCross, groupOf, groupsOf, rowOf } from '../scripts/lib/dose/curated.ts'
import { bandOf, bandsFor, formatAmount, inBandUnits, materialOf, parseAmount, parseDoseLine, parseSpan, profileOf, toMg } from '../scripts/lib/dose/parse.ts'
import { interactionOf, marksOf, phaseAt, stackOf } from '../scripts/lib/dose/timeline.ts'
import type { Chart } from '../scripts/lib/dose/timeline.ts'
import { BASELINE, hasLost, neededFor, psychedelicFactor, reachesAt, toleranceAt } from '../scripts/lib/dose/tolerance.ts'
import type { Use } from '../scripts/lib/dose/tolerance.ts'
import type { Entry, Profile, Substance } from '../scripts/lib/dose/types.ts'
import { windowsAt } from '../scripts/lib/dose/withdrawal.ts'
import { fc } from './helpers/arb.ts'

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
// 2026-12-31 20:00 utc
const NOW = Date.UTC(2026, 11, 31, 20)

const sub = (over: Partial<Substance>): Substance => ({
  slug: 'x', name: 'X', aliases: [], classes: [], cross: [], routes: [], interactions: { dangerous: [], unsafe: [], uncertain: [] }, urls: {}, fetchedAt: NOW, ...over
})

const entry = (over: Partial<Entry>): Entry => ({ id: '1', ts: NOW, slug: 'x', name: 'X', space: '', room: 'r', at: NOW, ...over })

describe('dose parsing', () => {
  it('reads amounts and units', () => {
    assert.deepStrictEqual(parseAmount('100ug'), { value: 100, unit: 'ug' })
    assert.deepStrictEqual(parseAmount('100µg'), { value: 100, unit: 'ug' })
    assert.deepStrictEqual(parseAmount('0,5 mg'), { value: 0.5, unit: 'mg' })
    assert.deepStrictEqual(parseAmount('2 tabs'), { value: 2, unit: 'tabs' })
    assert.strictEqual(parseAmount('lsd'), undefined)
    assert.strictEqual(parseAmount('0mg'), undefined)
    assert.strictEqual(toMg(100, 'ug'), 0.1)
    assert.strictEqual(toMg(2, 'tabs'), undefined)
  })

  it('reads dates, weekdays and days ago for earlier doses', () => {
    const tz = 'Europe/London'
    const at = (text: string) => { const r = parseDoseLine(text, tz, NOW); return r && `${r.name} ${new Date(r.ts).toISOString().slice(0, 16)}` }
    assert.strictEqual(at('lsd on dec 24'), 'lsd 2026-12-24T12:00')
    assert.strictEqual(at('lsd dec 24 at 9pm'), 'lsd 2026-12-24T21:00')
    assert.strictEqual(at('lsd on 24th december 2025 at 22:30'), 'lsd 2025-12-24T22:30')
    assert.strictEqual(at('lsd 2026-12-20 at 9 pm'), 'lsd 2026-12-20T21:00')
    assert.strictEqual(at('lsd last friday'), 'lsd 2026-12-25T12:00')
    assert.strictEqual(at('lsd on thu at 6pm'), 'lsd 2026-12-31T18:00')
    assert.strictEqual(at('lsd last thu at 6pm'), 'lsd 2026-12-24T18:00')
    assert.strictEqual(at('lsd thursday'), 'lsd 2026-12-24T12:00')
    assert.strictEqual(at('lsd 3 days ago at 9pm'), 'lsd 2026-12-28T21:00')
    // summer time
    assert.strictEqual(at('5g may tea on may 3'), 'may tea 2026-05-03T11:00')
    // a date still ahead this year was last year's
    assert.strictEqual(at('lsd on jan 5'), 'lsd 2026-01-05T12:00')
    // short day names need "on" or "last"
    assert.strictEqual(at('lsd sat'), 'lsd sat 2026-12-31T20:00')
    assert.strictEqual(at('lsd on 2027-01-05'), undefined)
    assert.strictEqual(at('lsd on feb 30'), 'lsd on feb 30 2026-12-31T20:00')
    assert.strictEqual(at('lsd tomorrow at 9'), undefined)
  })

  it('picks whole-material bands for amounts on that scale', () => {
    const dose = { units: 'mg', common: { min: 10, max: 25 } }
    const dried = { units: 'g', common: { min: 1.5, max: 3.5 } }
    assert.strictEqual(materialOf(dose, dried), dried)
    assert.strictEqual(materialOf(dose, { units: 'mg', common: { min: 15, max: 30 } }), undefined)
    assert.strictEqual(materialOf(dose, undefined), undefined)
    const route = { dose, material: dried }
    assert.strictEqual(bandsFor(route, { value: 7, unit: 'g' }), dried)
    assert.strictEqual(bandsFor(route, { value: 20, unit: 'mg' }), dose)
    assert.strictEqual(bandsFor(route, { value: 2, unit: 'tabs' }), dose)
    assert.strictEqual(bandsFor(route), dose)
    assert.strictEqual(bandsFor({ dose }, { value: 7, unit: 'g' }), dose)
  })

  it('compares amounts with bands across mass units only', () => {
    const bands = { units: 'µg', light: { min: 15, max: 75 }, common: { min: 75, max: 150 }, strong: { min: 150, max: 300 }, heavy: 300 }
    assert.strictEqual(inBandUnits({ value: 0.1, unit: 'mg' }, bands), 100)
    assert.strictEqual(inBandUnits({ value: 2, unit: 'tabs' }, bands), undefined)
    assert.strictEqual(bandOf(100, bands), 'common')
    assert.strictEqual(bandOf(300, bands), 'heavy')
    assert.strictEqual(bandOf(5, bands), 'threshold')
    assert.strictEqual(formatAmount(112.5, 'µg'), '113µg')
    assert.strictEqual(formatAmount(2, 'tabs'), '2 tabs')
  })

  it('reads source time spans', () => {
    const days = (text: string) => { const r = parseSpan(text); return r && [r.min / DAY, r.max / DAY] }
    assert.deepStrictEqual(days('5 days'), [5, 5])
    assert.deepStrictEqual(days('7-14 days'), [7, 14])
    assert.deepStrictEqual(days('3 - 7 days'), [3, 7])
    assert.deepStrictEqual(days('1 - 2 weeks'), [7, 14])
    assert.deepStrictEqual(days('1-1.5 months'), [30, 45])
    assert.deepStrictEqual(days('within a couple of days of continuous use'), [2, 2])
    assert.deepStrictEqual(days('within a week of continuous use'), [7, 7])
    assert.deepStrictEqual(days('within several weeks of continuous use'), [21, 42])
    assert.strictEqual(parseSpan('develops with prolonged and repeated use'), undefined)
    assert.strictEqual(parseSpan(null), undefined)
  })

  it('turns tolerance wording into a model', () => {
    assert.deepStrictEqual(profileOf({ full: 'almost immediately after ingestion', zero: '5 days' }), { mode: 'acute', half: 5 * DAY / 3, zero: 5 * DAY })
    assert.deepStrictEqual(profileOf({ full: 'within a couple of days of continuous use', zero: '7-14 days' }), { mode: 'cumulative', half: 14 * DAY / 3, zero: 14 * DAY, buildDays: 2 })
    assert.deepStrictEqual(profileOf({ full: 'develops with prolonged and repeated use', half: '3 - 7 days', zero: '1 - 2 weeks' }), { mode: 'cumulative', half: 7 * DAY, zero: 14 * DAY, buildDays: 10 })
    assert.deepStrictEqual(profileOf({ full: 'develops with prolonged and repeated use' }), { mode: 'none' })
    assert.deepStrictEqual(profileOf({ full: 'does not appear to occur', zero: '1 day' }), { mode: 'none' })
    assert.deepStrictEqual(profileOf(undefined), { mode: 'none' })
  })

  it('reads a dose line with amount, route and a past time', () => {
    const tz = 'Europe/London'
    assert.deepStrictEqual(parseDoseLine('100ug lsd', tz, NOW), { name: 'lsd', amount: { value: 100, unit: 'ug' }, ts: NOW })
    assert.deepStrictEqual(parseDoseLine('lsd 100 ug sublingual', tz, NOW), { name: 'lsd', amount: { value: 100, unit: 'ug' }, route: 'sublingual', ts: NOW })
    assert.deepStrictEqual(parseDoseLine('2 tabs of acid 2h ago', tz, NOW), { name: 'acid', amount: { value: 2, unit: 'tabs' }, ts: NOW - 2 * HOUR })
    assert.deepStrictEqual(parseDoseLine('10mg diazepam 30 minutes ago', tz, NOW), { name: 'diazepam', amount: { value: 10, unit: 'mg' }, ts: NOW - 30 * MIN })
    assert.deepStrictEqual(parseDoseLine('cannabis smoked just now', tz, NOW), { name: 'cannabis', route: 'smoked', ts: NOW })
    assert.deepStrictEqual(parseDoseLine('psilocybin mushrooms 2g at 6pm', tz, NOW), { name: 'psilocybin mushrooms', amount: { value: 2, unit: 'g' }, ts: NOW - 2 * HOUR })
    // a clock still ahead today was yesterday
    assert.strictEqual(parseDoseLine('mdma at 11pm', tz, NOW)?.ts, NOW - 21 * HOUR)
    assert.strictEqual(parseDoseLine('mdma yesterday at 10pm', tz, NOW)?.ts, NOW - 22 * HOUR)
    assert.strictEqual(parseDoseLine('mdma yesterday', tz, NOW)?.ts, NOW - 32 * HOUR)
    assert.strictEqual(parseDoseLine('mdma last night', tz, NOW)?.ts, NOW - 23 * HOUR)
    assert.strictEqual(parseDoseLine('100ug', tz, NOW), undefined)
  })
})

describe('dose curated tables', () => {
  it('normalises source group names', () => {
    assert.strictEqual(groupOf('psychedelics'), 'psychedelic')
    assert.strictEqual(groupOf('dopamine'), 'stimulant')
    assert.strictEqual(groupOf('GABA|gabaergic'), 'gaba')
    assert.strictEqual(groupOf('thienodiazepine'), 'benzodiazepine')
    assert.strictEqual(groupOf('racetam'), 'racetam')
  })

  it('carries benzodiazepines partly into the wider depressant group', () => {
    assert.deepStrictEqual(groupsOf({ slug: 'alprazolam', cross: ['benzodiazepine'] }), [['benzodiazepine', 1], ['gaba', 0.5]])
    assert.deepStrictEqual(groupsOf({ slug: 'ghb', cross: [] }), [['ghb', 1]])
  })

  it('finds the chart row', () => {
    const rows = new Set(['lsd', '2c-x', '2c-t-x', 'mushrooms', 'benzodiazepines', 'opioids', 'amphetamines', 'ghb/gbl', 'ssris', 'tramadol', 'caffeine'])
    assert.strictEqual(rowOf('lsd', [], rows), 'lsd')
    assert.strictEqual(rowOf('2c-b', ['psychedelic'], rows), '2c-x')
    assert.strictEqual(rowOf('2c-t-7', [], rows), '2c-t-x')
    assert.strictEqual(rowOf('4-aco-dmt', [], rows), 'mushrooms')
    assert.strictEqual(rowOf('alprazolam', ['benzodiazepine'], rows), 'benzodiazepines')
    assert.strictEqual(rowOf('tramadol', ['opioid'], rows), 'tramadol')
    assert.strictEqual(rowOf('methamphetamine', ['stimulant'], rows), 'amphetamines')
    assert.strictEqual(rowOf('nicotine', ['stimulant'], rows), undefined)
    assert.strictEqual(rowOf('gbl', [], rows), 'ghb/gbl')
  })

  it('derives cross-tolerance from class when the source has none', () => {
    assert.deepStrictEqual(classCross(['psychedelic'], '2c-x'), ['psychedelic'])
    assert.deepStrictEqual(classCross(['depressant'], 'benzodiazepines'), ['benzodiazepine'])
    assert.deepStrictEqual(classCross(['depressant'], undefined), [])
  })
})

const ACUTE: Profile = { mode: 'acute', half: 3 * DAY, zero: 7 * DAY }
const PSY: Profile = { mode: 'psychedelic', half: 3 * DAY, zero: 7 * DAY }
const CUM: Profile = { mode: 'cumulative', half: 7 * DAY, zero: 14 * DAY, buildDays: 10 }

describe('dose tolerance', () => {
  it('follows the acute curve through half and zero', () => {
    const uses: Use[] = [{ ts: NOW, weight: 5, profile: ACUTE }]
    assert.ok(toleranceAt(uses, NOW).level > 0.99)
    assert.ok(Math.abs(toleranceAt(uses, NOW + 3 * DAY).level - 0.5) < 0.01)
    assert.strictEqual(toleranceAt(uses, NOW + 7 * DAY).level, 0)
    assert.strictEqual(toleranceAt(uses, NOW - DAY).level, 0)
  })

  it('uses the calculator curve for psychedelics', () => {
    assert.ok(Math.abs(psychedelicFactor(DAY) - 2.8006) < 0.001)
    assert.strictEqual(psychedelicFactor(13 * DAY), 1)
    const uses: Use[] = [{ ts: NOW, weight: 1, profile: PSY }]
    const day = toleranceAt(uses, NOW + DAY)
    assert.ok(Math.abs(day.multiplier! - 2.8006) < 0.001)
    assert.ok(Math.abs(day.level - (1 - 1 / 2.8006)) < 0.001)
    // the calculator: last * factor + (wanted - last)
    assert.ok(Math.abs(neededFor(uses, NOW + DAY, 0.5) - (2.8006 - 0.5)) < 0.001)
    assert.strictEqual(toleranceAt(uses, NOW + 13 * DAY).level, 0)
    const back = reachesAt(uses, NOW + DAY)!
    assert.ok(back > NOW + 10 * DAY && back < NOW + 13 * DAY)
    assert.strictEqual(toleranceAt([{ ts: NOW, weight: 1, profile: ACUTE }], NOW).multiplier, undefined)
  })

  it('builds cumulative tolerance over days of use and loses it after', () => {
    const daily = (n: number): Use[] => Array.from({ length: n }, (_, i) => ({ ts: NOW - (n - i) * DAY, weight: 1, profile: CUM }))
    assert.ok(toleranceAt(daily(1), NOW).level < 0.25)
    const ten = toleranceAt(daily(10), NOW)
    assert.ok(Math.abs(ten.level - 0.9) < 0.01)
    assert.strictEqual(ten.band, 'high')
    assert.strictEqual(hasLost(ten), false)
    const later = toleranceAt(daily(10), NOW + 7 * DAY)
    assert.ok(later.level < 0.45 && later.level > 0.1)
    assert.strictEqual(hasLost(later), true)
    assert.ok(toleranceAt(daily(10), NOW + 14 * DAY).level < BASELINE)
  })

  it('scales carried-over cumulative tolerance', () => {
    const uses = (scale: number): Use[] => Array.from({ length: 10 }, (_, i) => ({ ts: NOW - (10 - i) * DAY, weight: 1, profile: CUM, scale }))
    assert.ok(Math.abs(toleranceAt(uses(0.5), NOW).level - 0.45) < 0.01)
  })

  const profile = fc.constantFrom(ACUTE, PSY, CUM, { mode: 'none' } as Profile)
  const use = fc.record({ ts: fc.integer({ min: 0, max: 60 * 24 }).map(h => NOW - h * HOUR), weight: fc.double({ min: 0.05, max: 4, noNaN: true }), profile, scale: fc.constantFrom(1, 0.5) })
  const uses = fc.array(use, { maxLength: 25 })

  it('stays between 0 and 1', () => {
    fc.assert(fc.property(uses, fc.integer({ min: 0, max: 400 * 24 }), (list, h) => {
      const t = toleranceAt(list, NOW + h * HOUR)
      return t.level >= 0 && t.level <= 1 && (t.multiplier === undefined || t.multiplier >= 1)
    }))
  })

  it('never falls when another dose is added', () => {
    fc.assert(fc.property(uses, use, fc.integer({ min: 0, max: 60 * 24 }), (list, extra, h) => {
      const at = NOW + h * HOUR
      return toleranceAt([...list, extra], at).level >= toleranceAt(list, at).level - 1e-9
    }))
  })

  it('only decays once every dose has stopped counting', () => {
    fc.assert(fc.property(uses, fc.integer({ min: 24, max: 300 * 24 }), fc.integer({ min: 1, max: 24 * 30 }), (list, h, dh) => {
      const at = NOW + h * HOUR
      return toleranceAt(list, at + dh * HOUR).level <= toleranceAt(list, at).level + 1e-9
    }))
  })

  it('finds when the level crosses baseline', () => {
    fc.assert(fc.property(uses, list => {
      const at = reachesAt(list, NOW + DAY)
      return at === undefined || toleranceAt(list, at).level < BASELINE
    }))
  })
})

describe('dose timeline', () => {
  const lsd = sub({
    slug: 'lsd', name: 'LSD', classes: ['psychedelic'], cross: ['psychedelic'], row: 'lsd',
    routes: [{ name: 'oral', dose: { units: 'µg', light: { min: 15, max: 75 }, common: { min: 75, max: 150 }, strong: { min: 150, max: 300 }, heavy: 300 }, phases: { onset: { min: 15 * MIN, max: 30 * MIN }, comeup: { min: 45 * MIN, max: 90 * MIN }, peak: { min: 3 * HOUR, max: 5 * HOUR }, offset: { min: 3 * HOUR, max: 5 * HOUR }, total: { min: 8 * HOUR, max: 12 * HOUR }, afterglow: { min: 12 * HOUR, max: 48 * HOUR } } }],
    interactions: { dangerous: ['Lithium'], unsafe: ['Tramadol', 'Deliriants'], uncertain: ['Cannabis', 'Stimulants'] }
  })

  it('marks the phases from the latest likely times', () => {
    const m = marksOf(lsd.routes[0]!.phases)
    assert.deepStrictEqual(m, { onsetEnd: 30 * MIN, peakStart: 2 * HOUR, peakEnd: 7 * HOUR, end: 12 * HOUR, afterEnd: 60 * HOUR })
    assert.strictEqual(phaseAt(m, 10 * MIN), 'onset')
    assert.strictEqual(phaseAt(m, HOUR), 'come-up')
    assert.strictEqual(phaseAt(m, 3 * HOUR), 'peak')
    assert.strictEqual(phaseAt(m, 8 * HOUR), 'offset')
    assert.strictEqual(phaseAt(m, 20 * HOUR), 'after-effects')
    assert.strictEqual(phaseAt(m, 61 * HOUR), 'over')
    assert.strictEqual(phaseAt({}, HOUR), undefined)
    assert.deepStrictEqual(marksOf({ onset: { min: MIN, max: 2 * MIN }, total: { min: HOUR, max: 2 * HOUR } }), { onsetEnd: 2 * MIN, end: 2 * HOUR, afterEnd: 2 * HOUR })
  })

  it('adds up doses of one substance that are still active', () => {
    const doses = [entry({ id: '1', slug: 'lsd', ts: NOW - 20 * HOUR, amount: 100, unit: 'ug' }), entry({ id: '2', slug: 'lsd', ts: NOW - 2 * HOUR, amount: 100, unit: 'ug' }), entry({ id: '3', slug: 'lsd', ts: NOW, amount: 0.1, unit: 'mg' })]
    assert.deepStrictEqual(stackOf(lsd, 'oral', doses, NOW), { total: 200, units: 'µg', band: 'strong', doses: 2 })
    assert.strictEqual(stackOf(lsd, 'oral', [entry({ slug: 'lsd', amount: 2, unit: 'tabs' })], NOW), undefined)
  })

  it('takes the worst of the chart and the source lists', () => {
    const chart: Chart = { lsd: { cannabis: { status: 'Caution', note: 'strong synergy' }, mushrooms: { status: 'Low Risk & Synergy' }, tramadol: { status: 'Unsafe', note: 'seizures' } } }
    const cannabis = sub({ slug: 'cannabis', name: 'Cannabis', row: 'cannabis' })
    assert.deepStrictEqual(interactionOf(lsd, cannabis, chart), { a: 'LSD', b: 'Cannabis', severity: 'caution', status: 'Caution', note: 'strong synergy', sources: ['TripSit', 'PsychonautWiki'] })
    assert.strictEqual(interactionOf(cannabis, lsd, chart)?.severity, 'caution')
    assert.strictEqual(interactionOf(lsd, sub({ slug: 'mushrooms', name: 'Mushrooms', row: 'mushrooms' }), chart)?.severity, 'low')
    // listed by name, no chart row
    assert.deepStrictEqual(interactionOf(lsd, sub({ slug: 'lithium', name: 'Lithium' }), chart), { a: 'LSD', b: 'Lithium', severity: 'dangerous', status: 'Dangerous', sources: ['PsychonautWiki'] })
    // listed by class
    assert.strictEqual(interactionOf(lsd, sub({ slug: 'datura', name: 'Datura', classes: ['deliriant'] }), chart)?.severity, 'unsafe')
    assert.strictEqual(interactionOf(lsd, sub({ slug: 'water', name: 'Water' }), chart), undefined)
    assert.strictEqual(interactionOf(lsd, lsd, chart), undefined)
  })

  it('flags two depressants the sources say nothing about', () => {
    const a = sub({ slug: 'a', name: 'A', classes: ['depressant'] })
    const b = sub({ slug: 'b', name: 'B', cross: ['opioid'] })
    const found = interactionOf(a, b, {})
    assert.strictEqual(found?.severity, 'caution')
    assert.deepStrictEqual(found?.sources, [])
  })
})

describe('dose withdrawal', () => {
  const benzo = sub({ slug: 'alprazolam', name: 'Alprazolam', cross: ['benzodiazepine'], row: 'benzodiazepines' })
  const tz = 'Europe/London'
  const daily = (s: Substance, days: number, lastAgo: number) => Array.from({ length: days }, (_, i) => ({ entry: entry({ id: String(i), slug: s.slug, ts: NOW - lastAgo - i * DAY }), sub: s }))

  it('opens no window without a pattern of use', () => {
    assert.deepStrictEqual(windowsAt(daily(benzo, 5, 2 * DAY), tz, NOW), [])
    assert.deepStrictEqual(windowsAt([{ entry: entry({}), sub: sub({ slug: 'water' }) }], tz, NOW), [])
  })

  it('moves through the stages after the last dose', () => {
    const taken = daily(benzo, 28, 0)
    const stage = (after: number) => windowsAt(taken, tz, NOW + after)[0]?.stage
    assert.strictEqual(stage(HOUR), 'using')
    assert.strictEqual(stage(3 * DAY), 'early')
    assert.strictEqual(stage(10 * DAY), 'peak')
    assert.strictEqual(stage(20 * DAY), 'easing')
    assert.strictEqual(stage(29 * DAY), undefined)
    const w = windowsAt(taken, tz, NOW + 3 * DAY)[0]!
    assert.strictEqual(w.profile.medical, true)
    assert.strictEqual(w.days, 28)
    assert.strictEqual(w.onsetAt, NOW + DAY)
  })

  it('matches by substance, chart row or tolerance group', () => {
    const on = (s: Substance, days: number) => windowsAt(daily(s, days, 0), tz, NOW + 30 * HOUR)[0]?.profile.label
    assert.strictEqual(on(sub({ slug: 'alcohol', row: 'alcohol', cross: ['gaba'] }), 12), 'Alcohol')
    assert.strictEqual(on(sub({ slug: 'ghb', row: 'ghb/gbl' }), 6), 'GHB/GBL')
    assert.strictEqual(on(sub({ slug: 'heroin', row: 'opioids', cross: ['opioid'] }), 12), 'Opioid')
    assert.strictEqual(on(sub({ slug: 'caffeine', row: 'caffeine', cross: ['caffeine'] }), 6), 'Caffeine')
    // partial carry-over is not dependence on the wider group
    assert.strictEqual(on(sub({ slug: 'cocaine', cross: ['stimulant'] }), 6), 'Stimulant')
  })
})
