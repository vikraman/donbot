import { DAY_MS, HOUR_MS } from '../time.ts'
import type { Profile, Range, Substance } from './types.ts'

// hand-kept tables with sources

// source wording to a group
const GROUPS: readonly (readonly [RegExp, string])[] = [
  [/^psychedelics?$|^hallucinogens?$/, 'psychedelic'],
  [/^stimulants?$|^dopamin/, 'stimulant'],
  [/^opioids?$/, 'opioid'],
  [/^dissociatives?$/, 'dissociative'],
  [/diazepines?$/, 'benzodiazepine'],
  [/^gaba|^depressants?$/, 'gaba'],
  [/^cannabinoids?$/, 'cannabinoid'],
  [/^nootropics?$/, 'nootropic'],
  [/^racetams?$/, 'racetam'],
  [/^entactogens?$|^empathogens?$|^seroton/, 'entactogen'],
  [/^deliriants?$/, 'deliriant'],
  [/^barbiturates?$/, 'barbiturate'],
  [/^ssris?$|^antidepressants?$/, 'ssri']
]

// "GABA|gabaergic" lists alternatives
export const groupOf = (label: string): string => {
  const first = label.split('|')[0]!.trim().toLowerCase()
  return GROUPS.find(([re]) => re.test(first))?.[1] ?? first.replace(/s$/, '').replace(/\s+/g, '-')
}

// psychoactive class, singular
export const classOf = (label: string): string => {
  const c = label.trim().toLowerCase().replace(/s$/, '').replace(/\s+/g, '-')
  return c === 'empathogen' ? 'entactogen' : c
}

// partial cross-tolerance into a wider group
export const IMPLIED: Readonly<Record<string, readonly (readonly [string, number])[]>> = {
  benzodiazepine: [['gaba', 0.5]],
  barbiturate: [['gaba', 0.5]]
}

export const DEPRESSANT_GROUPS: ReadonlySet<string> = new Set(['opioid', 'benzodiazepine', 'gaba', 'barbiturate'])

// group and weight of a dose toward it
export const groupsOf = (sub: Pick<Substance, 'slug' | 'cross'>): [string, number][] => {
  const out = new Map<string, number>()
  for (const g of sub.cross.length ? sub.cross : [sub.slug]) {
    out.set(g, 1)
    for (const [wider, factor] of IMPLIED[g] ?? []) if (!out.has(wider)) out.set(wider, factor)
  }
  return [...out]
}

export interface Fix {
  profile?: Profile
  cross?: string[]
  note?: string
  source: string
}

const PW = 'https://psychonautwiki.org/wiki/'

// substances the sources describe badly
export const FIXES: Readonly<Record<string, Fix>> = {
  dmt: { profile: { mode: 'none' }, cross: [], note: 'DMT builds little or no tolerance, and other psychedelics do not carry over to it much.', source: `${PW}DMT` },
  '5-meo-dmt': { profile: { mode: 'none' }, cross: [], note: '5-MeO-DMT builds little or no tolerance.', source: `${PW}5-MeO-DMT` },
  'salvinorin-a': { profile: { mode: 'none' }, cross: [], note: 'Salvia shows no tolerance or cross-tolerance.', source: `${PW}Salvinorin_A` },
  caffeine: { profile: { mode: 'cumulative', half: 3 * DAY_MS, zero: 12 * DAY_MS, buildDays: 7 }, cross: ['caffeine'], source: 'https://doi.org/10.1007/s00213-004-2000-x' },
  nicotine: { profile: { mode: 'cumulative', half: 3 * DAY_MS, zero: 21 * DAY_MS, buildDays: 7 }, cross: ['nicotine'], source: 'https://doi.org/10.1080/14622200701188919' }
}

// classes whose members share tolerance
const CLASS_GROUPS: ReadonlySet<string> = new Set(['psychedelic', 'opioid', 'dissociative', 'stimulant', 'cannabinoid', 'deliriant'])
const ROW_GROUPS: Readonly<Record<string, string>> = { benzodiazepines: 'benzodiazepine', opioids: 'opioid' }

// cross-tolerance from class when the source has none
export const classCross = (classes: readonly string[], row: string | undefined): string[] =>
  [...new Set([...classes.filter(c => CLASS_GROUPS.has(c)), ...row && ROW_GROUPS[row] ? [ROW_GROUPS[row]] : []])]

