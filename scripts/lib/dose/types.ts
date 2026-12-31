// dose log shapes

export interface Range {
  min: number
  max: number
}

// amounts in the route's units
export interface Bands {
  units: string
  threshold?: number
  light?: Range
  common?: Range
  strong?: Range
  heavy?: number
}

// ms after the dose
export interface Phases {
  onset?: Range
  comeup?: Range
  peak?: Range
  offset?: Range
  total?: Range
  afterglow?: Range
}

export interface Route {
  name: string
  dose?: Bands
  // the whole material, e.g. dried mushrooms
  material?: Bands
  phases: Phases
}

// source wording
export interface ToleranceText {
  full?: string
  half?: string
  zero?: string
}

export interface Interactions {
  dangerous: string[]
  unsafe: string[]
  uncertain: string[]
}

export interface Substance {
  slug: string
  name: string
  aliases: string[]
  // normalised, e.g. psychedelic
  classes: string[]
  // tolerance groups, normalised
  cross: string[]
  routes: Route[]
  tolerance?: ToleranceText
  interactions: Interactions
  // tripsit chart row
  row?: string
  addiction?: string
  summary?: string
  urls: { pw?: string, tripsit?: string }
  // user made or changed
  custom?: boolean
  // user's tolerance times
  ownTolerance?: boolean
  fetchedAt: number
}

export interface Entry {
  id: string
  // taken at
  ts: number
  slug: string
  name: string
  amount?: number
  unit?: string
  route?: string
  // where it was logged
  space: string
  room: string
  // logged at
  at: number
}

export type ToleranceMode = 'acute' | 'cumulative' | 'psychedelic' | 'none'

export interface Profile {
  mode: ToleranceMode
  // ms
  half?: number
  zero?: number
  // use-days to full
  buildDays?: number
}

export const slugOf = (name: string): string =>
  name.normalize('NFKD').toLowerCase().replace(/[^a-z0-9,+]+/g, '-').replace(/^-+|-+$/g, '')
