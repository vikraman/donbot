// glyphs, errors and edge label text

import { charWidth, width } from '../text/width.ts'

export const SUB = '₀₁₂₃₄₅₆₇₈₉'
export const DOT = '∙'

export interface Glyphs {
  ascii: boolean
  h: string
  head: string
  v: string
  up: string
  down: string
  rise: string
  fall: string
  ne: string
  se: string
  nw: string
  sw: string
  hrefl: string
  vrefl: string
  reflhead: string
  inv: string
  digits: string
  dot: string
  letters: Record<string, string>
  turns: string
  fill: string
  eq: string
  maps: string
  hidden: string
  // hidden vertices drawn as (name)
  named?: boolean
}

export const UNICODE: Glyphs = {
  ascii: false, h: '─', head: '→', v: '│', up: '↑', down: '↓', rise: '/', fall: '\\', ne: '^', se: 'v', nw: '^', sw: 'v',
  hrefl: '═', vrefl: '║', reflhead: '═', inv: '⁻¹', digits: SUB, dot: DOT, letters: {}, turns: '┘└┌┐', fill: '·', eq: '₌', maps: '↦', hidden: DOT
}

export const ASCII: Glyphs = {
  ascii: true, h: '-', head: '>', v: '|', up: '^', down: 'v', rise: '/', fall: '\\', ne: '^', se: 'v', nw: '^', sw: 'v',
  hrefl: '=', vrefl: '||', reflhead: '=', inv: '^-1', digits: '0123456789', dot: '.',
  letters: { '○': 'M', '⬭': 'B', '△': 'T', '□': 'S', '⬠': 'P', '⬡': 'H' }, turns: '++++', fill: '.', eq: '=', maps: '|->', hidden: '.'
}

// python-style integer helpers
export const mod = (a: number, n: number): number => ((a % n) + n) % n
export const fdiv = (a: number, b: number): number => Math.floor(a / b)
// round half to even
export const pyRound = (x: number): number => {
  const f = Math.floor(x)
  const d = x - f
  if (d > 0.5) return f + 1
  if (d < 0.5) return f
  return f % 2 === 0 ? f : f + 1
}

export const chars = (s: string): string[] => [...s]

export const inverse = (name: string, g: Glyphs): string => (name.includes(' ') ? `(${name})` : name) + g.inv
export const primedName = (name: string): string => (name.includes(' ') ? `(${name})` : name) + "'"

// errors

export class DiagramError extends Error {}
export class LabelError extends DiagramError {}

export const ERRORS: Record<string, string> = {
  shape: 'a picture starts with a shape: Monogon (○), Bigon (⬭), Triangle (△), Square (□), Pentagon (⬠), Hexagon (⬡), '
    + 'Heptagon, Octagon, Nonagon, Decagon, or n+m for n source and m target edges, e.g. Square0122, 3+4',
  digits: 'a view needs 2 to 10 digits, one vertex per corner; 4 digits are the corners of a square in the order '
    + 'bottom-left, top-left, top-right, bottom-right; {shape} vertices are {verts}, e.g. {example}',
  vertex: 'digits are vertices of the {shape}: {verts}',
  order: 'the corners must be met in order going once round the {shape}: forwards for a view (digits increase, '
    + 'wrapping past {last} back to 0 at most once), e.g. {example}, or backwards for a reflected view (digits '
    + 'decrease, wrapping past 0 back to {last} at most once), e.g. {mirrored}; going round more than once does '
    + 'not preserve commutativity',
  cut: 'a two-corner view joins two vertices ({verts}), e.g. {Shape}.0{target}',
  edge: '{Shape} edges are {edges}',
  bent: 'edge {k} ({edge}) of the {shape} is drawn bent, so nothing can be pasted onto it; its straight edges are {straight}',
  onto_bigon: 'only a bigon can be pasted onto a bigon, e.g. Bigon.0Bigon',
  side: 'edge {k} ({edge}) is not a whole side of this view, so nothing can be pasted onto it; the edges that are '
    + 'whole sides are: {sides}',
  paste_env: "a pasted {y} takes {count} labels, e.g. Square.1Square p q r s | p' r' q' or Square.1Bigon=q'",
  chain: 'chained pastes stack outward from one edge, so every piece takes the same edge, e.g. Square.2Square.2Square',
  chain_kind: 'only squares can be chained after the first piece, e.g. Square.2Square.2Square',
  paste_kind: 'only a square (Square, □) or a bigon (Bigon, ⬭) can be pasted, e.g. {Shape}.0Square',
  suffix: "I don't understand what comes after {Shape}; it can be nothing (the shape), digits for a view (e.g. {example}), "
    + '.ij for the two routes from i to j (e.g. {Shape}.0{target}), . or .. for the hub, .kSquare or .kBigon to paste '
    + 'onto edge k, /ij to cut it in two, worm or -slide; see `poly help names`',
  env: 'the {shape} has {n} edges, so it takes {n} labels, edge 0 first, e.g. {Shape} {spaced} or {Shape}={letters}',
  size: 'a polygon n+m has at most 10 vertices, since names use one digit per vertex',
  horizontal: 'horizontal edges point right',
  diagonal: 'diagonal edges must be at 45°',
  placed: 'layout bug: vertex {v} placed at {new} but already at {old}',
  rotate: 'a rotation @m turns the {shape} by m vertices, 0 ≤ m < {n}, e.g. {Shape}@1',
  chord: 'a chord /ij joins two vertices of the {shape} that are not neighbours ({verts}), e.g. Hexagon/03; bigons '
    + 'and triangles have none',
  chord_layout: 'the chord from vertex {i} to vertex {j} cannot be drawn in the {style} layout: it must run left to '
    + 'right, straight up or down, or at 45°, without crossing other edges; try the other layout (:poly or :ortho)',
  label: "couldn't fit the label {label} anywhere; try :ortho, :legend or a shorter label",
  chords: 'the number of dotted lines per pair must be a positive integer, e.g. :chords=3',
  groups: 'a shape or view takes one | group of vertex names, a paste one per pasted piece, a wormhole inner | outer | corners',
  verts: 'the {shape} has {n} vertices, so its | group takes {n} names, vertex 0 first, e.g. {Shape} {spaced} | a b c d',
  worm_groups: "a wormhole or slide takes up to three label groups, inner | outer | corners, e.g. Squareworm p q r s | p' q' r' s'",
  worm_env: 'each label group of a {shape} wormhole takes {n} labels, edge or corner 0 first, e.g. {Shape}worm {spaced}',
  worm_layout: 'the {shape} is drawn with a bent or diagonal edge, so it cannot be framed by a wormhole',
  legend: '{short} abbreviates two different labels; write {short}≔(…) once per text',
  greek: 'no Greek letter left to abbreviate {label}; name it with x≔(…)',
  legend_form: '{label} needs a name and a text, e.g. α≔(X a u (v ▸ c))',
  parens: 'unbalanced brackets in {text}',
  option: 'unknown option :{name}; options are {options}'
}

