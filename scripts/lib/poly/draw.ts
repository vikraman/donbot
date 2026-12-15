// layouts and pictures of polygons

import { width } from '../text/width.ts'
import type { Cell } from '../turtle/canvas.ts'
import { dots, level, route, sides as sidesOf } from './fill.ts'
import { DiagramError, fail, fdiv, glyphs, hwidth, inverse, LabelError, long, lwidth, mod, primedName, vlabel, type Glyphs } from './labels.ts'
import { corners, failIn, Figure, frame, identity, LETTERS, Reading, reflected, type Label, type Port, type Scene } from './model.ts'
import { Pen, Sheet, type Geo, type VKey } from './pen.ts'

export interface Drawn {
  lines: string[]
  fig: Figure
  sheet: Sheet
}

// (move, from, to, edge, labelled)
type Seg = readonly [string, VKey, VKey, number, boolean]
type Then<T> = (p: Pen, geo: Map<number, Geo>) => T
export type PieceSpec = readonly [string, Label[] | null]

const V = (k: number | string): VKey => String(k)
const range = (a: number, b?: number): number[] => b === undefined ? Array.from({ length: a }, (_, i) => i) : Array.from({ length: Math.max(0, b - a) }, (_, i) => a + i)

// each chain runs from vertex 0 to vertex n as a list of moves
const profile = (L: number, other: number, upper: boolean, style: string): string[] => {
  const [Vm, back] = upper ? ['N', 'S'] : ['S', 'N']
  const D = upper ? ['NE', 'SE'] : ['SE', 'NE']
  const poly = style === 'poly' && other !== 2
  if (L === 1) return other >= 3 || style === 'poly' ? ['E'] : ['bent']
  if (L === 2) {
    if (poly) return D
    return upper || other >= 3 ? [Vm, 'E'] : ['E', 'N']
  }
  if (poly) return [D[0]!, ...Array<string>(L - 2).fill('E'), D[1]!]
  return [Vm, ...Array<string>(L - 2).fill('E'), back]
}

const chain = (P: { n: number, m: number, N: number }, upper: boolean, style: string): Seg[] => {
  const [L, other] = upper ? [P.n, P.m] : [P.m, P.n]
  const es = upper ? range(P.n) : range(P.n, P.N).reverse()
  const vs = [0, ...es.map(e => upper ? e + 1 : e)]
  const moves = profile(L, other, upper, style)
  if (moves[0] === 'bent') {
    const [a, b] = upper ? ['N', 'E'] : ['E', 'N']
    return [[a, V(0), '+', es[0]!, a === 'E'], [b, '+', V(P.n), es[0]!, b === 'E']]
  }
  return moves.map((mv, i) => [mv, V(vs[i]!), V(vs[i + 1]!), es[i]!, true] as const)
}

const place = (segs: readonly Seg[], lab: (k: VKey) => string, A: Map<number, number>, h: number, d: number, end: number | null = null): Map<VKey, Cell> => {
  const at = new Map<VKey, Cell>([[segs[0]![1], [0, 0]]])
  segs.forEach(([mv, a, b, e], i) => {
    const [r, c] = at.get(a)!
    const w = width(lab(a))
    if (mv === 'E') at.set(b, [r, c + w + 1 + A.get(e)! + 1])
    else if (mv === 'NE' || mv === 'SE') at.set(b, [r + (mv === 'NE' ? -d : d), c + w + d - 1])
    else {
      const step = end === null || i < segs.length - 1 ? h : Math.abs(end - r)
      at.set(b, [r + (mv === 'N' ? -step : step), c])
    }
  })
  return at
}

export interface DrawOptions {
  g: Glyphs
  style: string
  plain: boolean
  chords: number
  dotted: boolean
  routes: boolean
  wrap: number
  vtext: boolean
}

export class Draw {
  g: Glyphs
  style: string
  plain: boolean
  chords: number
  dotted: boolean
  routes: boolean
  wrap: number
  vtext: boolean

  constructor (o: DrawOptions) {
    this.g = o.g
    this.style = o.style
    this.plain = o.plain
    this.chords = o.chords
    this.dotted = o.dotted
    this.routes = o.routes
    this.wrap = o.wrap
    this.vtext = o.vtext
  }

