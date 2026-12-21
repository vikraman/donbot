// poly input syntax

import { DiagramError, fail, SUB } from './labels.ts'
import { NAMED, polygon, type Label } from './model.ts'

// an empty = group keeps the defaults
export type Env = Label[] | null
export type Sym = readonly ['rotate', number] | readonly ['mirror']
export interface Piece { shape: string, names: Env }
export interface PasteSpec { ks: number[], pieces: Piece[] }

export type Suffix =
  | { kind: 'shape' }
  | { kind: 'view', digits: number[], paste: PasteSpec | null }
  | { kind: 'two', i: number, j: number }
  | { kind: 'hub', n: number }
  | { kind: 'paste', paste: PasteSpec }
  | { kind: 'split', i: number, j: number }
  | { kind: 'worm', slide: boolean, envs: Env[] }

export interface Item {
  text: string
  shape: string
  envs: Env[]
  syms: Sym[]
  suffix: Suffix
  styles: string[]
  // vertex names, vertex 0 first
  verts?: (string | null)[] | null
}

export const STYLES = ['ortho', 'poly', 'plain', 'dots', 'routes', 'legend', 'vtext'] as const
export const GLOBALS = ['ascii', 'agda', 'row', 'info', 'logo', 'svg', 'png', 'indent', 'chords', 'wrap', 'legend'] as const

export interface Options {
  ascii: boolean
  agda: boolean
  row: boolean
  info: boolean
  logo: boolean
  svg: boolean
  png: boolean
  indent: number
  chords: number
  wrap: number
  legend: number
  // styles for every item
  styles: string[]
}

export const defaults = (): Options => ({ ascii: false, agda: false, row: false, info: false, logo: false, svg: false, png: false, indent: 0, chords: 3, wrap: 32, legend: 0, styles: [] })

// names

const DIGITS = /[0-9₀-₉]/u
const digit = (ch: string): number => /[0-9]/.test(ch) ? Number(ch) : SUB.indexOf(ch)
const LETTER = /[a-zα-ω]/u
const SHAPE_RE = new RegExp(`^(?:${NAMED.join('|')}|[1-9]\\+[1-9])`, 'u')

export const shapePrefix = (s: string): string | null => SHAPE_RE.exec(s)?.[0] ?? null

class Cursor {
  cs: string[]
  i = 0

  constructor (s: string) {
    this.cs = [...s]
  }

  get ch (): string {
    return this.cs[this.i] ?? ''
  }

  peek (k = 1): string {
    return this.cs[this.i + k] ?? ''
  }

  rest (): string {
    return this.cs.slice(this.i).join('')
  }

  starts (s: string): boolean {
    return this.rest().startsWith(s)
  }

  eat (s: string): boolean {
    if (!this.starts(s)) return false
    this.i += [...s].length
    return true
  }

  get done (): boolean {
    return this.i >= this.cs.length
  }
}

class Bad extends Error {}

// =labels shorthand
const readEnv = (c: Cursor): Env => {
  const out: Label[] = []
  while (!c.done) {
    if (c.starts('worm') || c.starts('-slide')) break
    let name: string
    if (c.ch === '_') {
      c.i++
      out.push(null)
      continue
    }
    if (LETTER.test(c.ch)) name = c.cs[c.i++]!
    else if (c.ch === '{') {
      const end = c.cs.indexOf('}', c.i)
      if (end < 0) throw new Bad()
      name = c.cs.slice(c.i + 1, end).join('')
      if (!name || name.includes('{')) throw new Bad()
      c.i = end + 1
    } else break
    while (c.ch === "'") {
      name += "'"
      c.i++
    }
    let fwd = true
    if (c.ch === '-' && !c.starts('-slide')) {
      c.i++
      fwd = false
    } else if (c.eat('⁻¹')) fwd = false
    out.push([name, fwd])
  }
  return out.length ? out : null
}

const readPaste = (c: Cursor): PasteSpec => {
  const ks: number[] = []
  const pieces: Piece[] = []
  while (c.ch === '.' || c.ch === '∙') {
    if (!DIGITS.test(c.peek())) break
    const save = c.i
    c.i++
    const k = digit(c.ch)
    c.i++
    const shape = shapePrefix(c.rest())
    if (!shape) {
      c.i = save
      break
    }
    c.eat(shape)
    let names: Env = null
    if (c.cs[c.i] === '=') {
      c.i++
      names = readEnv(c)
    }
    ks.push(k)
    pieces.push({ shape, names })
  }
  if (!pieces.length) throw new Bad()
  return { ks, pieces }
}

