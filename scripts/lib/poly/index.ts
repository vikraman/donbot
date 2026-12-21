// poly: pasting diagrams of polygons as text

import { width } from '../text/width.ts'
import { Grid } from '../turtle/grid.ts'
import { Draw, type Drawn, type PieceSpec } from './draw.ts'
import { ASCII, DiagramError, ERRORS, fail, UNICODE, type Glyphs } from './labels.ts'
import { identity, mirror, polygon, rotation, Scene, type Label, type Polygon } from './model.ts'
import { defaults, parsePoly, type Env, type Item, type Options } from './parse.ts'

export { defaults, type Options } from './parse.ts'

export const GREEK = 'αβγδεζηθικλμνξοπρστυφχψω'

const scene = (g: Glyphs, P: Polygon, env: Env, syms: Item['syms'], verts: Item['verts'] = null): Scene => {
  let sc = new Scene(g, P, identity(P.N))
  if (env !== null) {
    if (env.length !== P.N) fail('env', sc.fields())
    sc = sc.with({ env })
  }
  if (verts) {
    if (verts.length !== P.N) fail('verts', sc.fields())
    sc = sc.with({ verts })
  }
  for (const s of syms) {
    if (s[0] === 'rotate' && s[1] >= P.N) fail('rotate', sc.fields())
    sc = sc.with({ sym: sc.sym.of(s[0] === 'rotate' ? rotation(P.N, s[1]) : mirror(P.N)) })
  }
  return sc
}

const pasted = (sc: Scene, tok: string): string => {
  const y = polygon(tok).glyph
  if (y !== '□' && y !== '⬭') fail('paste_kind', sc.fields())
  return y
}

const chainEdge = (ks: number[]): number => {
  if (new Set(ks).size !== 1) fail('chain')
  return ks[0]!
}

const piecesOf = (sc: Scene, pieces: { shape: string, names: Env }[]): PieceSpec[] => {
  const out = pieces.map(p => [pasted(sc, p.shape), p.names] as const)
  if (out.slice(1).some(([y]) => y !== '□')) fail('chain_kind')
  return out
}

export const renderItem = (base: Draw, item: Item): Drawn => {
  const P = polygon(item.shape)
  const draw = base.copy()
  let envs = item.envs
  const s = item.suffix
  if (s.kind === 'worm') {
    if (envs.length > 1 && s.envs.length) fail('worm_groups')
    envs = [...envs, ...s.envs]
  }
  for (const style of item.styles) {
    if (style === 'plain') draw.plain = true
    else if (style === 'dots') draw.dotted = true
    else if (style === 'routes') draw.routes = true
    else if (style === 'vtext') draw.vtext = true
    else if (style !== 'legend') draw.style = style
  }
  if (item.verts) draw.g = { ...draw.g, named: true }
  const sc = scene(draw.g, P, envs[0] ?? null, item.syms, item.verts ?? null)
  if (envs.length > (s.kind === 'worm' ? 3 : 1)) fail('worm_groups')
  switch (s.kind) {
    case 'worm':
      draw.style = 'ortho'
      return draw.worm(sc, s.slide, envs[1] ?? null, envs[2] ?? null)
    case 'shape':
      return draw.shape(sc)
    case 'view':
      return draw.view(sc, s.digits, s.paste ? [chainEdge(s.paste.ks), piecesOf(sc, s.paste.pieces)] : null)
    case 'two':
      return draw.two(sc, s.i, s.j, draw.g.dot + sc.sub(s.i) + sc.sub(s.j))
    case 'hub': {
      const dots = draw.g.dot.repeat(s.n)
      if (P.N === 1) return draw.shape(sc)
      if (!draw.routes && P.N >= 3) return draw.shape(sc, dots)
      draw.g = { ...draw.g, hidden: dots }
      return draw.two(sc.with({ g: draw.g }), 0, P.n, dots)
    }
    case 'split':
      return draw.split(sc, s.i, s.j)
    case 'paste':
      return draw.paste(sc, chainEdge(s.paste.ks), piecesOf(sc, s.paste.pieces))
  }
}

// legend

const mapLabels = (item: Item, f: (l: readonly [string, boolean]) => Label): Item => {
  const env = (e: Env): Env => e && e.map(l => l && f(l))
  const s = item.suffix
  const paste = (p: { ks: number[], pieces: { shape: string, names: Env }[] }) => ({ ks: p.ks, pieces: p.pieces.map(x => ({ shape: x.shape, names: env(x.names) })) })
  const suffix = s.kind === 'worm' ? { ...s, envs: s.envs.map(env) }
    : s.kind === 'view' ? { ...s, paste: s.paste && paste(s.paste) }
      : s.kind === 'paste' ? { ...s, paste: paste(s.paste) }
        : s
  return { ...item, envs: item.envs.map(env), suffix }
}