  copy (o: Partial<DrawOptions> = {}): Draw {
    return new Draw({ ...this, ...o })
  }

  filler (fig: Figure): [Port, Port][] | null {
    return this.plain ? null : fig.ports()
  }

  glyph (s: string): string {
    return this.g.letters[s] ?? s
  }

  layout (fig: Figure, grow: number, need: number, mark: string): [Pen, Map<number, Geo>] {
    const g = this.g
    const F = fig.frame
    const h = 4 + grow
    const lab = (k: VKey) => k === '+' ? '+' : fig.vertex(Number(k))
    const chains = [chain(F, true, this.style), chain(F, false, this.style)] as const
    const segs = [...chains[0], ...chains[1]]
    const A = new Map<number, number>()
    for (const [mv, , , e] of segs) if (mv === 'E') A.set(e, Math.max(hwidth(g, fig.parts(e).map(x => x + mark)), 6))
    const ds = [h, h]
    const span = (i: number) => place(chains[i]!, lab, A, h, ds[i]!).get(V(F.n))![1]
    const sides = segs.filter(([mv, , , , on]) => mv !== 'E' && on).map(([, , , e]) => fig.parts(e))
    const side = Math.max(0, ...sides.filter(ps => ps.length && !long(ps)).map(ps => this.vtext && glyphs(vlabel(g, ps)) ? 1 : width(vlabel(g, ps))))
    let goal = Math.max(span(0), span(1), need + side)
    chains.forEach((ch, i) => {
      if (!ch.some(s => s[0] === 'E')) {
        ds[i]! += fdiv(goal - span(i) + 1, 2)
        goal = span(i)
      }
    })
    chains.forEach((ch, i) => {
      const es = ch.filter(s => s[0] === 'E').map(s => s[3])
      const [q, r] = es.length ? [fdiv(goal - span(i), es.length), mod(goal - span(i), es.length)] : [0, 0]
      es.forEach((e, j) => A.set(e, A.get(e)! + q + (j < r ? 1 : 0)))
    })
    const ats = chains.map((ch, i) => place(ch, lab, A, h, ds[i]!))
    const rows = ats.map(at => at.get(V(F.n))![0])
    if (rows[0] !== rows[1]) {
      const i = ['N', 'S'].includes(chains[0].at(-1)![0]) ? 0 : 1
      ats[i] = place(chains[i], lab, A, h, ds[i]!, rows[1 - i])
    }
    const p = new Pen(g, true, this.wrap)
    p.vtext = this.vtext
    for (const at of ats) for (const [k, [r, c]] of at) p.vertex(k, r, c, lab(k))
    p.segs = segs.map(([, a, b, e, on]) => [a, b, e, on])
    const geo = new Map<number, Geo>()
    for (const [mv, a, b, e, on] of segs) {
      p.link(a, b, on ? fig.parts(e) : null, { head: b !== '+' })
      geo.set(e, [a === '+' || b === '+' ? 'bent' : mv === 'E' ? 'h' : mv === 'N' || mv === 'S' ? 'v' : 'd', a, b])
    }
    p.strict = false
    return [p, geo]
  }

  picture<T = [Pen, Map<number, Geo>]> (fig: Figure, then: Then<T> | null = null, { mark = '', need = 0, widen = 4 }: { mark?: string, need?: number, widen?: number } = {}): T {
    let err: unknown = null
    for (const style of [...new Set([this.style, 'ortho'])]) {
      for (let grow = 0; grow < 8; grow++) {
        try {
          const d = this.copy({ style })
          const [p, geo] = d.layout(fig, grow, need + widen * grow, mark)
          return then ? then(p, geo) : [p, geo] as T
        } catch (e) {
          if (!(e instanceof LabelError)) throw e
          err = e
        }
      }
    }
    throw err
  }

