// character grid pictures as svg, drawn cell by cell

import { Canvas, E, FALL, key, N, RISE, S, unkey, W } from './canvas.ts'
import { charWidth } from '../text/width.ts'
import type { Turtle } from './turtle.ts'

// cell size in px, about a monospace glyph
const CW = 10
const CH = 20
const FONT = 16
// drawn size over viewbox size
const SCALE = 2
const DOUBLE = new Set('═║╔╗╚╝╠╣╦╩╬=H#')

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const f = (x: number): string => String(Number(x.toFixed(2)))

export class Grid {
  canvas = new Canvas()
  // arrow heads by cell key, as turtle headings
  heads = new Map<number, number>()

  // a turtle's cells, top left at 0 0
  static of (t: Turtle): Grid {
    const g = new Grid()
    if (t.canvas.empty) return g
    const [r0, , c0] = t.canvas.box()
    for (const [k, ch] of t.canvas.cells) {
      const [r, c] = unkey(k)
      const m = t.canvas.masks.get(k)
      g.canvas.cells.set(key(r - r0, c - c0), ch)
      if (m) g.canvas.masks.set(key(r - r0, c - c0), m)
    }
    for (const op of t.ops) {
      if (op.kind !== 'head') continue
      const r = -Math.round(op.y)
      const c = Math.round(op.x)
      // only heads nothing wrote over
      if (t.canvas.get(r, c) === t.headGlyph(op.heading)) g.heads.set(key(r - r0, c - c0), op.heading)
    }
    return g
  }

  // plain text lines
  static text (lines: readonly string[]): Grid {
    const g = new Grid()
    lines.forEach((l, r) => g.canvas.put(r, 0, l))
    return g
  }

  get rows (): number {
    return this.canvas.empty ? 0 : this.canvas.box()[1] + 1
  }

  get cols (): number {
    return this.canvas.empty ? 0 : this.canvas.box()[3] + 1
  }

  paste (g: Grid, r: number, c: number): this {
    for (const [k, ch] of g.canvas.cells) {
      const [r1, c1] = unkey(k)
      const k2 = key(r + r1, c + c1)
      this.canvas.cells.set(k2, ch)
      const m = g.canvas.masks.get(k)
      if (m) this.canvas.masks.set(k2, m)
      const h = g.heads.get(k)
      if (h !== undefined) this.heads.set(k2, h)
    }
    return this
  }

  // grids in a row, tops aligned
  static row (gs: readonly Grid[], gap: number, tops: readonly number[] = []): Grid {
    const out = new Grid()
    let c = 0
    gs.forEach((g, i) => {
      out.paste(g, tops[i] ?? 0, c)
      c += g.cols + gap
    })
    return out
  }

  // grids in a column
  static column (gs: readonly Grid[], gap: number): Grid {
    const out = new Grid()
    let r = 0
    for (const g of gs) {
      out.paste(g, r, 0)
      r += g.rows + gap
    }
    return out
  }

  isText (r: number, c: number): boolean {
    const k = key(r, c)
    const ch = this.canvas.cells.get(k)
    return ch !== undefined && ch !== '' && ch !== ' ' && !this.canvas.masks.has(k) && !this.heads.has(k)
  }