// short names for x≔… and overwide labels
export const abbreviate = (items: Item[], wide: number, by: Map<string, string>): [Item[], string[]] => {
  const seen: string[] = []
  for (const it of items) mapLabels(it, l => { seen.push(l[0]); return l })
  const used = new Set([...seen.map(s => s.split('≔')[0]!), ...by.values()])
  const legend = new Map<string, string>()
  const short = (N: number) => (l: readonly [string, boolean]): Label => {
    const [name, fwd] = l
    const base = name.replace(/'+$/, '')
    const primes = name.slice(base.length)
    if (base.includes('≔')) {
      const at = base.indexOf('≔')
      const s = base.slice(0, at)
      const text = base.slice(at + 1)
      if (!s.trim() || !text.trim()) fail('legend_form', { label: base })
      if ((legend.get(s) ?? text) !== text) fail('legend', { short: s })
      legend.set(s, text)
      return [s + primes, fwd]
    }
    if (N && width(base) > N) {
      if (!by.has(base)) {
        const free = [...GREEK].filter(c => !used.has(c) && !legend.has(c))
        if (!free.length) fail('greek', { label: base })
        by.set(base, free[0]!)
      }
      legend.set(by.get(base)!, base)
      return [by.get(base)! + primes, fwd]
    }
    return l
  }
  const out = items.map(it => mapLabels(it, short(it.styles.includes('legend') && !wide ? 8 : wide)))
  const w = Math.max(0, ...[...legend.keys()].map(width))
  return [out, [...legend].map(([s, t]) => `${s}${' '.repeat(w - width(s))} = ${t}`)]
}

// output

export const sideBySide = (blocks: string[][], gap = 5): string[] => {
  const widths = blocks.map(b => Math.max(0, ...b.map(width)))
  const rows: string[] = []
  const h = Math.max(...blocks.map(b => b.length))
  for (let r = 0; r < h; r++) {
    rows.push(blocks.map((b, i) => {
      const l = b[r] ?? ''
      return l + ' '.repeat(widths[i]! - width(l) + gap)
    }).join('').trimEnd())
  }
  return rows
}

export const emit = (lines: string[], agda: boolean, indent: number): string => {
  const pre = ' '.repeat(indent)
  if (!agda) return lines.map(l => (pre + l).trimEnd()).join('\n')
  return lines.map(l => `${pre}-- ${l}`.trimEnd()).join('\n') + `\n${pre}--`
}

export interface PolyResult {
  // one per picture, legend and notes included
  blocks: string[][]
  // logo programs, with :logo
  logos: string[]
  // cell pictures for images, with :svg or :png
  grids: Grid[]
  errors: string[]
  opts: Options
}

export const drawOptions = (opts: Options): Draw => new Draw({
  g: opts.ascii ? ASCII : UNICODE,
  style: opts.styles.includes('ortho') ? 'ortho' : 'poly',
  plain: false,
  chords: opts.chords,
  dotted: false,
  routes: false,
  wrap: opts.wrap,
  vtext: false
})

export const renderPoly = (input: string, base: Options = defaults()): PolyResult => {
  const parsed = parsePoly(input, base)
  const { opts } = parsed
  const shapeless = ERRORS.shape
  const errors = parsed.errors
    // agda junk around a picture is skipped, a lone typo is not
    .filter(e => !(parsed.pictures.length && e.message === shapeless && /\s/.test(e.text.trim())))
    .map(e => `${e.text.slice(0, 60)}: ${e.message}`)
  const draw = drawOptions(opts)
  const by = new Map<string, string>()
  const blocks: string[][] = []
  const logos: string[] = []
  const grids: Grid[] = []
  for (const items0 of parsed.pictures) {
    const name = items0.map(i => i.text).join(', ')
    try {
      // global styles go first so item styles override them
      const withStyles = items0.map(i => ({ ...i, styles: [...opts.styles, ...i.styles] }))
      const [items, legend] = abbreviate(withStyles, opts.legend, by)
      const done = items.map(it => renderItem(draw, it))
      let lines = done[0]!.lines
      if (done.length > 1) {
        const h = Math.max(...done.map(d => d.lines.length))
        const arrow = Array<string>(h).fill('')
        arrow[Math.floor(h / 2)] = draw.g.maps
        const bs = done.map(d => [...Array<string>(Math.floor((h - d.lines.length) / 2)).fill(''), ...d.lines])
        lines = sideBySide([bs[0]!, arrow, bs[1]!], 3)
      }
      const notes = done.map(({ fig }) => {
        const id = identity(fig.r.N).lift
        const lift = fig.r.lift
        const plainLift = lift.join() === id.join() || lift.join() === '0,1,1'
        return fig.sc.describe(plainLift ? null : fig.r)
      })
      blocks.push([...lines, ...legend.length ? ['', ...legend] : [], ...opts.info ? ['', ...notes] : []])
      if (opts.logo) logos.push(done.map(d => d.sheet.t.toLogo()).join('\n\n'))
      if (opts.svg || opts.png) {
        let g = Grid.of(done[0]!.sheet.t)
        if (done.length > 1) {
          const gs = done.map(d => Grid.of(d.sheet.t))
          const h = Math.max(...gs.map(x => x.rows))
          const arrow = Grid.text([draw.g.maps])
          g = Grid.row([gs[0]!, arrow, gs[1]!], 3, [Math.floor((h - gs[0]!.rows) / 2), Math.floor(h / 2), Math.floor((h - gs[1]!.rows) / 2)])
        }
        const below = [...legend.length ? ['', ...legend] : [], ...opts.info ? ['', ...notes] : []]
        grids.push(below.length ? Grid.column([g, Grid.text(below)], 0) : g)
      }
    } catch (e) {
      if (!(e instanceof DiagramError)) throw e
      errors.push(`${name}: ${e.message}`)
    }
  }
  return { blocks, logos, grids, errors, opts }
}

// the whole text, as the cli prints it
export const formatPoly = (r: PolyResult): string => {
  if (r.opts.logo) return r.logos.join('\n\n')
  if (r.opts.row) return emit(sideBySide(r.blocks), r.opts.agda, r.opts.indent)
  return r.blocks.map(b => emit(b, r.opts.agda, r.opts.indent)).join('\n\n')
}

// the whole picture, for images
export const polyGrid = (r: PolyResult): Grid => r.opts.row ? Grid.row(r.grids, 5) : Grid.column(r.grids, 1)
