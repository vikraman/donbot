// named vertices and edges, drawn by a turtle

import { Turtle, type Dir } from '../turtle/turtle.ts'
import type { Canvas, Cell } from '../turtle/canvas.ts'
import { width } from '../text/width.ts'
import { chars, fail, fdiv, glyphs, harrow, harrowFit, hid, LabelError, long, split2, stack, vlabel, type Glyphs } from './labels.ts'

// vertex keys: corner numbers, '+', pasted names, new:k
export type VKey = string

// how an edge was laid out
export type Geo = readonly ['bent' | 'h' | 'v' | 'd', VKey, VKey]

// headings for arrow heads
const UP = 0
const RIGHT = 90
const NE = 45
const SE = 135
const SW = 225
const NW = 315

// a canvas with turtle drawing
export class Sheet {
  t = new Turtle()
  strict = false

  constructor (g: Glyphs) {
    this.t.joins = false
    if (g.ascii) this.t.useAscii()
    this.t.canvas.clash = s => fail('label', { label: s, width: 0 })
  }

  get canvas (): Canvas {
    return this.t.canvas
  }

  has (r: number, c: number): boolean {
    return this.t.canvas.has(r, c)
  }

  free (r: number, c: number, s: string): boolean {
    return this.t.canvas.free(r, c, s)
  }

  box (): [number, number, number, number] {
    return this.t.canvas.box()
  }

  check (r: number, c: number, s: string): void {
    if (this.strict && !this.free(r, c, s)) fail('label', { label: s, width: 0 })
  }

  put (r: number, c: number, s: string): void {
    this.check(r, c, s)
    this.t.write(r, c, s)
  }

  // one line cell
  bar (r: number, c: number, dir: Dir, ch: string): void {
    this.check(r, c, ch)
    this.t.plot(r, c, dir)
  }

  head (r: number, c: number, heading: number, ch: string): void {
    this.check(r, c, ch)
    this.t.head(r, c, heading)
  }

  // a horizontal arrow of W columns
  arrow (g: Glyphs, r: number, c0: number, parts: readonly string[], W: number): void {
    const s = harrow(g, parts, W)
    this.check(r, c0, s)
    if (!parts.length) {
      this.t.setPen('double')
      for (let c = c0; c < c0 + W; c++) this.t.plot(r, c, 'h')
      this.t.setPen('line')
      return
    }
    for (let c = c0; c < c0 + W - 1; c++) this.t.plot(r, c, 'h')
    this.t.head(r, c0 + W - 1, RIGHT)
    const { dashes, pad } = harrowFit(g, parts, W)
    let off = fdiv(pad, 2) + dashes
    parts.forEach((p, i) => {
      const text = i % 2 === 0 ? p : hid(g, p)
      this.t.write(r, c0 + off, text)
      off += width(text) + dashes
    })
  }

  centre (points: readonly Cell[], s: string): void {
    const spot = this.t.canvas.spot(points, s)
    if (spot) this.put(spot[0], spot[1], s)
  }

  render (): string[] {
    return this.t.canvas.render()
  }
}

export class Pen extends Sheet {
  g: Glyphs
  wrap: number
  at = new Map<VKey, Cell>()
  label = new Map<VKey, string>()
  inside = false
  stagger = false
  vtext = false
  segs: [VKey, VKey, number, boolean][] = []

  constructor (g: Glyphs, strict = false, wrap = 0) {
    super(g)
    this.g = g
    this.strict = strict
    this.wrap = wrap
  }

  pos (k: VKey): Cell {
    return this.at.get(k)!
  }

  lab (k: VKey): string {
    return this.label.get(k)!
  }

  vertex (k: VKey, r: number, c: number, label?: string): this {
    const old = this.at.get(k)
    if (old && (old[0] !== r || old[1] !== c)) fail('placed', { v: this.label.get(k), new: `(${r}, ${c})`, old: `(${old[0]}, ${old[1]})` })
    if (!old) {
      const l = label ?? k
      this.put(r, c, l)
      this.at.set(k, [r, c])
      this.label.set(k, l)
    }
    return this
  }

  // side labels keep clear on the left
  tag (r: number, c: number, s: string): void {
    if (this.strict && !this.free(r, c - 3, `   ${s} `)) fail('label', { label: s, width: 0 })
    this.put(r, c, s)
  }

  // wrap: two rows for a long label
  link (a: VKey, b: VKey, parts: readonly string[] | null, { head = true, outer = null, wrap = false }: { head?: boolean, outer?: VKey | null, wrap?: boolean } = {}): this {
    const [ra, ca] = this.pos(a)
    const [rb, cb] = this.pos(b)
    const g = this.g
    if (ra === rb) {
      if (cb < ca) fail('horizontal')
      const c0 = ca + width(this.lab(a)) + 1
      const W = cb - 1 - c0
      try {
        this.arrow(g, ra, c0, parts ?? [], W)
      } catch (e) {
        if (!(e instanceof LabelError)) throw e
        if (!(wrap && parts?.length && vlabel(g, parts).includes(' '))) throw e
        const lines = split2(vlabel(g, parts))
        if (Math.max(...lines.map(width)) > W - 2) throw e
        this.check(ra, c0, g.h.repeat(W))
        for (let c = c0; c < c0 + W - 1; c++) this.t.plot(ra, c, 'h')
        this.t.head(ra, c0 + W - 1, RIGHT)
        lines.forEach((s, i) => {
          const r = i === 0 ? ra - 1 : ra + 1
          const c = c0 + fdiv(W - width(s), 2)
          if (this.strict && !this.free(r, c - 1, ` ${s} `)) fail('label', { label: s, width: W })
          this.put(r, c, s)
        })
      }
    } else if (ca === cb) {
      this.column(ca, Math.min(ra, rb), Math.max(ra, rb), parts, rb < ra, head)
    } else {
      this.diagonal(a, b, parts, outer)
    }
    return this
  }

