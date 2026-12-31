import { classOf, groupOf } from './curated.ts'
import { spanOf } from './parse.ts'
import { slugOf } from './types.ts'
import type { Bands, Phases, Range, Route, Substance } from './types.ts'

// psychonautwiki graphql, CC BY-SA 4.0

export const PW_API = 'https://api.psychonautwiki.org/'
export const PW_NOTICE = 'PsychonautWiki (CC BY-SA 4.0)'
const TIMEOUT_MS = 10_000

const SPAN = '{ min max units }'
const QUERY = `query ($q: String) { substances(query: $q, limit: 5) {
  name url summary addictionPotential
  class { psychoactive }
  tolerance { full half zero }
  crossTolerances
  uncertainInteractions { name } unsafeInteractions { name } dangerousInteractions { name }
  roas { name
    dose { units threshold light { min max } common { min max } strong { min max } heavy }
    duration { onset ${SPAN} comeup ${SPAN} peak ${SPAN} offset ${SPAN} afterglow ${SPAN} total ${SPAN} }
  }
} }`

interface PwSpan { min?: number | null, max?: number | null, units?: string | null }
interface PwRange { min?: number | null, max?: number | null }
interface PwRoa {
  name?: string | null
  dose?: { units?: string | null, threshold?: number | null, light?: PwRange | null, common?: PwRange | null, strong?: PwRange | null, heavy?: number | null } | null
  duration?: Partial<Record<'onset' | 'comeup' | 'peak' | 'offset' | 'afterglow' | 'total', PwSpan | null>> | null
}
export interface PwSubstance {
  name: string
  url?: string | null
  summary?: string | null
  addictionPotential?: string | null
  class?: { psychoactive?: string[] | null } | null
  tolerance?: { full?: string | null, half?: string | null, zero?: string | null } | null
  crossTolerances?: string[] | null
  uncertainInteractions?: { name: string }[] | null
  unsafeInteractions?: { name: string }[] | null
  dangerousInteractions?: { name: string }[] | null
  roas?: PwRoa[] | null
}

const range = (r: PwRange | null | undefined): Range | undefined => {
  const min = r?.min ?? r?.max
  const max = r?.max ?? r?.min
  return min == null || max == null ? undefined : { min, max }
}

const bandsOf = (d: PwRoa['dose']): Bands | undefined => {
  if (!d?.units) return undefined
  const light = range(d.light)
  const common = range(d.common)
  const strong = range(d.strong)
  if (!light && !common && !strong && d.heavy == null) return undefined
  return {
    units: d.units,
    ...d.threshold != null ? { threshold: d.threshold } : {},
    ...light ? { light } : {},
    ...common ? { common } : {},
    ...strong ? { strong } : {},
    ...d.heavy != null ? { heavy: d.heavy } : {}
  }
}

const phasesOf = (d: PwRoa['duration']): Phases => {
  const out: Phases = {}
  for (const key of ['onset', 'comeup', 'peak', 'offset', 'afterglow', 'total'] as const) {
    const span = d?.[key]
    const r = span ? spanOf(span.min, span.max, span.units) : undefined
    if (r) out[key] = r
  }
  return out
}

const unique = (list: string[]): string[] => [...new Set(list.filter(Boolean))]

export const fromPw = (s: PwSubstance, now: number): Substance => {
  const t = s.tolerance
  const routes: Route[] = (s.roas ?? []).filter(r => r.name).map(r => {
    const dose = bandsOf(r.dose)
    return { name: r.name!.toLowerCase(), ...dose ? { dose } : {}, phases: phasesOf(r.duration) }
  })
  return {
    slug: slugOf(s.name),
    name: s.name,
    aliases: [],
    classes: unique((s.class?.psychoactive ?? []).map(classOf)),
    cross: unique((s.crossTolerances ?? []).map(groupOf)),
    routes,
    ...t && (t.full || t.half || t.zero) ? { tolerance: { ...t.full ? { full: t.full } : {}, ...t.half ? { half: t.half } : {}, ...t.zero ? { zero: t.zero } : {} } } : {},
    interactions: {
      dangerous: (s.dangerousInteractions ?? []).map(i => i.name),
      unsafe: (s.unsafeInteractions ?? []).map(i => i.name),
      uncertain: (s.uncertainInteractions ?? []).map(i => i.name)
    },
    ...s.addictionPotential ? { addiction: s.addictionPotential } : {},
    ...s.summary ? { summary: s.summary } : {},
    urls: { ...s.url ? { pw: s.url } : {} },
    fetchedAt: now
  }
}

// best match, throws when unreachable
export const searchPw = async (name: string): Promise<PwSubstance | undefined> => {
  const res = await fetch(PW_API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: QUERY, variables: { q: name } }),
    signal: AbortSignal.timeout(TIMEOUT_MS)
  })
  if (!res.ok) throw new Error(`psychonautwiki ${res.status}`)
  const body = await res.json() as { data?: { substances?: PwSubstance[] | null } | null, errors?: unknown }
  const found = body.data?.substances
  if (!found) throw new Error('psychonautwiki sent no data')
  const slug = slugOf(name)
  return found.find(s => slugOf(s.name) === slug) ?? found[0]
}
