// thin fillers: level lines, routed lines and dots

import { key, type Cell } from '../turtle/canvas.ts'
import { width } from '../text/width.ts'
import { fail, fdiv, harrow, mod, pyRound, type Glyphs } from './labels.ts'
import type { Figure, Port } from './model.ts'
import type { Geo, Pen, Sheet, VKey } from './pen.ts'

type Pt = readonly [number, number]

// point at fraction t of a polyline, rows count double
export const along = (pts: readonly Pt[], t: number): [number, number] => {
  const segs: [Pt, Pt][] = []
  for (let i = 0; i + 1 < pts.length; i++) segs.push([pts[i]!, pts[i + 1]!])
  const lens = segs.map(([a, b]) => Math.hypot(2 * (b[0] - a[0]), b[1] - a[1]))
  let d = t * lens.reduce((x, y) => x + y, 0)
  for (let i = 0; i < segs.length; i++) {
    const [a, b] = segs[i]!
    const l = lens[i]!
    if (d <= l && l) return [a[0] + (b[0] - a[0]) * d / l, a[1] + (b[1] - a[1]) * d / l]
    d -= l
  }
  const last = pts.at(-1)!
  return [last[0], last[1]]
}

// a run of horizontal line cells
const hrun = (p: Pen, g: Glyphs, r: number, c: number, n: number): void => {
  if (n <= 0) return
  p.check(r, c, g.h.repeat(n))
  for (let k = 0; k < n; k++) p.t.plot(r, c + k, 'h')
}

// level lines of the thin filler inside a square view
export const level = (p: Pen, g: Glyphs, pairs: readonly (readonly [number, number])[], wl: number): void => {
  const [bot, cl] = p.pos('0')
  const [top] = p.pos('1')
  const [, cr] = p.pos('2')
  const x0 = cl + wl + 2
  const x1 = cr - 3
  const n = bot - top - 1
  const span = x1 - x0
  for (const [a, b] of pairs) {
    if (a === 0 && b === 2) {
      for (let r = top + 1; r < bot; r++) hrun(p, g, r, x0, span + 1)
    } else if (a === 1 && b === 3) {
      const k = Math.min(n, fdiv(span, 3) + 1)
      for (let i = 0; i < k; i++) {
        for (let r = top + 1; r < bot; r++) p.bar(r, x0 + fdiv(span - 3 * (k - 1), 2) + 3 * i, 'v', g.v)
      }
    } else {
      const c = a === 0 && b === 3 ? 3 : a
      const left = c === 0 || c === 3
      const low = c === 2 || c === 3
      const k = pairs.length === 1 ? Math.min(n, fdiv(span + 1, 3)) : Math.min(fdiv(n + 1, 2), fdiv(span + 1, 6))
      for (let i = 0; i < k; i++) {
        const r = low ? bot - 1 - i : top + 1 + i
        const x = left ? x0 + 1 + 3 * i : x1 - 1 - 3 * i
        hrun(p, g, r, left ? x0 : x + 1, left ? x - x0 : x1 - x)
        p.put(r, x, [...g.turns][c]!)
        if (low) for (let y = r + 1; y < bot; y++) p.bar(y, x, 'v', g.v)
        else for (let y = top + 1; y < r; y++) p.bar(y, x, 'v', g.v)
      }
    }
  }
}

// python tuple order
const cmpPt = (a: Cell, b: Cell): number => a[0] - b[0] || a[1] - b[1]

const cmpCells = (a: readonly Cell[], b: readonly Cell[]): number => {
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i++) {
    const c = cmpPt(a[i]!, b[i]!)
    if (c) return c
  }
  return a.length - b.length
}

type Entry = [number, Cell, Cell, Cell[]]

const cmpEntry = (a: Entry, b: Entry): number =>
  a[0] - b[0] || cmpPt(a[1], b[1]) || cmpPt(a[2], b[2]) || cmpCells(a[3], b[3])

class Heap {
  xs: Entry[] = []

  push (x: Entry): void {
    const xs = this.xs
    xs.push(x)
    let i = xs.length - 1
    while (i > 0) {
      const up = (i - 1) >> 1
      if (cmpEntry(xs[i]!, xs[up]!) >= 0) break
      ;[xs[i], xs[up]] = [xs[up]!, xs[i]!]
      i = up
    }
  }

  pop (): Entry | undefined {
    const xs = this.xs
    const top = xs[0]
    const last = xs.pop()
    if (!xs.length || !last) return top
    xs[0] = last
    let i = 0
    while (true) {
      const l = 2 * i + 1
      const r = l + 1
      let m = i
      if (l < xs.length && cmpEntry(xs[l]!, xs[m]!) < 0) m = l
      if (r < xs.length && cmpEntry(xs[r]!, xs[m]!) < 0) m = r
      if (m === i) break
      ;[xs[i], xs[m]] = [xs[m]!, xs[i]!]
      i = m
    }
    return top
  }

