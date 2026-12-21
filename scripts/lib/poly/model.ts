// polygons, readings, scenes and figures

import { fail, fdiv, inverse, mod, type Glyphs } from './labels.ts'

export const VERTS = 'abcdefghij'
export const LETTERS = 'pqrstuvwxy'

// a label in its own direction, null is refl
export type Label = readonly [string, boolean] | null

// a source chain of n edges and a target chain of m
export class Polygon {
  name: string
  glyph: string
  n: number
  m: number

  constructor (name: string, glyph: string, n: number, m: number) {
    this.name = name
    this.glyph = glyph
    this.n = n
    this.m = m
  }

  get N (): number {
    return this.n + this.m
  }

  sign (k: number): number {
    return mod(k, this.N) < this.n ? 1 : -1
  }
}

export const SHAPES: readonly Polygon[] = [
  new Polygon('Monogon', '○', 1, 0),
  new Polygon('Bigon', '⬭', 1, 1),
  new Polygon('Triangle', '△', 2, 1),
  new Polygon('Square', '□', 2, 2),
  new Polygon('Pentagon', '⬠', 2, 3),
  new Polygon('Hexagon', '⬡', 3, 3),
  new Polygon('Heptagon', '4+3', 4, 3),
  new Polygon('Octagon', '4+4', 4, 4),
  new Polygon('Nonagon', '4+5', 4, 5),
  new Polygon('Decagon', '5+5', 5, 5)
]

const BY_NAME = new Map(SHAPES.flatMap(s => [[s.name, s], [s.glyph, s]] as const))
const FRAMES = new Map(SHAPES.map(s => [s.N, s]))

// shape names, longest first
export const NAMED = SHAPES.flatMap(s => [s.name, s.glyph]).filter(x => !x.includes('+')).sort((a, b) => b.length - a.length)

export const polygon = (tok: string): Polygon => {
  const known = BY_NAME.get(tok)
  if (known) return known
  const n = Number(tok[0])
  const m = Number(tok[2])
  if (n + m > VERTS.length) fail('size')
  return SHAPES.find(s => s.n === n && s.m === m) ?? new Polygon(tok, tok, n, m)
}

export const frame = (s: number): Polygon => FRAMES.get(s)!

// a functor between cycles, as the s + 1 integers of its lift
export class Reading {
  N: number
  lift: readonly number[]

  constructor (N: number, lift: readonly number[]) {
    this.N = N
    this.lift = lift
  }

  get s (): number {
    return this.lift.length - 1
  }

  get degree (): number {
    return fdiv(this.lift.at(-1)! - this.lift[0]!, this.N)
  }

  at (x: number): number {
    const q = fdiv(x, this.s)
    const r = mod(x, this.s)
    return this.lift[r]! + q * (this.lift.at(-1)! - this.lift[0]!)
  }

  of (other: Reading): Reading {
    return new Reading(this.N, other.lift.map(x => this.at(x)))
  }

  side (k: number, sign = 1): [number, number] {
    const a = this.lift[k]!
    const b = this.lift[k + 1]!
    return sign > 0 ? [a, b] : [b, a]
  }
}

const range = (n: number) => Array.from({ length: n }, (_, i) => i)

export const identity = (N: number) => new Reading(N, range(N + 1))
export const rotation = (N: number, m: number) => new Reading(N, range(N + 1).map(i => i - m))
export const mirror = (N: number) => new Reading(N, range(N + 1).map(i => -i))

// one-lap view, the last side closes the lap
export const corners = (N: number, digits: readonly number[]): Reading | null => {
  const cs = [digits[0]!]
  for (const d of digits.slice(1)) cs.push(cs.at(-1)! + mod(d - cs.at(-1)!, N))
  return cs.at(-1)! <= cs[0]! + N ? new Reading(N, [...cs, cs[0]! + N]) : null
}

// mirror of a one-lap view, in the original numbering
export const reflected = (N: number, digits: readonly number[]): Reading | null => {
  const r = corners(N, digits.map(d => mod(-d, N)))
  return r && new Reading(N, r.lift.map(x => digits[0]! + r.lift[0]! - x))
}

export type Step = [string, number | null, boolean]

// a polygon in a context, seen through a symmetry
export class Scene {
  g: Glyphs
  base: Polygon
  sym: Reading
  env: readonly Label[] | null
  private folded?: number[] | null

  verts: readonly (string | null)[] | null