  svg (): string {
    const pad = 1
    const W0 = (this.cols + 2 * pad) * CW
    const H0 = (this.rows + 2 * pad) * CH
    const lines: string[] = []
    const doubles: string[] = []
    const heads: string[] = []
    const texts: string[] = []
    for (const [k, ch] of this.canvas.cells) {
      if (ch === '' || ch === ' ') continue
      const [r, c] = unkey(k)
      const x = (c + pad) * CW
      const y = (r + pad) * CH
      const cx = x + CW / 2
      const cy = y + CH / 2
      let m = this.canvas.masks.get(k)
      // straight cells span the cell, as their glyph does
      if (m && m < RISE && !(m & (N | S))) m |= E | W
      if (m && m < RISE && !(m & (E | W))) m |= N | S
      const h = this.heads.get(k)
      if (m) {
        const out = DOUBLE.has(ch) ? doubles : lines
        const seg = (x1: number, y1: number, x2: number, y2: number) => out.push(`M${f(x1)} ${f(y1)}L${f(x2)} ${f(y2)}`)
        // stop short of text
        const gap = (dr: number, dc: number): number => this.isText(r + dr, c + dc) ? 3 : 0
        if (m & N) seg(cx, cy, cx, y + gap(-1, 0))
        if (m & S) seg(cx, cy, cx, y + CH - gap(1, 0))
        if (m & E) seg(cx, cy, x + CW - gap(0, 1), cy)
        if (m & W) seg(cx, cy, x + gap(0, -1), cy)
        if (m & RISE) seg(x, y + CH, x + CW, y)
        if (m & FALL) seg(x, y, x + CW, y + CH)
      } else if (h !== undefined) {
        // stem across the cell, tip on its far side or corner
        const a = h * Math.PI / 180
        const sx = Math.abs(Math.sin(a)) > 1e-6 ? Math.sign(Math.sin(a)) : 0
        const sy = Math.abs(Math.cos(a)) > 1e-6 ? -Math.sign(Math.cos(a)) : 0
        const vx = sx * CW / 2
        const vy = sy * CH / 2
        const len = Math.hypot(vx, vy)
        const ux = vx / len
        const uy = vy / len
        const tx = cx + vx
        const ty = cy + vy
        lines.push(`M${f(cx - vx)} ${f(cy - vy)}L${f(tx - ux * 6)} ${f(ty - uy * 6)}`)
        const bx = tx - ux * 9
        const by = ty - uy * 9
        heads.push(`<polygon points="${f(tx)},${f(ty)} ${f(bx - uy * 4)},${f(by + ux * 4)} ${f(bx + uy * 4)},${f(by - ux * 4)}"/>`)
      }
    }
    // runs of text, stretched to their cells
    const [r0, r1, c0, c1] = this.canvas.empty ? [0, -1, 0, -1] : this.canvas.box()
    for (let r = r0; r <= r1; r++) {
      let run = ''
      let start = 0
      let cols = 0
      const flush = () => {
        if (run) texts.push(`<text x="${f((start + pad) * CW)}" y="${f((r + pad) * CH + CH / 2 + FONT * 0.35)}" textLength="${f(cols * CW)}">${esc(run)}</text>`)
        run = ''
        cols = 0
      }
      for (let c = c0; c <= c1; c++) {
        const ch = this.canvas.get(r, c)
        if (ch === '') continue
        if (ch === undefined || !this.isText(r, c)) {
          flush()
          continue
        }
        if (!run) start = c
        run += ch
        cols += Math.max(charWidth(ch), 1)
      }
      flush()
    }
    const out = [
      `<svg xmlns="http://www.w3.org/2000/svg" width="${W0 * SCALE}" height="${H0 * SCALE}" viewBox="0 0 ${W0} ${H0}">`,
      `<rect width="${W0}" height="${H0}" fill="white"/>`
    ]
    if (lines.length) out.push(`<path d="${lines.join('')}" fill="none" stroke="black" stroke-width="1.5" stroke-linecap="square"/>`)
    if (doubles.length) {
      out.push(`<path d="${doubles.join('')}" fill="none" stroke="black" stroke-width="5" stroke-linecap="square"/>`)
      out.push(`<path d="${doubles.join('')}" fill="none" stroke="white" stroke-width="2" stroke-linecap="square"/>`)
    }
    if (heads.length) out.push(`<g fill="black">${heads.join('')}</g>`)
    if (texts.length) out.push(`<g font-family="DejaVu Sans Mono, Menlo, monospace" font-size="${FONT}" lengthAdjust="spacingAndGlyphs" fill="black">${texts.join('')}</g>`)
    out.push('</svg>')
    return out.join('\n')
  }
}