  get size (): number {
    return this.xs.length
  }
}

const step = (u: Cell, d: Cell): Cell => [u[0] + d[0], u[1] + d[1]]
const same = (a: Cell, b: Cell): boolean => a[0] === b[0] && a[1] === b[1]

type End = readonly [Cell, Cell, number]

interface Found { cells: Cell[], du: Cell, dv: Cell }

// fewest bends between two ports
const path = (free: ReadonlySet<number>, room: ReadonlySet<number>, src: readonly End[], dst: readonly End[], bend: number): Found | null => {
  const has = (s: ReadonlySet<number>, c: Cell) => s.has(key(c[0], c[1]))
  const lane = new Set<number>()
  for (const [u, d] of [...src, ...dst]) {
    if (d[0] === 0) for (const c of [u, step(u, d)]) lane.add(key(c[0], c[1]))
  }
  const goal = new Map<number, [Cell, number]>()
  for (const [v, d, w] of dst) {
    if (has(free, v) && has(free, step(v, d))) goal.set(key(v[0], v[1]), [[-d[0], -d[1]], w])
  }
  const heap = new Heap()
  for (const [u, d, w] of src) {
    if (has(free, u) && has(free, step(u, d))) heap.push([w + 1, step(u, d), d, [u, step(u, d)]])
  }
  const seen = new Set<string>()
  const DIRS: Cell[] = [[0, 1], [1, 0], [0, -1], [-1, 0]]
  while (heap.size) {
    const [cost, at, d, cells] = heap.pop()!
    const g = goal.get(key(at[0], at[1]))
    if (g && cells.length > 2) {
      if (same(d, g[0])) return { cells: [...cells], du: [cells[1]![0] - cells[0]![0], cells[1]![1] - cells[0]![1]], dv: [-d[0], -d[1]] }
      continue
    }
    const sk = `${key(at[0], at[1])},${d[0]},${d[1]}`
    if (seen.has(sk)) continue
    seen.add(sk)
    for (const e of DIRS) {
      const nxt = step(at, e)
      const hug = [-1, 1].some(s => !room.has(key(nxt[0] + e[1] * s, nxt[1] + e[0] * s)))
      const gn = goal.get(key(nxt[0], nxt[1]))
      const land = gn && same(e, gn[0]) ? gn[1] : 0
      const close = cells.slice(0, -2).some(q => Math.abs(nxt[0] - q[0]) < 2 && Math.abs(nxt[1] - q[1]) < 2)
      const back = e[0] === -d[0] && e[1] === -d[1]
      if (!back && has(free, nxt) && !close && (e[0] === 0 || !has(lane, nxt))) {
        heap.push([cost + 1 + bend * (same(e, d) ? 0 : 1) + 4 * (hug ? 1 : 0) + land, nxt, e, [...cells, nxt]])
      }
    }
  }
  return null
}

const TURNS: readonly (readonly [Cell, Cell])[] = [[[-1, 0], [0, -1]], [[-1, 0], [0, 1]], [[1, 0], [0, 1]], [[1, 0], [0, -1]]]

// draws a routed path, counting bends
export const trace = (p: Pen | null, g: Glyphs, cells: readonly Cell[], du: Cell, dv: Cell): number => {
  const cs: Cell[] = [[cells[0]![0] - du[0], cells[0]![1] - du[1]], ...cells, [cells.at(-1)![0] - dv[0], cells.at(-1)![1] - dv[1]]]
  const turns = [...g.turns]
  let bends = 0
  for (let i = 0; i + 2 < cs.length; i++) {
    const a = cs[i]!
    const [r, c] = cs[i + 1]!
    const b = cs[i + 2]!
    const x: Cell = [a[0] - r, a[1] - c]
    const y: Cell = [b[0] - r, b[1] - c]
    const is = (u: Cell, v: Cell) => (same(x, u) && same(y, v)) || (same(x, v) && same(y, u))
    let ch: string
    let dir: 'h' | 'v' | null = null
    if (is([-1, 0], [1, 0])) {
      ch = g.v
      dir = 'v'
    } else if (is([0, 1], [0, -1])) {
      ch = g.h
      dir = 'h'
    } else {
      const t = TURNS.findIndex(([u, v]) => is(u, v))
      if (t < 0) throw new Error('trace: bad path')
      ch = turns[t]!
    }
    if (g.turns.includes(ch)) bends++
    if (p) {
      if (dir) p.bar(r, c, dir, ch)
      else p.put(r, c, ch)
    }
  }
  return bends
}

