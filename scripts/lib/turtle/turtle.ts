// turtle graphics on a character grid, braille or svg

import { ASCII_LINES, Canvas, E, FALL, key, N, RISE, S, UNICODE_LINES, W, type LineGlyphs } from './canvas.ts'
import { width } from '../text/width.ts'

export type Pen = 'line' | 'double' | 'dots' | 'erase' | { glyph: string }
export type Align = 'left' | 'centre' | 'right'
// cell directions
export type Dir = 'h' | 'v' | 'rise' | 'fall'

export interface Seg { x1: number, y1: number, x2: number, y2: number, pen: Pen, color: string, size: number }
export interface Text { x: number, y: number, text: string, align: Align, color: string }

export class TurtleError extends Error {}

export const LIMITS = { segments: 50000, cells: 200000, coord: 1e6, cols: 400, rows: 200 }
// unlabelled grid drawings bigger than this go braille
const SMALL = { cols: 80, rows: 40 }
const BRAILLE = { cols: 60, rows: 30, scale: 4 }
const EPS = 1e-6

const DOUBLE_LINES: LineGlyphs = {
  box: Array.from({ length: 16 }, (_, m) => {
    const n = m & N, e = m & E, s = m & S, w = m & W
    if (!(e || w)) return '║'
    if (!(n || s)) return '═'
    if (n && s && e && w) return '╬'
    if (n && s) return e ? '╠' : '╣'
    if (e && w) return n ? '╩' : '╦'
    if (n) return e ? '╚' : '╝'
    return e ? '╔' : '╗'
  }),
  rise: '/',
  fall: '\\',
  cross: 'X'
}

const ASCII_DOUBLE: LineGlyphs = { box: Array.from({ length: 16 }, (_, m) => m & (E | W) ? (m & (N | S) ? '#' : '=') : 'H'), rise: '/', fall: '\\', cross: 'X' }