// one name, e.g. Square₀₁₂₂, □∙₀₃, ⬡∙₂□=p'q'r', Hexagon/03:ortho
export const parseName = (s: string): Item => {
  const shape = shapePrefix(s)
  if (!shape) return fail('shape')
  polygon(shape)
  const c = new Cursor(s)
  c.eat(shape)
  const envs: Env[] = []
  const syms: Sym[] = []
  const styles: string[] = []
  let suffix: Suffix = { kind: 'shape' }
  try {
    while (c.ch === '=') {
      c.i++
      envs.push(readEnv(c))
    }
    while (c.ch === '@' || c.ch === '~') {
      if (c.ch === '~') {
        syms.push(['mirror'])
        c.i++
      } else {
        if (!DIGITS.test(c.peek())) throw new Bad()
        syms.push(['rotate', digit(c.peek())])
        c.i += 2
      }
    }
    if (c.starts('worm') || c.starts('-slide')) {
      const slide = c.eat('-slide')
      if (!slide) c.eat('worm')
      const wenvs: Env[] = []
      while (c.ch === '=') {
        c.i++
        wenvs.push(readEnv(c))
      }
      suffix = { kind: 'worm', slide, envs: wenvs }
    } else if (DIGITS.test(c.ch)) {
      const digits: number[] = []
      while (DIGITS.test(c.ch)) digits.push(digit(c.cs[c.i++]!))
      suffix = { kind: 'view', digits, paste: c.ch === '.' || c.ch === '∙' ? readPaste(c) : null }
    } else if (c.ch === '.' || c.ch === '∙') {
      const next = c.peek()
      if (next === '.' || next === '∙') {
        c.i += 2
        suffix = { kind: 'hub', n: 2 }
      } else if (DIGITS.test(next) && DIGITS.test(c.peek(2))) {
        suffix = { kind: 'two', i: digit(next), j: digit(c.peek(2)) }
        c.i += 3
      } else if (DIGITS.test(next)) {
        suffix = { kind: 'paste', paste: readPaste(c) }
      } else {
        c.i++
        suffix = { kind: 'hub', n: 1 }
      }
    } else if (c.ch === '/') {
      if (!(DIGITS.test(c.peek()) && DIGITS.test(c.peek(2)))) throw new Bad()
      suffix = { kind: 'split', i: digit(c.peek()), j: digit(c.peek(2)) }
      c.i += 3
    }
    while (c.ch === ':') {
      const m = /^:([a-z]+)/.exec(c.rest())
      if (!m || !(STYLES as readonly string[]).includes(m[1]!)) throw new Bad()
      styles.push(m[1]!)
      c.i += m[0].length
    }
    if (!c.done) throw new Bad()
  } catch (e) {
    if (!(e instanceof Bad)) throw e
    return failSuffix(shape)
  }
  return { text: s, shape, envs, syms, suffix, styles }
}

const failSuffix = (shape: string): never => {
  const P = polygon(shape)
  const ex = [0, 1, P.n, Math.max(P.n, P.N - 1)]
  return fail('suffix', { Shape: P.name, example: P.name + ex.join(''), target: P.n })
}

// agda arguments

const OPEN: Record<string, string> = { '(': ')', '{': '}', '[': ']', '⦃': '⦄' }
const CLOSE = new Set(Object.values(OPEN))

// index of the bracket closing the one at i
const closing = (cs: string[], i: number): number => {
  const want: string[] = []
  for (let k = i; k < cs.length; k++) {
    const ch = cs[k]!
    if (OPEN[ch]) want.push(OPEN[ch])
    else if (CLOSE.has(ch)) {
      if (want.pop() !== ch) return -1
      if (!want.length) return k
    }
  }
  return -1
}

// top-level pieces split at any of seps
export const splitTop = (s: string, seps: string): string[] => {
  const cs = [...s]
  const out: string[] = []
  let depth = 0
  let cur = ''
  for (const ch of cs) {
    if (OPEN[ch]) depth++
    else if (CLOSE.has(ch)) depth--
    if (depth === 0 && seps.includes(ch)) {
      out.push(cur)
      cur = ''
    } else cur += ch
  }
  out.push(cur)
  return out
}

export const balanced = (s: string): boolean => {
  let depth = 0
  for (const ch of s) {
    if (OPEN[ch]) depth++
    else if (CLOSE.has(ch) && --depth < 0) return false
  }
  return depth === 0
}