// the commonest source values per group
export const CLASS_DEFAULTS: Readonly<Record<string, Profile>> = {
  psychedelic: { mode: 'acute', half: 3 * DAY_MS, zero: 7 * DAY_MS },
  opioid: { mode: 'cumulative', half: 7 * DAY_MS, zero: 14 * DAY_MS, buildDays: 10 },
  benzodiazepine: { mode: 'cumulative', half: 7 * DAY_MS, zero: 14 * DAY_MS, buildDays: 10 },
  stimulant: { mode: 'cumulative', half: 7 * DAY_MS, zero: 14 * DAY_MS, buildDays: 10 }
}

// the usual calculator curve, origin unknown
export const PSYCHEDELIC_COEFF = 2.80059565
export const PSYCHEDELIC_EXP = -0.412565956

// acute psychedelics use the calculator curve
export const isSerotonergic = (sub: Pick<Substance, 'slug' | 'classes' | 'cross'>): boolean =>
  sub.cross.includes('psychedelic') && sub.classes.includes('psychedelic') && !(sub.slug in FIXES)

// tripsit chart row for a substance
export const rowOf = (slug: string, categories: readonly string[], rows: ReadonlySet<string>): string | undefined => {
  if (rows.has(slug)) return slug
  const rules: [boolean, string][] = [
    [/^2c-t-/.test(slug), '2c-t-x'],
    [/^2c-/.test(slug), '2c-x'],
    [/^5-meo-/.test(slug), '5-meo-xxt'],
    [/^do[a-z]$/.test(slug), 'dox'],
    [/nbome$|nboh$/.test(slug), 'nbomes'],
    [/^psilocybin|^psilocin|^4-(aco|ho)-/.test(slug), 'mushrooms'],
    [/^(ghb|gbl|1,4-butanediol)$/.test(slug), 'ghb/gbl'],
    [/^(dxm|dextromethorphan)$/.test(slug), 'dextromethorphan'],
    [/^(dph|diphenhydramine)$/.test(slug), 'diphenhydramine'],
    [/^(gabapentin|pregabalin|phenibut)$/.test(slug), 'pregabalin'],
    [/^(moclobemide|phenelzine|tranylcypromine|selegiline|harmaline|harmine|syrian-rue|ayahuasca)$/.test(slug), 'maois'],
    [/^(nitrous|nitrous-oxide)$/.test(slug), 'nitrous'],
    [categories.includes('benzodiazepine'), 'benzodiazepines'],
    [categories.includes('ssri'), 'ssris'],
    [categories.includes('opioid'), 'opioids'],
    [/amphetamine|amfetamine|phenidate/.test(slug), 'amphetamines']
  ]
  const row = rules.find(([hit]) => hit)?.[1]
  return row && rows.has(row) ? row : undefined
}

// still counts for interactions this long after the last dose
export const WASHOUT: Readonly<Record<string, number>> = {
  maois: 14 * DAY_MS,
  ssris: 14 * DAY_MS,
  lithium: 7 * DAY_MS
}

export interface RedoseNote {
  // slug, row or group
  on: string
  text: string
  source: string
}

export const REDOSE: readonly RedoseNote[] = [
  { on: 'mdma', text: 'Redosing lengthens the session but adds little to the peak and more to the comedown and the strain on the body. The usual advice is at most one top-up, no more than half the first dose, and one to three months between sessions.', source: 'https://rollsafe.org/mdma-dosage/' },
  { on: 'ghb/gbl', text: 'The gap between an active dose and an overdose is small, and doses stack. The usual advice is to measure every dose, wait at least two hours, and never mix with alcohol or other depressants.', source: `${PW}GHB` },
  { on: 'psychedelic', text: 'Tolerance is close to full within hours, so a later dose adds much less than its size suggests.', source: `${PW}LSD` },
  { on: 'stimulant', text: 'Each redose gives less effect and a longer, harder comedown; sleep and food matter more than the next dose.', source: `${PW}Stimulants` },
  { on: 'opioid', text: 'Doses stack while the earlier one is still active, and breathing is suppressed for longer than the high lasts.', source: `${PW}Opioids` },
  { on: 'benzodiazepine', text: 'Earlier doses can feel weaker than they are; memory and judgment of how much was taken go first.', source: `${PW}Benzodiazepines` },
  { on: 'dissociative', text: 'Redoses stack and can tip into a much deeper state than intended.', source: `${PW}Dissociatives` }
]