  bigon (fig: Figure, name: string): [string[], Sheet] {
    const g = this.g
    const lv = fig.vertex(0)
    const rv = fig.vertex(1)
    const upper = fig.parts(0)
    const lower = fig.parts(1)
    let L = Math.max(hwidth(g, upper), hwidth(g, lower), width(name) + 6, 6)
    const cv = new Sheet(g)
    const off = width(lv) + 1
    const ps = this.dotted ? this.filler(fig) : null
    if (ps?.length) {
      L = Math.max(L, 4 * this.chords + 5)
      L += mod(-(L - 1), this.chords + 1)
    }
    cv.arrow(g, 0, off, upper, L)
    cv.put(1, 0, lv)
    if (!ps?.length) cv.put(1, off + fdiv(L - width(name), 2), name)
    cv.put(1, off + L + 1, rv)
    cv.arrow(g, 2, off, lower, L)
    if (ps?.length) dots(cv, g, this.chords, [[[0, off], [0, off + L - 1]], [[2, off + L - 1], [2, off]]], ps)
    return [cv.render(), cv]
  }

  // wormholes

  outerScene (sc: Scene, outer: Label[] | null): Scene {
    const N = sc.base.N
    if (outer !== null) {
      if (outer.length !== N) failIn(sc, 'worm_env')
      return sc.with({ env: outer })
    }
    if (sc.env === null) return sc.with({ env: range(N).map(k => [LETTERS[k]! + sc.sub(k) + "'", true] as const) })
    return sc.with({ env: sc.env.map(l => l && [primedName(l[0]), l[1]] as const) })
  }

  // corner i runs from old vertex i to new vertex i
  cornerParts (sc: Scene, cs: Label[] | null): [string[], string[]][] {
    const N = sc.base.N
    const labels = cs ?? range(N).map(i => ['e' + sc.sub(i), true] as const)
    if (labels.length !== N) failIn(sc, 'worm_env')
    return labels.map(l => [
      l === null ? [] : [l[1] ? l[0] : inverse(l[0], this.g)],
      l === null ? [] : [l[1] ? inverse(l[0], this.g) : l[0]]
    ])
  }

  worm (sc: Scene, slide: boolean, outer: Label[] | null, cs: Label[] | null): Drawn {
    const P = sc.base
    const osc = this.outerScene(sc, outer)
    const cps = this.cornerParts(sc, cs)
    if (P.N === 1) failIn(sc, 'worm_layout')
    const fig = new Figure(sc, P, identity(P.N))
    const ofig = new Figure(osc, P, identity(P.N))
    if (P.N === 2) return { ...this.bigonWorm(fig, ofig, cps, slide), fig }
    const glyph = this.glyph(P.glyph)
    const N = P.N
    const [p0] = this.picture(fig, null, { need: width(glyph) + 4 })
    // long labels on the vertical sides go inside the hole
    const lc = Math.min(...[...p0.at.values()].map(([, c]) => c))
    const vert = p0.segs.filter(([a, b, , on]) => on && p0.pos(a)[1] === p0.pos(b)[1]).map(([a, , e]) => [p0.pos(a)[1] === lc, fig.parts(e)] as const)
    const ws = new Map([true, false].map(s => [s, vert.filter(([l, ps]) => l === s && long(ps)).map(([, ps]) => lwidth(this.g, ps, this.wrap) + 2)]))
    const stagger = ws.get(true)!.length > 0 && ws.get(false)!.length > 0
    const all = [...ws.get(true)!, ...ws.get(false)!]
    const inner = stagger ? Math.max(...all) : all.reduce((a, b) => a + b, 0)

    const framed = (p: Pen, geo: Map<number, Geo>): Drawn => {
      if (range(N).some(e => geo.get(e)![0] === 'd')) failIn(sc, 'worm_layout')
      const at = new Map(p.at)
      const lab = new Map(p.label)
      const rs = [...at.values()].map(([r]) => r)
      const cols = [...at.values()].map(([, c]) => c)
      const box = [Math.min(...rs), Math.max(...rs), Math.min(...cols), Math.max(...cols)] as const
      if ([...at.values()].some(([r, c]) => r !== box[0] && r !== box[1] && c !== box[2] && c !== box[3])) failIn(sc, 'worm_layout')
      const wl = Math.max(...range(N).filter(i => at.get(V(i))![1] === box[2]).map(i => width(lab.get(V(i))! + "'")), -Infinity)
      const wr = Math.max(...range(N).filter(i => at.get(V(i))![1] === box[3]).map(i => width(lab.get(V(i))!)), -Infinity)
      const WL = wl === -Infinity ? 3 : wl
      const WR = wr === -Infinity ? 2 : wr
      let err: unknown = null
      for (let R = 2; R < 40; R++) {
        const KL = R + WL - 1
        const KR = R + WR - 1
        if (KL < 8 || KR < 8) continue
        try {
          return this.frameWorm(fig, ofig, cps, p.segs, at, lab, box, R, KL, KR, slide ? glyph : null, stagger)
        } catch (e) {
          if (!(e instanceof LabelError)) throw e
          err = e
        }
      }
      throw err
    }

    return this.picture(fig, framed, { need: width(glyph) + 4 + inner, widen: 0 })
  }