  constructor (g: Glyphs, base: Polygon, sym: Reading, env: readonly Label[] | null = null, verts: readonly (string | null)[] | null = null) {
    this.g = g
    this.base = base
    this.sym = sym
    this.env = env
    this.verts = verts
  }

  with (o: { g?: Glyphs, sym?: Reading, env?: readonly Label[] | null, verts?: readonly (string | null)[] | null }): Scene {
    return new Scene(o.g ?? this.g, this.base, o.sym ?? this.sym, o.env === undefined ? this.env : o.env, o.verts === undefined ? this.verts : o.verts)
  }

  sub (n: number): string {
    return [...String(n)].map(d => this.g.digits[Number(d)]).join('')
  }

  vertex (x: number): string {
    const N = this.base.N
    const f = this.fold()
    if (f) {
      const c = f[mod(this.sym.at(x), N)]!
      return this.verts?.[c] ?? VERTS[c]! + this.sub(c)
    }
    const b = mod(this.sym.at(x), N)
    return this.verts?.[b] ?? VERTS[b]! + this.sub(mod(x, N))
  }

  // vertex classes the labels identify, by first visit
  fold (): number[] | null {
    if (this.folded !== undefined) return this.folded
    if (this.env === null) return (this.folded = null)
    const N = this.base.N
    const up = range(N)
    const ends = new Map<string, [number, number]>()
    const find = (v: number): number => {
      while (up[v] !== v) v = up[v]!
      return v
    }
    const join = (u: number, v: number) => { up[find(u)] = find(v) }
    this.env.forEach((l, k) => {
      let [s, t] = this.base.sign(k) > 0 ? [k, (k + 1) % N] : [(k + 1) % N, k]
      if (l === null) join(s, t)
      else {
        if (!l[1]) [s, t] = [t, s]
        const e = ends.get(l[0])
        if (e) {
          join(s, e[0])
          join(t, e[1])
        } else ends.set(l[0], [s, t])
      }
    })
    const roots = [...new Set(range(N).map(find))]
    return (this.folded = roots.length < N ? range(N).map(v => roots.indexOf(find(v))) : null)
  }

  // name, index and sign of a step
  letter (x: number, d: number): Step | null {
    const P = this.base
    const a = this.sym.at(x)
    const b = this.sym.at(x + d)
    const k = mod(Math.min(a, b), P.N)
    const along = (b > a) === (P.sign(k) > 0)
    if (this.env === null) return [LETTERS[k]!, k, along]
    const l = this.env[k]
    if (!l) return null
    return [l[0], null, along === l[1]]
  }

  step (x: number, d: number, bare = false): string | null {
    const l = this.letter(x, d)
    if (!l) return null
    const [name, k, pos] = l
    const index = bare || k === null ? '' : this.sub(k)
    return pos ? name + index : inverse(name + index, this.g)
  }

  edge (k: number, bare = false): string | null {
    return this.base.sign(k) > 0 ? this.step(k, 1, bare) : this.step(k + 1, -1, bare)
  }

  word (a: number, b: number): string[] {
    const d = b >= a ? 1 : -1
    const parts: string[] = []
    for (let x = a; d > 0 ? x < b : x > b; x += d) {
      const lab = this.step(x, d)
      if (lab === null) continue
      if (parts.length) parts.push(this.vertex(x))
      parts.push(lab)
    }
    return parts
  }

  // edge of the shape between positions x and x + 1
  orig (x: number): number {
    return mod(Math.min(this.sym.at(x), this.sym.at(x + 1)), this.base.N)
  }

  // edge k in its own direction, null for refl
  named (k: number): string | null {
    if (this.env === null) return LETTERS[k]! + this.sub(k)
    const l = this.env[k]
    return l ? (l[1] ? l[0] : inverse(l[0], this.g)) : null
  }

  // steps paired off by cancelling the boundary word
  matching (): Map<number, number> | null {
    const stack: [number, string, number | null, boolean][] = []
    const pairs = new Map<number, number>()
    for (let x = 0; x < this.base.N; x++) {
      const l = this.letter(x, 1)
      if (!l) continue
      const [name, k, pos] = l
      const top = stack.at(-1)
      if (top && top[1] === name && top[2] === k && top[3] === !pos) {
        const y = stack.pop()![0]
        pairs.set(x, y)
        pairs.set(y, x)
      } else stack.push([x, name, k, pos])
    }
    return stack.length ? null : pairs
  }