// python str.find on code points
const pyFind = (s: readonly string[], sub: readonly string[], start: number): number => {
  let i = start < 0 ? Math.max(start + s.length, 0) : start
  for (; i + sub.length <= s.length; i++) {
    let ok = true
    for (let k = 0; k < sub.length; k++) {
      if (s[i + k] !== sub[k]) {
        ok = false
        break
      }
    }
    if (ok) return i
  }
  return -1
}

// columns of the edge labels on a horizontal side
export const spots = (p: Pen, g: Glyphs, a: VKey, b: VKey, parts: readonly string[]): number[] => {
  const c0 = p.pos(a)[1] + width(p.lab(a)) + 1
  const s = [...harrow(g, parts, p.pos(b)[1] - 1 - c0)]
  let i = 0
  const out: number[] = []
  parts.forEach((part, k) => {
    const piece = [...(k % 2 === 0 ? part : `(${part})`)]
    i = pyFind(s, piece, i)
    if (k % 2 === 0) {
      const head = i < 0 ? s.slice(0, Math.max(s.length + i, 0)) : s.slice(0, i)
      out.push(c0 + width(head.join('')) + fdiv(width(piece.join('')), 2))
    }
    i += piece.length
  })
  return out
}

// frame sides as polylines from corner e to corner e + 1
export const sides = (p: Pen, geo: ReadonlyMap<number, Geo>, N: number): [number, number][][] => {
  const mid = (k: VKey): [number, number] => [p.pos(k)[0], p.pos(k)[1] + (width(p.lab(k)) - 1) / 2]
  const out: [number, number][][] = []
  for (let e = 0; e < N; e++) {
    out.push([mid(String(e)), ...geo.get(e)?.[0] === 'bent' ? [mid('+')] : [], mid(String(mod(e + 1, N)))])
  }
  return out
}

// dotted level lines between matched edges, in free cells only
export const dots = (cv: Sheet, g: Glyphs, chords: number, sides: readonly (readonly (readonly [number, number])[])[], ports: readonly (readonly [Port, Port])[]): void => {
  const frame = new Set(cv.canvas.cells.keys())
  for (const [[, e, j, m], [, f, k, n]] of ports) {
    for (let i = 0; i < chords; i++) {
      const s = (i + 1) / (chords + 1)
      const [r0, c0] = along(sides[e]!, (j + s) / m)
      const [r1, c1] = along(sides[f]!, (k + 1 - s) / n)
      const steps = Math.ceil(Math.hypot(2 * (r1 - r0), c1 - c0) / 2)
      for (let t = 1; t < steps; t++) {
        const r = Math.floor(r0 + (r1 - r0) * t / steps + 0.5)
        const c = Math.floor(c0 + (c1 - c0) * t / steps + 0.5)
        if (![-1, 0, 1].some(d => frame.has(key(r, c + d))) && !cv.has(r, c)) cv.put(r, c, g.fill)
      }
    }
  }
}