  frameWorm (fig: Figure, ofig: Figure, cps: [string[], string[]][], segs: Pen['segs'], at: Map<VKey, Cell>, lab: Map<VKey, string>, box: readonly [number, number, number, number], R: number, KL: number, KR: number, hole: string | null, stagger: boolean): Drawn {
    const g = this.g
    const N = fig.frame.N
    const [top, bot, left, right] = box
    const p = new Pen(g, true, this.wrap)
    for (const [k, [r, c]] of at) p.vertex(k, r, c, lab.get(k))
    p.inside = true
    p.stagger = stagger
    p.vtext = this.vtext
    for (const [a, b, e, on] of segs) p.link(a, b, on ? fig.parts(e) : null, { head: b !== '+' })
    p.inside = false
    const nk = (k: VKey) => `new:${k}`
    const nw = (k: VKey): Cell => {
      const [r, c] = at.get(k)!
      return [r === top ? r - R : r === bot ? r + R : r, c === left ? c - KL : c === right ? c + KR : c]
    }
    for (const k of at.keys()) p.vertex(nk(k), ...nw(k), k === '+' ? '+' : lab.get(k)! + "'")
    for (const [a, b, e, on] of segs) p.link(nk(a), nk(b), on ? ofig.parts(e) : null, { head: b !== '+' })
    for (let i = 0; i < N; i++) {
      const [fwd, rev] = cps[i]!
      const [r, c] = at.get(V(i))!
      const [r2, c2] = nw(V(i))
      if (r === r2 && c2 < c) p.link(nk(V(i)), V(i), rev, { outer: nk(V(i)), wrap: true })
      else p.link(V(i), nk(V(i)), fwd, { outer: nk(V(i)), wrap: true })
    }
    p.strict = false
    for (let e = 0; e < N; e++) {
      const ks = [...new Set(segs.filter(([, , f]) => f === e).flatMap(([a, b]) => [a, b]))]
      p.centre([...ks.map(k => at.get(k)!), ...ks.map(nw)], this.glyph('□'))
    }
    if (hole) p.centre(range(N).map(i => at.get(V(i))!), hole)
    return { lines: p.render(), fig, sheet: p }
  }

  bigonWorm (fig: Figure, ofig: Figure, cps: [string[], string[]][], slide: boolean): { lines: string[], sheet: Sheet } {
    const g = this.g
    const lv = fig.vertex(0)
    const rv = fig.vertex(1)
    const lo = lv + "'"
    const ro = rv + "'"
    const hole = slide ? this.glyph('⬭') : ''
    const L = Math.max(hwidth(g, fig.parts(0)), hwidth(g, fig.parts(1)), width(hole) + 6, 6)
    const rev0 = cps[0]![1]
    const fwd1 = cps[1]![0]
    let C0 = Math.max(hwidth(g, rev0), 5)
    let C1 = Math.max(hwidth(g, fwd1), 5)
    const wide = Math.max(hwidth(g, ofig.parts(0)), hwidth(g, ofig.parts(1)), 6)
    const span = () => C0 + 1 + width(lv) + 1 + L + 1 + width(rv) + 1 + C1
    if (span() < wide) {
      const extra = wide - span()
      C0 += fdiv(extra + 1, 2)
      C1 += fdiv(extra, 2)
    }
    const x = width(lo) + 1 + C0 + 1
    const y = x + width(lv) + 1 + L + 1
    const Y = y + width(rv) + 1 + C1 + 1
    const off = x + width(lv) + 1
    const mid = x + width(lv) + 1 + fdiv(L, 2)
    const cv = new Sheet(g)
    cv.arrow(g, 0, width(lo) + 1, ofig.parts(0), Y - 1 - (width(lo) + 1))
    cv.put(1, mid, this.glyph('□'))
    cv.arrow(g, 2, off, fig.parts(0), L)
    cv.put(3, 0, lo)
    cv.arrow(g, 3, width(lo) + 1, rev0, C0)
    cv.put(3, x, lv)
    if (hole) cv.put(3, off + fdiv(L - width(hole), 2), hole)
    cv.put(3, y, rv)
    cv.arrow(g, 3, y + width(rv) + 1, fwd1, C1)
    cv.put(3, Y, ro)
    cv.arrow(g, 4, off, fig.parts(1), L)
    cv.put(5, mid, this.glyph('□'))
    cv.arrow(g, 6, width(lo) + 1, ofig.parts(1), Y - 1 - (width(lo) + 1))
    return { lines: cv.render(), sheet: cv }
  }