  cancels (): boolean {
    return this.matching() !== null
  }

  vertexList (): string {
    return range(this.base.N).map(i => `${[...this.vertex(i)][0]!}=${i}`).join(' ')
  }

  edgeList (): string {
    const P = this.base
    const v = (i: number) => [...this.vertex(i)][0]!
    return range(P.N).map(k => {
      const [a, b] = P.sign(k) > 0 ? [v(k), v(k + 1)] : [v(k + 1), v(k)]
      return `${k} = ${this.edge(k, true) ?? 'refl'} (${a}→${b})`
    }).join(', ')
  }

  fields (): Record<string, unknown> {
    const P = this.base
    const ex = [0, 1, P.n, Math.max(P.n, P.N - 1)]
    return {
      mirrored: P.name + ex.map(d => String(mod(-d, P.N))).join(''),
      n: P.N,
      shape: P.name.toLowerCase(),
      Shape: P.name,
      verts: this.vertexList(),
      example: P.name + ex.join(''),
      target: P.n,
      last: P.N - 1,
      edges: this.edgeList(),
      letters: LETTERS.slice(0, P.N),
      spaced: [...LETTERS.slice(0, P.N)].join(' ')
    }
  }

  describe (r: Reading | null = null): string {
    const P = this.base
    const steps = range(P.N).map(x => this.step(x, 1)).filter(x => x)
    const word = steps.join(this.g.dot) || 'refl'
    const fate = this.cancels() ? 'cancels, so it commutes for all values' : 'does not cancel'
    let s = `(${P.n},${P.m})-gon, boundary ${word} ${fate}`
    if (r !== null) {
      const v = this.sym.of(r)
      s += `; view with ${v.s} corners, lift ${v.lift.join(' ')}, degree ${v.degree}`
    }
    return s
  }
}

export const failIn = (sc: Scene | null, k: string, kw: Record<string, unknown> = {}): never =>
  fail(k, { ...sc ? sc.fields() : {}, ...kw })

// (step, side, index on side, edges on side)
export type Port = readonly [number, number, number, number]

// a frame polygon whose sides read words of the scene
export class Figure {
  sc: Scene
  frame: Polygon
  r: Reading

  constructor (sc: Scene, frame: Polygon, r: Reading) {
    this.sc = sc
    this.frame = frame
    this.r = r
  }

  vertex (i: number): string {
    return this.sc.vertex(this.r.lift[i]!)
  }

  parts (k: number): string[] {
    return this.sc.word(...this.r.side(k, this.frame.sign(k)))
  }

  // edges under side k, from corner k to corner k + 1
  covers (k: number): number[] {
    const [a, b] = this.r.side(k)
    const xs: number[] = []
    if (a <= b) for (let x = a; x < b; x++) xs.push(x)
    else for (let x = a - 1; x > b - 1; x--) xs.push(x)
    return xs.map(x => mod(x, this.sc.base.N))
  }

  edges (k: number): number[] {
    return this.covers(k).map(x => this.sc.orig(x))
  }

  // whole side k read as drawn, primed
  primed (k: number): string[] {
    const inv = this.sc.g.inv
    return this.parts(k).map(x => x.endsWith(inv) ? `${x.slice(0, -inv.length)}'${inv}` : `${x}'`)
  }

  ports (): [Port, Port][] | null {
    const pairs = this.sc.matching()
    if (pairs === null) return null
    const runs = range(this.frame.N).map(e => this.covers(e).filter(x => pairs.has(x)))
    const at = new Map<number, Port>()
    runs.forEach((xs, e) => xs.forEach((x, j) => at.set(x, [x, e, j, xs.length])))
    const out: [Port, Port][] = []
    for (const [x, y] of pairs) if (x < y) out.push([at.get(x)!, at.get(y)!])
    return out
  }

  // square sides joined by level lines
  levels (): [number, number][] | null {
    const ps = this.ports()
    if (!ps?.length || this.frame.N !== 4 || ps.some(([a, b]) => a[3] > 1 || b[3] > 1)) return null
    const seen = new Map<string, [number, number]>()
    for (const [a, b] of ps) {
      const p = [a[1], b[1]].sort((u, v) => u - v) as [number, number]
      seen.set(p.join(), p)
    }
    return [...seen.values()].sort((u, v) => u[0] - v[0] || u[1] - v[1])
  }
}