export const fail = (k: string, fields: Record<string, unknown> = {}): never => {
  const msg = ERRORS[k]!.replace(/\{(\w+)\}/g, (m, f: string) => f in fields ? String(fields[f]) : m)
  throw new (k === 'label' ? LabelError : DiagramError)(msg)
}

// label text

// two lines, after a ∙ or near the middle
export const split2 = (s: string): [string, string] => {
  const cs = chars(s)
  const cuts = cs.flatMap((ch, i) => ch === ' ' ? [i] : [])
  const dots = cuts.filter(i => i > 0 && cs[i - 1] === '∙')
  const pool = dots.length ? dots : cuts
  let best = pool[0]!
  let bestD = Infinity
  for (const i of pool) {
    const d = Math.abs(width(cs.slice(0, i).join('')) - width(cs.slice(i + 1).join('')))
    if (d < bestD) { best = i; bestD = d }
  }
  return [cs.slice(0, best).join(''), cs.slice(best + 1).join('')]
}

// a vertex inside a composite side
export const hid = (g: Glyphs, v: string): string => g.named ? `(${v})` : g.hidden

export const vlabel = (g: Glyphs, parts: readonly string[]): string =>
  parts.map((p, i) => i % 2 === 0 ? p : hid(g, p)).join(' ')

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export const words = (s: string, W: number): string[] => {
  const out: string[] = []
  for (const w of s.split(' ')) {
    if (out.length && width(`${out.at(-1)!} ${w}`) <= W) out[out.length - 1] += ` ${w}`
    else out.push(w)
  }
  return out
}

// lines of at most W columns, broken before a ∙ then at spaces
export const stack = (g: Glyphs, parts: readonly string[], W: number): string[] => {
  const s = vlabel(g, parts)
  if (!W || width(s) <= W) return [s]
  const lines: string[] = []
  const dots = [...new Set([g.hidden, g.dot, DOT])]
  const segs = s.split(new RegExp(`(?: (?:${dots.map(escapeRe).join('|')}) )`))
  segs.forEach((x0, i) => {
    const x = i === 0 ? x0 : `${g.hidden} ${x0}`
    if (lines.length && width(`${lines.at(-1)!} ${x}`) <= W) lines[lines.length - 1] += ` ${x}`
    else lines.push(x)
  })
  return lines.flatMap(x => words(x, W))
}

// single-width glyphs, combining marks kept with their base
export const glyphs = (s: string): string[] | null => {
  const out: string[] = []
  for (const ch of chars(s.replace(/ /g, ''))) {
    if (out.length && charWidth(ch) === 0) out[out.length - 1] += ch
    else out.push(ch)
  }
  return out.every(x => width(x) === 1) ? out : null
}

export const lwidth = (g: Glyphs, parts: readonly string[], W: number): number => Math.max(...stack(g, parts, W).map(width))

// labels wider than x'⁻¹ sit beside the line
export const long = (parts: readonly string[] | null | undefined): boolean =>
  (parts ?? []).some((x, i) => i % 2 === 0 && width(x) > 4)

export const hcore = (g: Glyphs, parts: readonly string[], dashes = 2): string => {
  const h = g.h.repeat(dashes)
  return h + parts.map((p, i) => i % 2 === 0 ? p : hid(g, p)).join(h) + h + g.head
}

export const hwidth = (g: Glyphs, parts: readonly string[]): number => parts.length ? width(hcore(g, parts)) : 0

// dashes per gap and left padding
export const harrowFit = (g: Glyphs, parts: readonly string[], W: number): { dashes: number, pad: number } => {
  let dashes = 2
  let c = hcore(g, parts)
  if (width(c) > W) {
    dashes = 1
    c = hcore(g, parts, 1)
  }
  if (width(c) > W) fail('label', { label: vlabel(g, parts), width: W })
  return { dashes, pad: W - width(c) }
}

export const harrow = (g: Glyphs, parts: readonly string[], W: number): string => {
  if (!parts.length) return g.hrefl.repeat(W - 1) + g.reflhead
  const { dashes, pad } = harrowFit(g, parts, W)
  const c = chars(hcore(g, parts, dashes))
  return g.h.repeat(fdiv(pad, 2)) + c.slice(0, -1).join('') + g.h.repeat(pad - fdiv(pad, 2)) + g.head
}