  hull (p: Pen, N: number): Cell[] {
    return [...range(N).map(i => p.pos(V(i))), ...p.at.has('+') ? [p.pos('+')] : []]
  }

  // names

  shape (sc: Scene, mark: string | null = null): Drawn {
    const P = sc.base
    let fig = new Figure(sc, P, identity(P.N))
    if (P.N === 1) fig = new Figure(sc, frame(2), new Reading(1, [0, 1, 1]))
    if (P.N <= 2) {
      const [lines, sheet] = this.bigon(fig, '')
      return { lines, fig, sheet }
    }
    const glyph = mark || this.glyph(P.glyph)
    const ps = this.dotted ? this.filler(fig) : null
    const [p, geo] = this.picture(fig, null, { need: width(glyph) + 4 })
    if (ps?.length) dots(p, this.g, this.chords, sidesOf(p, geo, P.N), ps)
    else p.centre(this.hull(p, P.N), glyph)
    return { lines: p.render(), fig, sheet: p }
  }

  view (sc: Scene, digits: number[], paste: [number, PieceSpec[]] | null = null): Drawn {
    const N = sc.base.N
    if (!(digits.length >= 2 && digits.length <= 10)) failIn(sc, 'digits')
    if (paste && paste[0] >= N) failIn(sc, 'edge')
    if (digits.some(d => d >= N)) failIn(sc, 'vertex')
    const r = corners(N, digits) ?? reflected(N, digits)
    if (r === null) return failIn(sc, 'order')
    const fig = new Figure(sc, frame(digits.length), r)
    const name = digits.map(d => sc.sub(d)).join('')
    if (fig.frame.N === 2) {
      if (paste) fail('onto_bigon')
      const [lines, sheet] = this.bigon(fig, name)
      return { lines, fig, sheet }
    }
    const lv = this.plain ? null : fig.levels()
    const ps = lv || !(fig.frame.N === 4 || this.dotted) ? null : this.filler(fig)
    const has = !!ps?.length
    let need = width(name) + 4
    let wl = 0
    if (lv) {
      wl = width(fig.parts(0).length ? vlabel(this.g, fig.parts(0)) : this.g.vrefl)
      need = (lv.length === 2 ? 11 : 8) + 5 + wl - Math.max(...[0, 2].map(e => width(vlabel(this.g, fig.parts(e)))))
    }
    const square = fig.frame.N === 4
    const modes: ([number, number, number] | null)[] = has && square
      ? [[1, 0, 1], [1, 0, 4], [1, 1, 1], [1, 1, 4], [0, 0, 1], [0, 0, 4], [0, 1, 1], [0, 1, 4], null]
      : [null]
    for (const mode of modes) {
      const finish = (p: Pen, geo: Map<number, Geo>): Drawn => {
        if (lv) level(p, this.g, lv, wl)
        else if (has && square && mode) route(p, this.g, fig, ps, !!mode[0], !!mode[1])
        else if (has && !square) dots(p, this.g, this.chords, sidesOf(p, geo, fig.frame.N), ps)
        if (paste) this.onto(fig, p, geo, paste[0], paste[1])
        if (!(lv || (has && (mode || !square)))) p.centre(this.hull(p, fig.frame.N), name)
        return { lines: p.render(), fig, sheet: p }
      }
      try {
        return this.picture(fig, finish, { need, widen: mode ? mode[2] : 4 })
      } catch (e) {
        if (!(e instanceof LabelError) || mode === null) throw e
      }
    }
    throw new DiagramError('unreachable')
  }