// one routed level line per pair, for composite sides
export const route = (p: Pen, g: Glyphs, fig: Figure, ports: readonly (readonly [Port, Port])[], strict: boolean, tight: boolean): void => {
  const N = fig.sc.base.N
  const [bot, cl] = p.pos('0')
  const [top] = p.pos('1')
  const [, cr] = p.pos('2')
  const room = new Set<number>()
  for (let r = top + 1; r < bot; r++) for (let c = cl + 3; c < cr - 2; c++) room.add(key(r, c))
  const free = new Set<number>()
  for (let r = top + 1; r < bot; r++) {
    for (let c = cl + 1; c < cr; c++) {
      if (![-2, -1, 0, 1, 2].some(d => p.has(r, c + d))) free.add(key(r, c))
    }
  }
  const spotsOf = new Map<number, number[]>([
    [1, spots(p, g, '1', '2', fig.parts(1))],
    [3, spots(p, g, '0', '3', fig.parts(3))]
  ])
  const mid = fdiv(top + bot, 2)
  const rows = new Map<number, number[]>()
  for (let r = top + 1; r < bot; r++) {
    const cs: number[] = []
    for (let c = cl + 1; c < cr; c++) if (free.has(key(r, c))) cs.push(c)
    if (cs.length > 4) rows.set(r, cs)
  }
  const edge = new Set<number>()
  for (const [r, cs] of rows) for (const c of [...cs.slice(0, 2), ...cs.slice(-2)]) edge.add(key(r, c))
  // (side, index) to row
  const fixed = new Map<string, [number, number, number]>()

  // candidate port cells, in side order
  const ends = (port: Port, far: number | null = null): End[] => {
    const [, e, j, m] = port
    if (e % 2) {
      const c = e === 1 ? spotsOf.get(1)![j]! : spotsOf.get(3)![m - 1 - j]!
      return e === 1 ? [[[top + 1, c], [1, 0], 0]] : [[[bot - 1, c], [-1, 0], 0]]
    }
    const k = e === 0 ? j : m - 1 - j
    let lo: [number, number] = [-1, bot + 1]
    let hi: [number, number] = [m, top - 1]
    let anyLo = false
    let anyHi = false
    for (const [s, i, r] of fixed.values()) {
      if (s !== e) continue
      if (i < k && (!anyLo || i > lo[0] || (i === lo[0] && r > lo[1]))) {
        lo = [i, r]
        anyLo = true
      }
      if (i > k && (!anyHi || i < hi[0] || (i === hi[0] && r < hi[1]))) {
        hi = [i, r]
        anyHi = true
      }
    }
    const [i1, r1] = lo
    const [i2, r2] = hi
    let pref = m === 1 ? mid : bot - pyRound((k + 1) * (bot - top) / (m + 1))
    const from = r2 + 2 * (i2 - k)
    const to = r1 - 2 * (k - i1) + 1
    if (tight && (far === 1 || far === 3) && to > from) pref = far === 1 ? from : to - 1
    const w = (r: number) => 2 * Math.abs(r - pref) + 8 * (r === mid && m > 1 ? 1 : 0)
    const out: End[] = []
    if (e === 0) for (let r = from; r < to; r++) if (rows.has(r)) out.push([[r, rows.get(r)![0]!], [0, 1], w(r)])
    if (e === 2) for (let r = from; r < to; r++) if (rows.has(r)) out.push([[r, rows.get(r)!.at(-1)!], [0, -1], w(r)])
    return out
  }

  const near = (cs: readonly Cell[]): Set<number> => {
    const out = new Set<number>()
    for (const [r, c] of cs) for (const i of [-1, 0, 1]) for (const k of [-1, 0, 1]) out.add(key(r + i, c + k))
    return out
  }
  const pk = (a: Port) => a.join(',')
  const stubs = new Map<string, Set<number>>()
  for (const pr of ports) {
    for (const a of pr) {
      if (!(a[1] % 2)) continue
      for (const [u, d] of ends(a)) stubs.set(pk(a), near([u, step(u, d)]))
    }
  }
  const used = new Set<number>()
  const order = [...ports].sort((x, y) => {
    const kx = Math.min(mod(x[1][0] - x[0][0], N), mod(x[0][0] - x[1][0], N))
    const ky = Math.min(mod(y[1][0] - y[0][0], N), mod(y[0][0] - y[1][0], N))
    return kx - ky
  })
  for (const [a, b] of order) {
    const src = ends(a, b[1])
    const dst = ends(b, a[1])
    const own = new Set<number>()
    for (const [u, d] of [...src, ...dst]) for (const c of [u, step(u, d)]) own.add(key(c[0], c[1]))
    const block = new Set(used)
    for (const [k, s] of stubs) if (k !== pk(a) && k !== pk(b)) for (const x of s) block.add(x)
    const allowed = new Set<number>()
    for (const x of free) if (!block.has(x) && !edge.has(x)) allowed.add(x)
    for (const x of own) if (!block.has(x)) allowed.add(x)
    const found = path(allowed, room, src, dst, strict ? 60 : 6)
    if (!found) return fail('label', { label: 'level lines', width: 0 })
    const { cells, du, dv } = found
    const k = [a, b].map(x => x[1] === 0 ? x[2] : x[3] - 1 - x[2]) as [number, number]
    const dr = cells.at(-1)![0] - cells[0]![0]
    if (a[1] === b[1] && a[1] % 2 === 0 && ((k[0] - k[1]) * dr <= 0 || Math.abs(dr) < 2)) fail('label', { label: 'level lines', width: 0 })
    if (strict && trace(null, g, cells, du, dv) > (mod(a[1] - b[1], 2) ? 1 : 2)) fail('label', { label: 'level lines', width: 0 })
    for (const x of near(cells)) used.add(x)
    stubs.delete(pk(a))
    stubs.delete(pk(b))
    const firstLast = [cells[0]!, cells.at(-1)!]
    ;[a, b].forEach((x, n) => {
      if (x[1] % 2 === 0) fixed.set(`${x[1]},${k[n]!}`, [x[1], k[n]!, firstLast[n]![0]])
    })
    trace(p, g, cells, du, dv)
  }
}