  // stagger: left labels above the middle, right ones below
  column (c: number, top: number, bot: number, parts: readonly string[] | null, pointsUp: boolean, head = true): void {
    const g = this.g
    const mid = fdiv(top + bot, 2)
    let rows = new Map<number, string>()
    let before = false
    if (parts && long(parts)) {
      const lines = stack(g, parts, this.wrap)
      const left = c === Math.min(...[...this.at.values()].map(([, cc]) => cc))
      const k = lines.length
      before = left !== this.inside
      const pad = this.inside && this.stagger ? 1 : 0
      const r0 = pad ? (left ? mid - k : mid + 1) : mid - fdiv(k - 1, 2)
      if (r0 <= top + pad || r0 + k > bot - pad) fail('label', { label: lines[0], width: 0 })
      rows = new Map(lines.map((l, i) => [r0 + i, l]))
    }
    const spelt = this.spell(parts, top + 2, bot - 2, mid)
    const headUp = (y: number) => head && pointsUp && y === top + 1
    const headDown = (y: number) => head && !pointsUp && y === bot - 1
    for (let y = top + 1; y < bot; y++) {
      if (parts !== null && parts.length === 0) {
        if (chars(g.vrefl).length > 1) this.tag(y, c, g.vrefl)
        else {
          this.check(y, c, g.vrefl)
          this.t.setPen('double')
          this.t.plot(y, c, 'v')
          this.t.setPen('line')
        }
        continue
      }
      let text: string | null = null
      if (spelt.has(y)) text = spelt.get(y)!
      else if (rows.has(y)) {
        const lab = rows.get(y)!
        this.tag(y, before ? c - 1 - width(lab) : c + 2, lab)
      } else if (parts !== null && y === mid && !long(parts) && !spelt.size) text = vlabel(g, parts)
      if (text !== null) {
        if (chars(text).length > 1) this.tag(y, c, text)
        else this.put(y, c, text)
      } else if (headUp(y)) this.head(y, c, UP, g.up)
      else if (headDown(y)) this.head(y, c, 180, g.down)
      else this.bar(y, c, 'v', g.v)
    }
  }

  // outer: the end the label sits by
  diagonal (a: VKey, b: VKey, parts: readonly string[] | null, outer: VKey | null = null): void {
    const g = this.g
    const [L, R] = [a, b].sort((u, v) => this.pos(u)[1] - this.pos(v)[1]) as [VKey, VKey]
    const [rL, cL] = this.pos(L)
    const [rR, cR] = this.pos(R)
    const n = Math.abs(rL - rR)
    const wL = width(this.lab(L))
    if (cR !== cL + wL + n - 1) fail('diagonal')
    const rising = rR < rL
    const spelt = outer === null || n < 4 ? this.spell(parts, 2, n - 2, fdiv(n, 2), rising) : new Map<number, string>()
    const drawn = parts === null || parts.length > 0
    for (let k = 1; k < n; k++) {
      const r = rising ? rL - k : rL + k
      const c = cL + wL + k - 1
      if (parts?.length && outer !== null && n >= 4 && k === (outer === L ? 2 : n - 2)) {
        const lab = vlabel(g, parts)
        const c0 = outer === L ? c : c - width(lab) + 1
        if (this.strict && !this.free(r, c0 - 1, ` ${lab} `)) fail('label', { label: lab, width: 0 })
        this.put(r, c0, lab)
        continue
      }
      let text: string | null = null
      if (parts?.length && k === fdiv(n, 2) && (outer === null || n < 4) && !spelt.size) text = vlabel(g, parts)
      if (spelt.has(k)) text = spelt.get(k)!
      if (text !== null) {
        if (chars(text).length > 1) this.tag(r, c, text)
        else this.put(r, c, text)
      } else if (b === R && k === n - 1 && drawn) this.head(r, c, rising ? NE : SE, rising ? g.ne : g.se)
      else if (b === L && k === 1 && drawn) this.head(r, c, rising ? SW : NW, rising ? g.sw : g.nw)
      else this.bar(r, c, rising ? 'rise' : 'fall', rising ? g.rise : g.fall)
    }
  }

  // vtext: a short label one glyph per step
  spell (parts: readonly string[] | null, lo: number, hi: number, mid: number, rev = false): Map<number, string> {
    if (!(this.vtext && parts?.length) || long(parts)) return new Map()
    let gs = glyphs(vlabel(this.g, parts))
    if (!gs || gs.length < 2) return new Map()
    if (rev) gs = [...gs].reverse()
    const k0 = mid - fdiv(gs.length - 1, 2)
    if (k0 < lo || k0 + gs.length - 1 > hi) fail('label', { label: vlabel(this.g, parts), width: 0 })
    return new Map(gs.map((x, i) => [k0 + i, x]))
  }
}