  onto (fig: Figure, p: Pen, geo: Map<number, Geo>, k: number, pieces: PieceSpec[]): void {
    const sc = fig.sc
    const F = fig.frame
    const side = range(F.N).find(e => { const es = fig.edges(e); return es.length === 1 && es[0] === k })
    if (side === undefined) {
      const whole = range(F.N).filter(e => fig.edges(e).length === 1).map(e => sc.named(fig.edges(e)[0]!)).filter(x => x)
      failIn(sc, 'side', { k, edge: sc.named(k) ?? 'refl', sides: whole.join(', ') || 'none' })
      return
    }
    const [axis, S, T] = geo.get(side)!
    if (axis === 'bent') failIn(sc, 'side', { k, edge: sc.named(k) ?? 'refl', sides: 'the straight ones' })
    this.chainOn(p, axis, S, T, pieces, sc.base.N, sc, fig.primed(side))
  }

  // glue each piece onto the far side of the one before
  chainOn (p: Pen, axis: string, S: VKey, T: VKey, pieces: PieceSpec[], n: number, sc: Scene, primed: string[]): void {
    pieces.forEach(([y, names], i) => {
      const labels: [string[], string[], string[]] = names === null && i
        ? [['v' + "'".repeat(i)], ['w' + "'".repeat(i)], ['x' + "'".repeat(i)]]
        : this.sidesOf(sc, y, names, primed);
      [S, T] = this.glue(p, axis, S, T, y, n + 2 * i, labels)
    })
  }

  two (sc: Scene, i: number, j: number, name: string): Drawn {
    const N = sc.base.N
    if (Math.max(i, j) >= N) failIn(sc, 'cut')
    const fig = new Figure(sc, frame(2), corners(N, [i, j])!)
    const [lines, sheet] = this.bigon(fig, name)
    return { lines, fig, sheet }
  }

  split (sc: Scene, i: number, j: number): Drawn {
    const P = sc.base
    const n = P.N
    if (Math.max(i, j) >= n || [0, 1, n - 1].includes(mod(j - i, n))) failIn(sc, 'chord')
    const fig = new Figure(sc, P, identity(n))
    const [p] = this.picture(fig)
    const glyph = this.glyph(P.glyph)
    const probe = new Pen(this.g)
    for (const x of [i, j]) probe.vertex(V(x), ...p.pos(V(x)), fig.vertex(x))
    const ends = new Set(probe.canvas.cells.keys())
    try {
      probe.link(V(i), V(j), [glyph + this.g.eq])
    } catch (e) {
      if (!(e instanceof DiagramError)) throw e
      failIn(sc, 'chord_layout', { i, j, style: this.style })
    }
    for (const k of probe.canvas.cells.keys()) if (!ends.has(k) && p.canvas.cells.has(k)) failIn(sc, 'chord_layout', { i, j, style: this.style })
    p.link(V(i), V(j), [glyph + this.g.eq])
    const upper = range(i, (j > i ? j : j + n) + 1)
    const lower = range(j, (i > j ? i : i + n) + 1)
    p.centre(upper.map(x => p.pos(V(mod(x, n)))), glyph + sc.sub(1))
    p.centre(lower.map(x => p.pos(V(mod(x, n)))), glyph + sc.sub(2))
    return { lines: p.render(), fig, sheet: p }
  }

  paste (sc: Scene, k: number, pieces: PieceSpec[]): Drawn {
    const g = this.g
    const P = sc.base
    const [y, names] = pieces[0]!
    if (k >= P.N) failIn(sc, 'edge')
    const fig = new Figure(sc, P, identity(P.N))
    if (P.N === 1) fail('onto_bigon')
    const e = range(P.N).find(x => sc.orig(x) === k)!
    if (P.N === 2) {
      if (y !== '⬭' || pieces.length > 1) fail('onto_bigon')
      const rows = [fig.parts(0), fig.parts(1)]
      rows.splice(e === 0 ? 0 : 2, 0, this.sidesOf(sc, y, names, fig.primed(e))[2])
      const L = Math.max(...rows.map(a => hwidth(g, a)), 6)
      const cv = new Sheet(g)
      const off = width(fig.vertex(0)) + 1
      rows.forEach((a, r) => cv.arrow(g, r, off, a, L))
      cv.put(1, 0, fig.vertex(0))
      cv.put(1, off + L + 1, fig.vertex(1))
      return { lines: cv.render(), fig, sheet: cv }
    }
    const glued = (p: Pen, geo: Map<number, Geo>): Drawn => {
      const hull = range(P.N).map(i => p.pos(V(i)))
      const [axis, S, T] = geo.get(e)!
      if (axis === 'bent') {
        const straight = range(P.N).filter(x => geo.get(x)![0] !== 'bent').map(x => sc.named(sc.orig(x)) ?? 'refl').join(', ')
        failIn(sc, 'bent', { k, edge: sc.named(k) ?? 'refl', straight })
      }
      this.chainOn(p, axis, S, T, pieces, P.N, sc, fig.primed(e))
      p.centre(hull, this.glyph(P.glyph))
      return { lines: p.render(), fig, sheet: p }
    }
    return this.picture(fig, glued, { mark: y === '⬭' || names?.length ? "'" : '' })
  }

