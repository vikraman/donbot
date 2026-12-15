// sparse grid of character cells

import { charWidth, width } from '../text/width.ts'

export type Cell = readonly [number, number]

const OFF = 1 << 14
const SPAN = 1 << 15

export const key = (r: number, c: number): number => (r + OFF) * SPAN + (c + OFF)
export const unkey = (k: number): Cell => [Math.floor(k / SPAN) - OFF, (k % SPAN) - OFF]

// box-drawing sides
export const N = 1
export const E = 2
export const S = 4
export const W = 8
export const RISE = 16
export const FALL = 32

export interface LineGlyphs {
  // indexed by the N|E|S|W mask
  box: readonly string[]
  rise: string
  fall: string
  cross: string
}

const box = (h: string, v: string, corners: string): string[] => {
  const [ne, nw, se, sw, t, ...rest] = [...corners]
  const [tn, ts, te, tw] = rest
  const out: string[] = []
  for (let m = 0; m < 16; m++) {
    const n = m & N, e = m & E, s = m & S, w = m & W
    const horiz = e || w
    const vert = n || s
    if (!horiz && !vert) out.push(v)
    else if (!horiz) out.push(v)
    else if (!vert) out.push(h)
    else if (n && s && e && w) out.push(t!)
    else if (n && s) out.push(e ? te! : tw!)
    else if (e && w) out.push(n ? tn! : ts!)
    else if (n) out.push(e ? ne! : nw!)
    else out.push(e ? se! : sw!)
  }
  return out
}

export const UNICODE_LINES: LineGlyphs = { box: box('─', '│', '└┘┌┐┼┴┬├┤'), rise: '/', fall: '\\', cross: 'X' }
export const ASCII_LINES: LineGlyphs = { box: box('-', '|', '+++++++++'), rise: '/', fall: '\\', cross: 'X' }

export class Canvas {
  cells = new Map<number, string>()
  // line sides per cell, for joins
  masks = new Map<number, number>()
  strict = false
  clash: (s: string) => never = s => { throw new Error(`no room for ${s}`) }

  has (r: number, c: number): boolean {
    return this.cells.has(key(r, c))
  }

  get (r: number, c: number): string | undefined {
    return this.cells.get(key(r, c))
  }

  put (r: number, c: number, s: string): this {
    if (this.strict && !this.free(r, c, s)) this.clash(s)
    let col = c
    for (const ch of s) {
      const w = Math.max(charWidth(ch), 1)
      this.cells.set(key(r, col), ch)
      this.masks.delete(key(r, col))
      for (let k = 1; k < w; k++) {
        this.cells.set(key(r, col + k), '')
        this.masks.delete(key(r, col + k))
      }
      col += w
    }
    return this
  }

  // a line cell, joined with lines already there
  line (r: number, c: number, side: number, g: LineGlyphs): void {
    const k = key(r, c)
    const old = this.masks.get(k) ?? 0
    let mask = side
    if (side < RISE && old && old < RISE) mask = old | side
    else if (side >= RISE && old >= RISE && old !== side) mask = RISE | FALL
    this.masks.set(k, mask)
    this.cells.set(k, mask === (RISE | FALL) ? g.cross : mask === RISE ? g.rise : mask === FALL ? g.fall : g.box[mask]!)
  }

  erase (r: number, c: number): void {
    this.cells.delete(key(r, c))
    this.masks.delete(key(r, c))
  }

  free (r: number, c: number, s: string): boolean {
    const w = width(s)
    for (let k = 0; k < w; k++) if (this.cells.has(key(r, c + k))) return false
    return true
  }

  box (): [number, number, number, number] {
    let r0 = Infinity, r1 = -Infinity, c0 = Infinity, c1 = -Infinity
    for (const k of this.cells.keys()) {
      const [r, c] = unkey(k)
      if (r < r0) r0 = r
      if (r > r1) r1 = r
      if (c < c0) c0 = c
      if (c > c1) c1 = c
    }
    return [r0, r1, c0, c1]
  }

  get empty (): boolean {
    return this.cells.size === 0
  }

  // nearest free spot to the centroid, with a column of margin
  centre (points: readonly Cell[], s: string): void {
    const at = this.spot(points, s)
    if (at) this.put(at[0], at[1], s)
  }

  spot (points: readonly Cell[], s: string): Cell | null {
    const r0 = points.reduce((a, p) => a + p[0], 0) / points.length
    const c0 = points.reduce((a, p) => a + p[1], 0) / points.length - (width(s) - 1) / 2
    const spots: { r: number, c: number, d: number }[] = []
    for (const dr of [0, 1, -1]) {
      for (let dc = -8; dc <= 8; dc++) {
        const r = Math.floor(r0 + 0.5) + dr
        const c = Math.floor(c0 + 0.5) + dc
        spots.push({ r, c, d: Math.abs(r - r0) * 10 + Math.abs(c - c0) })
      }
    }
    spots.sort((a, b) => a.d - b.d || a.r - b.r || a.c - b.c)
    for (const { r, c } of spots) {
      if (this.free(r, c - 2, `  ${s}  `)) return [r, c]
    }
    return null
  }

  render (): string[] {
    if (this.empty) return []
    const [r0, r1, c0, c1] = this.box()
    const rows: string[] = []
    for (let r = r0; r <= r1; r++) {
      let line = ''
      for (let c = c0; c <= c1; c++) line += this.cells.get(key(r, c)) ?? ' '
      rows.push(line.trimEnd())
    }
    return rows
  }
}