export interface WithdrawalProfile {
  // group, row or slug
  on: string
  label: string
  // use on at least `days` of the last `of` days
  days: number
  of: number
  // ms after the last dose
  onset: Range
  peak: Range
  ends: Range
  symptoms: string
  // stopping abruptly can be dangerous
  medical?: boolean
  // prescribed, taper with the prescriber
  prescriber?: boolean
  // tolerance falls fast, old doses become overdoses
  lost?: boolean
  source: string
}

const hours = (min: number, max: number): Range => ({ min: min * HOUR_MS, max: max * HOUR_MS })
const days = (min: number, max: number): Range => ({ min: min * DAY_MS, max: max * DAY_MS })
const WHO = 'https://www.ncbi.nlm.nih.gov/books/NBK310652/'

export const WITHDRAWAL: readonly WithdrawalProfile[] = [
  { on: 'alcohol', label: 'Alcohol', days: 10, of: 14, onset: hours(6, 24), peak: hours(24, 72), ends: days(5, 7), symptoms: 'tremor, sweating, anxiety, nausea, poor sleep; seizures or confusion in severe cases', medical: true, source: WHO },
  { on: 'benzodiazepine', label: 'Benzodiazepine', days: 21, of: 28, onset: days(1, 7), peak: days(7, 14), ends: days(14, 28), symptoms: 'rebound anxiety and insomnia, tremor, sensory disturbance; seizures in severe cases', medical: true, lost: true, source: 'https://www.benzo.org.uk/manual/' },
  { on: 'barbiturate', label: 'Barbiturate', days: 14, of: 21, onset: days(1, 3), peak: days(2, 8), ends: days(10, 14), symptoms: 'anxiety, tremor, insomnia; seizures and delirium in severe cases', medical: true, lost: true, source: WHO },
  { on: 'ghb/gbl', label: 'GHB/GBL', days: 5, of: 7, onset: hours(1, 6), peak: hours(24, 72), ends: days(5, 14), symptoms: 'anxiety, tremor, insomnia, racing heart; delirium in severe cases', medical: true, lost: true, source: 'https://doi.org/10.3109/15563650.2012.702218' },
  { on: 'pregabalin', label: 'Gabapentinoid', days: 21, of: 28, onset: hours(12, 48), peak: days(2, 4), ends: days(7, 14), symptoms: 'anxiety, insomnia, sweating, nausea; seizures have been reported', medical: true, source: `${PW}Pregabalin` },
  { on: 'opioid', label: 'Opioid', days: 10, of: 14, onset: hours(8, 36), peak: hours(36, 72), ends: days(5, 10), symptoms: 'aches, sweating, chills, nausea, diarrhoea, restlessness, craving', lost: true, source: WHO },
  { on: 'stimulant', label: 'Stimulant', days: 5, of: 7, onset: hours(6, 24), peak: days(2, 4), ends: days(7, 14), symptoms: 'exhaustion, low mood, long sleep, hunger, craving', source: WHO },
  { on: 'cannabinoid', label: 'Cannabis', days: 20, of: 28, onset: days(1, 2), peak: days(2, 6), ends: days(14, 21), symptoms: 'irritability, poor sleep, vivid dreams, low appetite', source: 'https://doi.org/10.1176/appi.ajp.161.11.1967' },
  { on: 'nicotine', label: 'Nicotine', days: 5, of: 7, onset: hours(4, 24), peak: days(2, 3), ends: days(21, 28), symptoms: 'craving, irritability, restlessness, poor concentration', source: 'https://doi.org/10.1080/14622200701188919' },
  { on: 'caffeine', label: 'Caffeine', days: 5, of: 7, onset: hours(12, 24), peak: hours(20, 51), ends: days(2, 9), symptoms: 'headache, tiredness, low mood, poor concentration', source: 'https://doi.org/10.1007/s00213-004-2000-x' },
  { on: 'ssris', label: 'Antidepressant', days: 28, of: 35, onset: days(1, 4), peak: days(3, 7), ends: days(7, 21), symptoms: 'dizziness, "brain zaps", nausea, vivid dreams, mood swings', prescriber: true, source: 'https://www.nice.org.uk/guidance/ng215' }
]