// top-level words, brackets kept whole
export const atoms = (s: string): string[] => {
  const cs = [...s]
  const out: string[] = []
  let i = 0
  while (i < cs.length) {
    const ch = cs[i]!
    if (/\s/u.test(ch)) {
      i++
      continue
    }
    if (OPEN[ch]) {
      const end = closing(cs, i)
      if (end < 0) fail('parens', { text: s.trim() })
      out.push(cs.slice(i, end + 1).join(''))
      i = end + 1
      continue
    }
    if (CLOSE.has(ch)) fail('parens', { text: s.trim() })
    let w = ''
    while (i < cs.length && !/\s/u.test(cs[i]!) && !OPEN[cs[i]!] && !CLOSE.has(cs[i]!)) w += cs[i++]!
    // α≔(text) is one label
    if (w.endsWith('≔') && OPEN[cs[i] ?? '']) {
      const end = closing(cs, i)
      if (end < 0) fail('parens', { text: s.trim() })
      w += cs.slice(i, end + 1).join('')
      i = end + 1
    }
    out.push(w)
  }
  return out
}

const unwrap = (s: string): string => {
  let t = s.trim()
  while (t.startsWith('(') && closing([...t], 0) === [...t].length - 1) t = [...t].slice(1, -1).join('').trim()
  return t.replace(/\s+/g, ' ')
}

// one agda argument as a label
export const toLabel = (atom: string): Label => {
  const t = unwrap(atom)
  if (t === '_' || t === 'refl') return null
  const named = /^([^\s≔]+)≔(.+)$/su.exec(t)
  if (named) return [`${named[1]!}≔${unwrap(named[2]!)}`, true]
  const sym = /^sym\s+(.+)$/su.exec(t)
  if (sym && atoms(sym[1]!).length === 1) {
    const l = toLabel(sym[1]!)
    return l && [l[0], !l[1]]
  }
  if (t.endsWith('⁻¹') && t.length > 2) {
    const l = toLabel(t.slice(0, -2))
    return l && [l[0], !l[1]]
  }
  return [t, true]
}

// vertex names of one | group, _ for the default
export const vertNames = (s: string): (string | null)[] =>
  atoms(s).map(a => {
    const t = unwrap(a)
    return t === '_' ? null : t
  })

// labels of one | group, implicit {…} skipped
export const groupLabels = (s: string): Label[] =>
  atoms(s).filter(a => !a.startsWith('{') && !a.startsWith('⦃')).map(toLabel)

// options

const OPTION = /^:([a-z]+)(?:=(\d+))?$/

export const isOption = (atom: string): boolean => /^:[a-z]/.test(atom)

export const applyOption = (atom: string, opts: Options, styles: string[]): void => {
  const m = OPTION.exec(atom)
  const name = m?.[1] ?? atom.slice(1)
  const n = m?.[2] === undefined ? null : Number(m[2])
  const known = [...new Set([...STYLES, ...GLOBALS])].map(x => `:${x}`).join(' ')
  if (!m) return fail('option', { name, options: known })
  if (n !== null) {
    if (name === 'indent' || name === 'wrap' || name === 'legend') opts[name] = n
    else if (name === 'chords') {
      if (n < 1) fail('chords')
      opts.chords = n
    } else fail('option', { name: `${name}=${n}`, options: known })
    return
  }
  if (name === 'ascii' || name === 'agda' || name === 'row' || name === 'info' || name === 'logo' || name === 'svg' || name === 'png') opts[name] = true
  else if ((STYLES as readonly string[]).includes(name)) styles.push(name)
  else fail('option', { name, options: known })
}

// pictures

export interface Parsed {
  // one or two items, two are drawn as A ↦ B
  pictures: Item[][]
  opts: Options
  // lines that failed to parse
  errors: { text: string, message: string }[]
}

// the name word starting at i, braces kept whole
const nameWord = (cs: string[], i: number): string => {
  let w = ''
  let depth = 0
  for (let k = i; k < cs.length; k++) {
    const ch = cs[k]!
    if (ch === '{') depth++
    else if (ch === '}') depth--
    else if (depth === 0 && (/\s/u.test(ch) || ch === '(' || ch === '|')) break
    w += ch
  }
  return w
}