const near = (x: number): boolean => Math.abs(x - Math.round(x)) < EPS
const fmt = (x: number): string => near(x) ? String(Math.round(x)) : String(Number(x.toFixed(4)))
const quote = (s: string): string => /^[^\s[\]()|;"]+$/u.test(s) ? `"${s}` : `"|${s.replace(/\|/g, '')}|`

// head glyph for a heading
const HEADS = { unicode: ['↑', '^', '→', 'v', '↓', 'v', '←', '^'], ascii: ['^', '^', '>', 'v', 'v', 'v', '<', '^'] }

type Op =
  | { kind: 'seg', seg: Seg }
  | { kind: 'text', text: Text }
  | { kind: 'head', x: number, y: number, heading: number }
  | { kind: 'plot', r: number, c: number, dir: Dir, pen: Pen }
  | { kind: 'pen', pen: Pen }
  | { kind: 'ascii' }

export class Turtle {
  x = 0
  y = 0
  heading = 0
  down = true
  pen: Pen = 'line'
  color = 'black'
  size = 1
  ascii = false
  // join crossing lines into ┼ and corners
  joins = true
  canvas = new Canvas()
  segs: Seg[] = []
  texts: Text[] = []
  printed: string[] = []
  // something not on the 45° grid
  offgrid = false
  ops: Op[] = []
  private cellCount = 0

  get lines (): LineGlyphs {
    if (this.pen === 'double') return this.ascii ? ASCII_DOUBLE : DOUBLE_LINES
    return this.ascii ? ASCII_LINES : UNICODE_LINES
  }

  // logo primitives

  forward (n: number): void {
    const a = this.heading * Math.PI / 180
    this.moveTo(this.x + n * Math.sin(a), this.y + n * Math.cos(a))
  }

  back (n: number): void {
    this.forward(-n)
  }

  right (a: number): void {
    this.setHeading(this.heading + a)
  }

  left (a: number): void {
    this.setHeading(this.heading - a)
  }

  setHeading (a: number): void {
    this.heading = ((a % 360) + 360) % 360
    if (near(this.heading)) this.heading = Math.round(this.heading) % 360
  }

  setXY (x: number, y: number): void {
    this.moveTo(x, y)
  }

  home (): void {
    this.moveTo(0, 0)
    this.heading = 0
  }

  clear (): void {
    this.canvas = new Canvas()
    this.segs = []
    this.texts = []
    this.ops = []
    this.offgrid = false
    this.cellCount = 0
    this.x = this.y = this.heading = 0
  }

  penUp (): void {
    this.down = false
  }

  penDown (): void {
    this.down = true
  }

  setPen (pen: Pen): void {
    this.pen = pen
    this.down = true
    this.ops.push({ kind: 'pen', pen })
  }

  useAscii (): void {
    this.ascii = true
    this.ops.push({ kind: 'ascii' })
  }

  // head at the current spot, pointing along the heading
  arrow (): void {
    this.ops.push({ kind: 'head', x: this.x, y: this.y, heading: this.heading })
    if (near(this.x) && near(this.y)) this.canvas.put(-Math.round(this.y), Math.round(this.x), this.headGlyph(this.heading))
  }

  headGlyph (heading: number): string {
    return (this.ascii ? HEADS.ascii : HEADS.unicode)[Math.round(heading / 45) % 8]!
  }

  label (text: string, align: Align = 'left'): void {
    const t = { x: this.x, y: this.y, text, align, color: this.color }
    this.texts.push(t)
    this.ops.push({ kind: 'text', text: t })
    const r = -Math.round(this.y)
    const c = Math.round(this.x)
    const w = width(text)
    this.canvas.put(r, align === 'left' ? c : align === 'right' ? c - w + 1 : c - Math.floor((w - 1) / 2), text)
  }

  moveTo (x: number, y: number): void {
    if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > LIMITS.coord || Math.abs(y) > LIMITS.coord) {
      throw new TurtleError('the turtle wandered off too far')
    }
    if (this.down && (Math.abs(x - this.x) > EPS || Math.abs(y - this.y) > EPS)) {
      if (this.segs.length >= LIMITS.segments) throw new TurtleError(`more than ${LIMITS.segments} lines`)
      const seg = { x1: this.x, y1: this.y, x2: x, y2: y, pen: this.pen, color: this.color, size: this.size }
      this.segs.push(seg)
      this.ops.push({ kind: 'seg', seg })
      this.drawCells(seg)
    }
    this.x = x
    this.y = y
  }

  // cell-level drawing

  write (r: number, c: number, text: string): void {
    this.down = false
    this.x = c
    this.y = -r
    this.label(text)
  }

  head (r: number, c: number, heading: number): void {
    this.x = c
    this.y = -r
    this.heading = heading
    this.arrow()
  }

  plot (r: number, c: number, dir: Dir): void {
    this.ops.push({ kind: 'plot', r, c, dir, pen: this.pen })
    this.plotCell(r, c, dir === 'h' ? E | W : dir === 'v' ? N | S : dir === 'rise' ? RISE : FALL)
  }

  // one line cell along the heading
  cell (): void {
    const h = Math.round(this.heading / 45) % 4
    this.plot(-Math.round(this.y), Math.round(this.x), (['v', 'rise', 'h', 'fall'] as const)[h]!)
  }

  private plotCell (r: number, c: number, side: number): void {
    if (++this.cellCount > LIMITS.cells) {
      this.offgrid = true
      return
    }
    const pen = this.pen
    if (pen === 'erase') this.canvas.erase(r, c)
    else if (pen === 'dots') this.canvas.put(r, c, '·')
    else if (typeof pen === 'object') this.canvas.put(r, c, pen.glyph)
    else if (this.joins) this.canvas.line(r, c, side, this.lines)
    else {
      const g = this.lines
      this.canvas.put(r, c, side === RISE ? g.rise : side === FALL ? g.fall : g.box[side]!)
      // sides kept for grid svg
      if (side) this.canvas.masks.set(key(r, c), side)
    }
  }

  private drawCells (seg: Seg): void {
    if (this.offgrid) return
    const { x1, y1, x2, y2 } = seg
    const dx = x2 - x1
    const dy = y2 - y1
    const n = Math.round(Math.max(Math.abs(dx), Math.abs(dy)))
    const axis = Math.abs(dx) < EPS || Math.abs(dy) < EPS
    const diag = Math.abs(Math.abs(dx) - Math.abs(dy)) < EPS
    if (!(near(x1) && near(y1) && near(x2) && near(y2)) || !(axis || diag) || n > LIMITS.cols * 4) {
      this.offgrid = true
      return
    }
    const sx = Math.sign(Math.round(dx))
    const sy = Math.sign(Math.round(dy))
    const c0 = Math.round(x1)
    const r0 = -Math.round(y1)
    // screen sides toward the travel direction and back
    const ahead = sy > 0 ? N : sy < 0 ? S : sx > 0 ? E : W
    const behind = sy > 0 ? S : sy < 0 ? N : sx > 0 ? W : E
    for (let i = 0; i <= n; i++) {
      const r = r0 - i * sy
      const c = c0 + i * sx
      const side = diag && !axis ? (sx === sy ? RISE : FALL) : (i < n ? ahead : 0) | (i > 0 ? behind : 0)
      this.plotCell(r, c, side)
    }
  }

  // rendering

  // glyphs on the grid, else braille
  renderText ({ mode = 'auto' }: { mode?: 'auto' | 'cells' | 'braille' } = {}): string[] {
    if (mode === 'cells' || (mode === 'auto' && this.fitsCells())) {
      if (this.offgrid) throw new TurtleError('some lines are not on the 45° grid, so they need braille')
      return this.canvas.render()
    }
    return this.renderBraille()
  }

  private fitsCells (): boolean {
    if (this.offgrid) return false
    if (this.canvas.empty) return true
    const [r0, r1, c0, c1] = this.canvas.box()
    const big = this.texts.length ? LIMITS : SMALL
    return c1 - c0 < big.cols && r1 - r0 < big.rows
  }

  bounds (): [number, number, number, number] {
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity
    const see = (x: number, y: number) => {
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y)
    }
    for (const s of this.segs) { see(s.x1, s.y1); see(s.x2, s.y2) }
    for (const t of this.texts) see(t.x, t.y)
    for (const op of this.ops) {
      if (op.kind === 'head') see(op.x, op.y)
      if (op.kind === 'plot') { see(op.c - 0.5, -op.r - 0.5); see(op.c + 0.5, -op.r + 0.5) }
    }
    return x0 === Infinity ? [0, 0, 0, 0] : [x0, x1, y0, y1]
  }

  renderBraille (): string[] {
    const [x0, x1, y0, y1] = this.bounds()
    const w = x1 - x0
    const h = y1 - y0
    const dotsW = BRAILLE.cols * 2 - 1
    const dotsH = BRAILLE.rows * 4 - 1
    const scale = Math.min(w ? dotsW / w : BRAILLE.scale, h ? dotsH / h : BRAILLE.scale, BRAILLE.scale)
    const dot = (x: number, y: number): [number, number] => [Math.round((x - x0) * scale), Math.round((y1 - y) * scale)]
    const bits = new Map<string, number>()
    const BIT = [[0x01, 0x02, 0x04, 0x40], [0x08, 0x10, 0x20, 0x80]]
    const set = (px: number, py: number, on: boolean) => {
      const k = `${Math.floor(py / 4)},${Math.floor(px / 2)}`
      const b = BIT[px & 1]![py & 3]!
      const old = bits.get(k) ?? 0
      bits.set(k, on ? old | b : old & ~b)
    }
    for (const s of this.segs) {
      const [ax, ay] = dot(s.x1, s.y1)
      const [bx, by] = dot(s.x2, s.y2)
      const n = Math.max(Math.abs(bx - ax), Math.abs(by - ay), 1)
      for (let i = 0; i <= n; i++) {
        if (s.pen === 'dots' && i % 2) continue
        set(Math.round(ax + (bx - ax) * i / n), Math.round(ay + (by - ay) * i / n), s.pen !== 'erase')
      }
    }
    const cv = new Canvas()
    for (const [k, b] of bits) {
      if (!b) continue
      const [r, c] = k.split(',').map(Number) as [number, number]
      cv.put(r, c, this.ascii ? '*' : String.fromCodePoint(0x2800 + b))
    }
    const cell = (x: number, y: number): [number, number] => {
      const [px, py] = dot(x, y)
      return [Math.floor(py / 4), Math.floor(px / 2)]
    }
    for (const op of this.ops) {
      if (op.kind === 'head') cv.put(...cell(op.x, op.y), this.headGlyph(op.heading))
      if (op.kind === 'text') {
        const [r, c] = cell(op.text.x, op.text.y)
        const tw = width(op.text.text)
        cv.put(r, op.text.align === 'left' ? c : op.text.align === 'right' ? c - tw + 1 : c - Math.floor((tw - 1) / 2), op.text.text)
      }
    }
    return cv.render()
  }

  svg (): string {
    const [x0, x1, y0, y1] = this.bounds()
    const span = Math.max(x1 - x0, y1 - y0, 1)
    const k = 480 / span
    const pad = 24
    const W = Math.ceil((x1 - x0) * k + 2 * pad)
    const H = Math.ceil((y1 - y0) * k + 2 * pad)
    const X = (x: number) => ((x - x0) * k + pad).toFixed(2)
    const Y = (y: number) => ((y1 - y) * k + pad).toFixed(2)
    const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
    const out = [
      `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`,
      `<rect width="${W}" height="${H}" fill="white"/>`
    ]
    for (const s of this.segs) {
      const color = s.pen === 'erase' ? 'white' : esc(s.color)
      const dash = s.pen === 'dots' ? ' stroke-dasharray="2 4"' : ''
      const sw = s.size * (s.pen === 'double' ? 3 : 1.5)
      out.push(`<line x1="${X(s.x1)}" y1="${Y(s.y1)}" x2="${X(s.x2)}" y2="${Y(s.y2)}" stroke="${color}" stroke-width="${sw}" stroke-linecap="round"${dash}/>`)
      if (s.pen === 'double') out.push(`<line x1="${X(s.x1)}" y1="${Y(s.y1)}" x2="${X(s.x2)}" y2="${Y(s.y2)}" stroke="white" stroke-width="${s.size}"/>`)
    }
    for (const op of this.ops) {
      if (op.kind === 'plot' && op.pen !== 'erase' && typeof op.pen === 'string') {
        // one cell, edge to edge
        const [dx, dy] = op.dir === 'h' ? [0.5, 0] : op.dir === 'v' ? [0, 0.5] : op.dir === 'rise' ? [0.5, 0.5] : [0.5, -0.5]
        const dash = op.pen === 'dots' ? ' stroke-dasharray="2 4"' : ''
        out.push(`<line x1="${X(op.c - dx)}" y1="${Y(-op.r - dy)}" x2="${X(op.c + dx)}" y2="${Y(-op.r + dy)}" stroke="black" stroke-width="${op.pen === 'double' ? 3 : 1.5}"${dash}/>`)
      }
      if (op.kind === 'head') {
        const a = op.heading * Math.PI / 180
        const tip = (dx: number, dy: number) => `${X(op.x + (dx * Math.cos(a) + dy * Math.sin(a)) / k)},${Y(op.y + (-dx * Math.sin(a) + dy * Math.cos(a)) / k)}`
        out.push(`<polygon points="${tip(0, 0)} ${tip(-5, -10)} ${tip(5, -10)}" fill="black"/>`)
      }
    }
    for (const t of this.texts) {
      const anchor = t.align === 'left' ? 'start' : t.align === 'right' ? 'end' : 'middle'
      out.push(`<text x="${X(t.x)}" y="${Y(t.y)}" font-family="monospace" font-size="16" text-anchor="${anchor}" dominant-baseline="middle" fill="${esc(t.color)}" stroke="white" stroke-width="4" paint-order="stroke">${esc(t.text)}</text>`)
    }
    out.push('</svg>')
    return out.join('\n')
  }

  // the drawing as a logo program
  toLogo (): string {
    const out: string[] = []
    let pen: Pen = 'line'
    let at: [number, number] | null = null
    let down = true
    const go = (x: number, y: number, draw: boolean) => {
      if (at && Math.abs(at[0] - x) < EPS && Math.abs(at[1] - y) < EPS) return
      if (draw !== down) out.push(draw ? 'pd' : 'pu')
      down = draw
      out.push(`setxy ${fmt(x)} ${fmt(y)}`)
      at = [x, y]
    }
    const setPen = (p: Pen) => {
      if (JSON.stringify(p) === JSON.stringify(pen)) return
      pen = p
      down = true
      out.push(typeof p === 'string' ? `setpen "${p}` : `setglyph ${quote(p.glyph)}`)
    }
    for (let i = 0; i < this.ops.length; i++) {
      const op = this.ops[i]!
      if (op.kind === 'ascii') out.push('ascii')
      else if (op.kind === 'pen') setPen(op.pen)
      else if (op.kind === 'seg') {
        setPen(op.seg.pen)
        go(op.seg.x1, op.seg.y1, false)
        go(op.seg.x2, op.seg.y2, true)
      } else if (op.kind === 'text') {
        go(op.text.x, op.text.y, false)
        out.push(`label ${quote(op.text.text)}${op.text.align === 'left' ? '' : ` ; ${op.text.align}`}`)
      } else if (op.kind === 'head') {
        go(op.x, op.y, false)
        out.push(`seth ${fmt(op.heading)} arrow`)
      } else {
        // straight runs of plotted cells
        const step = op.dir === 'h' ? [0, 1] : op.dir === 'v' ? [1, 0] : op.dir === 'rise' ? [-1, 1] : [1, 1]
        let j = i
        while (true) {
          const next = this.ops[j + 1]
          const cur = this.ops[j] as { r: number, c: number }
          if (next?.kind !== 'plot' || next.dir !== op.dir || JSON.stringify(next.pen) !== JSON.stringify(op.pen) || next.r !== cur.r + step[0]! || next.c !== cur.c + step[1]!) break
          j++
        }
        const last = this.ops[j] as { r: number, c: number }
        setPen(op.pen)
        if (j === i) {
          // one cell: a stub along its direction
          go(op.c, -op.r, false)
          out.push(`seth ${op.dir === 'h' ? 90 : op.dir === 'v' ? 0 : op.dir === 'rise' ? 45 : 135} cell`)
          at = null
        } else {
          go(op.c, -op.r, false)
          go(last.c, -last.r, true)
        }
        i = j
      }
    }
    return out.join('\n')
  }
}