  // the source side, target side and far side of a pasted piece
  sidesOf (sc: Scene, y: string, names: Label[] | null, primed: string[]): [string[], string[], string[]] {
    if (names === null) return y === '□' ? [['v'], ['w'], ['x']] : [[], [], primed]
    const count = y === '□' ? 3 : 1
    if (names.length !== count) failIn(sc, 'paste_env', { count, y })
    const out = names.map(l => {
      if (l === null) return []
      let x = l[0]
      const k = LETTERS.indexOf([...x][0]!)
      if (sc.env === null && k >= 0 && k < sc.base.N) x = [...x][0]! + sc.sub(k) + [...x].slice(1).join('')
      return [l[1] ? x : inverse(x, this.g)]
    })
    return y === '□' ? [out[0]!, out[1]!, out[2]!] : [[], [], out[0]!]
  }

  glue (p: Pen, axis: string, S: VKey, T: VKey, y: string, n: number, labels: [string[], string[], string[]]): [VKey, VKey] {
    const g = this.g
    const sub = (i: number) => [...String(i)].map(d => g.digits[Number(d)]).join('')
    const [r0, r1, c0, c1] = p.box()
    const [rS, cS] = p.pos(S)
    const [rT, cT] = p.pos(T)
    const out = axis === 'h' ? (rS < (r0 + r1) / 2 ? 'N' : 'S') : (cS + cT < c0 + c1 ? 'W' : 'E')
    const gv = String.fromCharCode(97 + n) + sub(n)
    const hv = String.fromCharCode(97 + n + 1) + sub(n + 1)
    const [lv, lw, lx] = labels
    let Wc = Math.max(hwidth(g, lv), hwidth(g, lw), 6)
    // a long label beside a vertical shared edge needs room
    let used = 0
    if (axis !== 'h' && cS === cT) {
      const lo = Math.min(rS, rT) + 1
      const hi = Math.max(rS, rT)
      const cols: number[] = []
      for (const kk of p.canvas.cells.keys()) {
        const r = Math.floor(kk / (1 << 15)) - (1 << 14)
        const c = (kk % (1 << 15)) - (1 << 14)
        if (r >= lo && r < hi) cols.push(c)
      }
      if (out === 'E') used = Math.max(cS, ...cols.filter(c => c > cS + 1)) - cS
      else used = cS - Math.min(cS, ...cols.filter(c => c < cS - 1))
      if (used) Wc = Math.max(Wc, used + 8)
    }
    const steps: Record<string, Cell> = {
      N: [-4, 0],
      S: [4, 0],
      E: [0, width(p.lab(S)) + 1 + Wc + 1],
      W: [0, -(1 + Wc + 1 + width(gv))]
    }
    const [dr, dc] = steps[out]!
    p.vertex(gv, rS + dr, cS + dc)
    p.vertex(hv, rT + dr, cT + dc)
    if (out === 'N' || out === 'E') p.link(S, gv, lv).link(T, hv, lw)
    else p.link(gv, S, lv).link(hv, T, lw)
    p.link(gv, hv, lx)
    const shift = out === 'E' ? used : -used
    const pts: Cell[] = [...[p.pos(S), p.pos(T)].map(([r, c]) => [r, c + shift] as const), p.pos(gv), p.pos(hv)]
    p.centre(pts, this.glyph(y))
    return [gv, hv]
  }
}