// where the first shape name starts, at bracket depth 0
const findName = (s: string): { at: number, word: string } | null => {
  const cs = [...s]
  let depth = 0
  let firstError: DiagramError | null = null
  for (let i = 0; i < cs.length; i++) {
    const ch = cs[i]!
    if (OPEN[ch]) depth++
    else if (CLOSE.has(ch)) depth--
    if (depth !== 0) continue
    const prev = cs[i - 1]
    if (prev !== undefined && !/[\s→(,↦]/u.test(prev)) continue
    if (!shapePrefix(cs.slice(i, i + 12).join(''))) continue
    const word = nameWord(cs, i)
    try {
      parseName(word)
      return { at: i, word }
    } catch (e) {
      if (!(e instanceof DiagramError)) throw e
      firstError ??= e
    }
  }
  if (firstError) throw firstError
  return null
}

// labels, | groups and options of an item
const fillItem = (item: Item, rest: string, opts: Options): void => {
  const groups = splitTop(rest, '|').map(g => {
    const kept: string[] = []
    for (const a of atoms(g)) {
      if (isOption(a)) applyOption(a, opts, item.styles)
      else kept.push(a)
    }
    return kept.join(' ')
  })
  const [base, ...extra] = groups.map(g => groupLabels(g))
  const s0 = item.suffix
  if (extra.length && (s0.kind === 'shape' || (s0.kind === 'view' && !s0.paste))) {
    if (base?.length) {
      if (item.envs.length && item.envs[0]) fail('env', { shape: item.shape, Shape: item.shape, n: '?', spaced: 'p q r s', letters: 'pqrs' })
      item.envs[0] = base
    }
    if (extra.length > 1) fail('groups')
    item.verts = vertNames(groups[1]!)
    return
  }
  if (base?.length) {
    if (item.envs.length && item.envs[0]) fail('env', { shape: item.shape, Shape: item.shape, n: '?', spaced: 'p q r s', letters: 'pqrs' })
    item.envs[0] = base
  }
  if (!extra.length) return
  const s = item.suffix
  if (s.kind === 'worm') {
    if (s.envs.length || item.envs.length > 1) fail('worm_groups')
    if (extra.length > 2) fail('worm_groups')
    if (!item.envs.length) item.envs[0] = null
    extra.forEach((g, i) => { item.envs[i + 1] = g.length ? g : null })
    return
  }
  const paste = s.kind === 'paste' ? s.paste : s.kind === 'view' ? s.paste : null
  if (!paste) return fail('groups')
  if (extra.length > paste.pieces.length) fail('groups')
  extra.forEach((g, i) => { if (g.length) paste.pieces[i]!.names = g })
}

const parseItem = (text: string, opts: Options): Item | null => {
  const found = findName(text)
  if (!found) return null
  // options before the name apply everywhere
  for (const a of atoms([...text].slice(0, found.at).join(''))) if (isOption(a)) applyOption(a, opts, opts.styles)
  const item = parseName(found.word)
  item.text = [...text].slice(found.at).join('').trim()
  fillItem(item, [...text].slice(found.at + [...found.word].length).join(''), opts)
  return item
}

// one picture per line, or continued
export const parsePoly = (input: string, base: Options = defaults()): Parsed => {
  const opts = { ...base, styles: [...base.styles] }
  const chunks: string[] = []
  let cur: string | null = null
  for (const raw of input.split('\n')) {
    const line = raw.replace(/^\s*--\s?/, '').trim()
    if (!line) {
      if (cur !== null) chunks.push(cur)
      cur = null
      continue
    }
    if (cur !== null && !balanced(cur)) {
      cur += ` ${line}`
      continue
    }
    let starts: boolean
    try {
      starts = findName(line) !== null
    } catch {
      starts = true
    }
    if (starts || cur === null) {
      if (cur !== null) chunks.push(cur)
      cur = line
    } else cur += ` ${line}`
  }
  if (cur !== null) chunks.push(cur)
  const pictures: Item[][] = []
  const errors: Parsed['errors'] = []
  for (const chunk of chunks) {
    try {
      const items: Item[] = []
      for (const part of splitTop(chunk, ',↦')) {
        const item = parseItem(part, opts)
        if (item) items.push(item)
        else {
          // a line of options only
          const as = atoms(part)
          if (as.length && as.every(isOption)) as.forEach(a => applyOption(a, opts, opts.styles))
          else if (as.length) fail('shape')
        }
      }
      for (let i = 0; i < items.length; i += 2) pictures.push(items.slice(i, i + 2))
    } catch (e) {
      if (!(e instanceof DiagramError)) throw e
      errors.push({ text: chunk, message: e.message })
    }
  }
  return { pictures, opts, errors }
}
