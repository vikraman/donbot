// a small logo (ucblogo subset) driving a turtle

import { Turtle, TurtleError, type Pen } from './turtle.ts'

export class LogoError extends Error {}

export type Value = number | string | Value[]

type Kind = 'num' | 'word' | 'quote' | 'var' | 'op' | 'neg' | '[' | ']' | '(' | ')'
interface Token { kind: Kind, text: string, line: number }

export const LOGO_LIMITS = { steps: 200000, depth: 500, ms: 1000, printed: 200, size: 10000 }

// tokens

const DELIM = /[\s[\]();]/u
const OPS = new Set(['+', '-', '*', '/', '=', '<', '>', '<=', '>=', '<>'])

export const tokenize = (src: string, line0 = 1): Token[] => {
  const out: Token[] = []
  let i = 0
  let line = line0
  const chars = [...src]
  const at = (k: number) => chars[k] ?? ''
  // spaces before the current char
  const spaced = (k: number) => k === 0 || /[\s[(]/u.test(at(k - 1))
  // a word, |bars| keep anything
  const readWord = (k: number): [string, number] => {
    let s = ''
    while (k < chars.length) {
      const ch = at(k)
      if (ch === '|') {
        const end = chars.indexOf('|', k + 1)
        if (end < 0) throw new LogoError(`line ${line}: unclosed |`)
        s += chars.slice(k + 1, end).join('')
        k = end + 1
        continue
      }
      if (DELIM.test(ch)) break
      if ('+*/=<>'.includes(ch)) break
      if (ch === '-' && !(s && /\p{L}/u.test(at(k + 1)))) break
      s += ch
      k++
    }
    return [s, k]
  }
  while (i < chars.length) {
    const ch = at(i)
    if (ch === '\n') { line++; i++; continue }
    if (/\s/u.test(ch)) { i++; continue }
    if (ch === ';') {
      while (i < chars.length && at(i) !== '\n') i++
      continue
    }
    if ('[]()'.includes(ch)) {
      out.push({ kind: ch as Kind, text: ch, line })
      i++
      continue
    }
    if (ch === '"') {
      let s = ''
      let k = i + 1
      while (k < chars.length && !/[\s[\]()]/u.test(at(k))) {
        if (at(k) === '|') {
          const end = chars.indexOf('|', k + 1)
          if (end < 0) throw new LogoError(`line ${line}: unclosed |`)
          s += chars.slice(k + 1, end).join('')
          k = end + 1
        } else s += at(k++)
      }
      out.push({ kind: 'quote', text: s, line })
      i = k
      continue
    }
    if (ch === ':') {
      const [s, k] = readWord(i + 1)
      if (!s) throw new LogoError(`line ${line}: : needs a name`)
      out.push({ kind: 'var', text: s.toLowerCase(), line })
      i = k
      continue
    }
    const num = /^(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/i.exec(chars.slice(i, i + 40).join(''))
    if (num && !/[\p{L}_]/u.test(at(i + num[0].length))) {
      out.push({ kind: 'num', text: num[0], line })
      i += num[0].length
      continue
    }
    if (ch === '-' && spaced(i) && at(i + 1) && !/\s/u.test(at(i + 1))) {
      out.push({ kind: 'neg', text: '-', line })
      i++
      continue
    }
    const two = ch + at(i + 1)
    if (OPS.has(two)) {
      out.push({ kind: 'op', text: two, line })
      i += 2
      continue
    }
    if (OPS.has(ch)) {
      out.push({ kind: 'op', text: ch, line })
      i++
      continue
    }
    const [s, k] = readWord(i)
    if (!s) throw new LogoError(`line ${line}: unexpected ${ch}`)
    out.push({ kind: 'word', text: s, line })
    i = k
  }
  return out
}

// lists keep their tokens for running
const SOURCE = new WeakMap<Value[], Token[]>()

const listOf = (tokens: Token[], from: number): [Value[], number] => {
  const items: Value[] = []
  let i = from
  while (i < tokens.length && tokens[i]!.kind !== ']') {
    const t = tokens[i]!
    if (t.kind === '[') {
      const [sub, j] = listOf(tokens, i + 1)
      items.push(sub)
      i = j + 1
      continue
    }
    if (t.kind === ']' || t.kind === ')') break
    items.push(t.kind === 'num' ? Number(t.text) : t.kind === 'quote' ? `"${t.text}` : t.kind === 'var' ? `:${t.text}` : t.text)
    i++
  }
  if (i >= tokens.length) throw new LogoError(`line ${tokens[from - 1]?.line ?? '?'}: unclosed [`)
  SOURCE.set(items, tokens.slice(from, i))
  return [items, i]
}

// printing

export const show = (v: Value, top = true): string => {
  if (Array.isArray(v)) {
    const inner = v.map(x => show(x, false)).join(' ')
    return top ? inner : `[${inner}]`
  }
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(Number(v.toPrecision(12)))
  return v
}

const bracketed = (v: Value): string => Array.isArray(v) ? `[${show(v)}]` : show(v)

// procedures

interface Proc { name: string, params: string[], body: Token[] }

class Stop extends Error {}
class Output extends Error {
  value: Value
  constructor (value: Value) {
    super('output')
    this.value = value
  }
}

type Args = Value[]
interface Builtin { arity: number, fn: (args: Args, it: Interp, at: Token) => Value | undefined, variadic?: boolean }

const BOOL = (b: boolean): string => b ? 'true' : 'false'

class Interp {
  procs = new Map<string, Proc>()
  globals = new Map<string, Value>()
  frames: Map<string, Value>[] = []
  repcounts: number[] = []
  steps = 0
  depth = 0
  deadline: number
  turtle: Turtle
  limits: typeof LOGO_LIMITS

  constructor (turtle: Turtle, limits = LOGO_LIMITS) {
    this.turtle = turtle
    this.limits = limits
    this.deadline = Date.now() + limits.ms
  }

  fail (at: Token | undefined, msg: string): never {
    throw new LogoError(at ? `line ${at.line}: ${msg}` : msg)
  }

  print (s: string): void {
    const out = this.turtle.printed
    if (out.length >= this.limits.printed) this.fail(undefined, `more than ${this.limits.printed} printed lines`)
    out.push(s.length > 2000 ? `${s.slice(0, 2000)}…` : s)
  }

  tick (at: Token): void {
    if (++this.steps > this.limits.steps) this.fail(at, `stopped after ${this.limits.steps} steps`)
    if ((this.steps & 1023) === 0 && Date.now() > this.deadline) this.fail(at, `stopped after ${this.limits.ms}ms`)
  }

  num (v: Value | undefined, at: Token, who: string): number {
    const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
    if (!Number.isFinite(n)) this.fail(at, `${who} doesn't like ${v === undefined ? 'nothing' : bracketed(v)} as input`)
    return n
  }

  bool (v: Value | undefined, at: Token, who: string): boolean {
    if (typeof v === 'string' && /^(true|false)$/i.test(v)) return v.toLowerCase() === 'true'
    return this.fail(at, `${who} doesn't like ${v === undefined ? 'nothing' : bracketed(v)} as input`)
  }

  list (v: Value | undefined, at: Token, who: string): Value[] {
    if (!Array.isArray(v)) this.fail(at, `${who} wants a list, not ${v === undefined ? 'nothing' : bracketed(v)}`)
    return v
  }

  lookup (name: string, at: Token): Value {
    for (let i = this.frames.length - 1; i >= 0; i--) {
      const v = this.frames[i]!.get(name)
      if (v !== undefined) return v
    }
    const g = this.globals.get(name)
    if (g === undefined) this.fail(at, `${name} has no value`)
    return g
  }

  assign (name: string, v: Value): void {
    for (let i = this.frames.length - 1; i >= 0; i--) {
      if (this.frames[i]!.has(name)) {
        this.frames[i]!.set(name, v)
        return
      }
    }
    this.globals.set(name, v)
  }

  // pull out to … end
  define (tokens: Token[]): Token[] {
    const rest: Token[] = []
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i]!
      if (t.kind !== 'word' || t.text.toLowerCase() !== 'to') {
        rest.push(t)
        continue
      }
      const name = tokens[i + 1]
      if (name?.kind !== 'word') this.fail(t, 'to needs a procedure name')
      const lname = name.text.toLowerCase()
      if (BUILTINS.has(lname)) this.fail(name, `${lname} is already a primitive`)
      const params: string[] = []
      let j = i + 2
      while (tokens[j]?.kind === 'var' && tokens[j]!.line === name.line) params.push(tokens[j++]!.text)
      const body: Token[] = []
      while (j < tokens.length && !(tokens[j]!.kind === 'word' && tokens[j]!.text.toLowerCase() === 'end')) {
        if (tokens[j]!.kind === 'word' && tokens[j]!.text.toLowerCase() === 'to') this.fail(tokens[j], "can't define a procedure inside another")
        body.push(tokens[j++]!)
      }
      if (j >= tokens.length) this.fail(t, `${lname} has no end`)
      this.procs.set(lname, { name: lname, params, body })
      i = j
    }
    return rest
  }

  // the last instruction may output
  run (tokens: Token[], wantValue = false): Value | undefined {
    const r = { tokens, pos: 0 }
    let value: Value | undefined
    while (r.pos < tokens.length) {
      const at = tokens[r.pos]!
      value = this.expr(r)
      if (value !== undefined && (!wantValue || r.pos < tokens.length)) this.fail(at, `you don't say what to do with ${bracketed(value)}`)
    }
    return value
  }

  runList (v: Value, at: Token, wantValue = false): Value | undefined {
    const list = this.list(v, at, 'run')
    return this.run(SOURCE.get(list) ?? tokenize(list.map(x => bracketed(x)).join(' '), at.line), wantValue)
  }

  expr (r: Reader): Value | undefined {
    let left = this.additive(r)
    while (r.tokens[r.pos]?.kind === 'op' && ['=', '<', '>', '<=', '>=', '<>'].includes(r.tokens[r.pos]!.text)) {
      const op = r.tokens[r.pos++]!
      const right = this.additive(r)
      left = compare(this, op, left, right)
    }
    return left
  }

  additive (r: Reader): Value | undefined {
    let left = this.multiplicative(r)
    while (r.tokens[r.pos]?.kind === 'op' && ['+', '-'].includes(r.tokens[r.pos]!.text)) {
      const op = r.tokens[r.pos++]!
      const a = this.num(left, op, op.text)
      const b = this.num(this.multiplicative(r), op, op.text)
      left = op.text === '+' ? a + b : a - b
    }
    return left
  }

  multiplicative (r: Reader): Value | undefined {
    let left = this.unary(r)
    while (r.tokens[r.pos]?.kind === 'op' && ['*', '/'].includes(r.tokens[r.pos]!.text)) {
      const op = r.tokens[r.pos++]!
      const a = this.num(left, op, op.text)
      const b = this.num(this.unary(r), op, op.text)
      if (op.text === '/' && b === 0) this.fail(op, "can't divide by zero")
      left = op.text === '*' ? a * b : a / b
    }
    return left
  }

  unary (r: Reader): Value | undefined {
    const t = r.tokens[r.pos]
    if (t?.kind === 'neg') {
      r.pos++
      return -this.num(this.unary(r), t, '-')
    }
    return this.primary(r)
  }

  primary (r: Reader): Value | undefined {
    const t = r.tokens[r.pos]
    if (!t) return this.fail(r.tokens[r.pos - 1], 'not enough inputs')
    this.tick(t)
    r.pos++
    switch (t.kind) {
      case 'num': return Number(t.text)
      case 'quote': return t.text
      case 'var': return this.lookup(t.text, t)
      case '[': {
        const [list, end] = listOf(r.tokens, r.pos)
        r.pos = end + 1
        return list
      }
      case '(': {
        const head = r.tokens[r.pos]
        let v: Value | undefined
        if (head?.kind === 'word' && this.callable(head.text)) {
          r.pos++
          v = this.call(head, r, true)
        } else v = this.expr(r)
        if (r.tokens[r.pos]?.kind !== ')') this.fail(t, 'missing )')
        r.pos++
        return v
      }
      case 'word': return this.call(t, r, false)
      default: return this.fail(t, `unexpected ${t.text}`)
    }
  }

  callable (name: string): boolean {
    const n = name.toLowerCase()
    return BUILTINS.has(n) || this.procs.has(n)
  }

  call (t: Token, r: Reader, paren: boolean): Value | undefined {
    const name = t.text.toLowerCase()
    const builtin = BUILTINS.get(name)
    const proc = this.procs.get(name)
    if (!builtin && !proc) this.fail(t, `I don't know how to ${t.text}`)
    const arity = builtin ? builtin.arity : proc!.params.length
    const args: Value[] = []
    const ended = () => {
      const k = r.tokens[r.pos]?.kind
      return k === undefined || k === ')' || k === ']'
    }
    if (paren && (builtin?.variadic || !builtin)) {
      while (!ended()) args.push(this.input(r, t))
    } else {
      for (let i = 0; i < arity; i++) {
        if (ended()) this.fail(t, `${name} needs ${arity} input${arity === 1 ? '' : 's'}`)
        args.push(this.input(r, t))
      }
    }
    if (builtin) return builtin.fn(args, this, t)
    if (args.length !== arity) this.fail(t, `${name} needs ${arity} input${arity === 1 ? '' : 's'}`)
    return this.invoke(proc!, args, t)
  }

  input (r: Reader, t: Token): Value {
    const v = this.expr(r)
    if (v === undefined) this.fail(t, `${t.text.toLowerCase()} got no value as input`)
    return v
  }

  invoke (proc: Proc, args: Value[], at: Token): Value | undefined {
    if (++this.depth > this.limits.depth) this.fail(at, `too deep, more than ${this.limits.depth} calls`)
    this.frames.push(new Map(proc.params.map((p, i) => [p, args[i]!])))
    try {
      this.run(proc.body)
      return undefined
    } catch (e) {
      if (e instanceof Stop) return undefined
      if (e instanceof Output) return e.value
      throw e
    } finally {
      this.frames.pop()
      this.depth--
    }
  }
}

interface Reader { tokens: Token[], pos: number }

const equal = (a: Value, b: Value): boolean => {
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => equal(x, b[i]!))
  }
  const na = Number(a)
  const nb = Number(b)
  if (a !== '' && b !== '' && Number.isFinite(na) && Number.isFinite(nb)) return na === nb
  return String(a).toLowerCase() === String(b).toLowerCase()
}

const compare = (it: Interp, op: Token, l: Value | undefined, r: Value | undefined): Value => {
  if (op.text === '=' || op.text === '<>') {
    if (l === undefined || r === undefined) it.fail(op, `${op.text} needs 2 inputs`)
    return BOOL(equal(l, r) === (op.text === '='))
  }
  const a = it.num(l, op, op.text)
  const b = it.num(r, op, op.text)
  return BOOL(op.text === '<' ? a < b : op.text === '>' ? a > b : op.text === '<=' ? a <= b : a >= b)
}

// builtins

const BUILTINS = new Map<string, Builtin>()

const def = (names: string, arity: number, fn: Builtin['fn'], variadic = false): void => {
  for (const n of names.split(' ')) BUILTINS.set(n, { arity, fn, variadic })
}

const rad = (d: number) => d * Math.PI / 180
const deg = (r: number) => r * 180 / Math.PI

const COLORS = ['black', 'blue', 'green', 'cyan', 'red', 'magenta', 'yellow', 'white', 'brown', 'tan', 'forestgreen', 'aqua', 'salmon', 'purple', 'orange', 'grey']

const color = (v: Value, it: Interp, at: Token): string => {
  if (Array.isArray(v)) {
    const [r, g, b] = v.map(x => Math.max(0, Math.min(255, Math.round(it.num(x, at, 'setpencolor')))))
    return `rgb(${r ?? 0},${g ?? 0},${b ?? 0})`
  }
  if (typeof v === 'number') return COLORS[Math.abs(Math.round(v)) % COLORS.length]!
  if (!/^[a-z]+$|^#[0-9a-f]{3,8}$/i.test(v)) it.fail(at, `setpencolor doesn't know ${v}`)
  return v
}

const pens: Record<string, Pen> = { line: 'line', double: 'double', dots: 'dots', dotted: 'dots', erase: 'erase' }

const point = (v: Value, it: Interp, at: Token, who: string): [number, number] => {
  const l = it.list(v, at, who)
  if (l.length !== 2) it.fail(at, `${who} wants [x y]`)
  return [it.num(l[0], at, who), it.num(l[1], at, who)]
}

// turtle
def('forward fd', 1, ([n], it, at) => { it.turtle.forward(it.num(n, at, 'forward')); return undefined })
def('back bk', 1, ([n], it, at) => { it.turtle.back(it.num(n, at, 'back')); return undefined })
def('right rt', 1, ([n], it, at) => { it.turtle.right(it.num(n, at, 'right')); return undefined })
def('left lt', 1, ([n], it, at) => { it.turtle.left(it.num(n, at, 'left')); return undefined })
def('penup pu', 0, (_, it) => { it.turtle.penUp(); return undefined })
def('pendown pd', 0, (_, it) => { it.turtle.penDown(); return undefined })
def('home', 0, (_, it) => { it.turtle.home(); return undefined })
def('clearscreen cs', 0, (_, it) => { it.turtle.clear(); return undefined })
def('clean', 0, (_, it) => {
  const { x, y, heading } = it.turtle
  it.turtle.clear()
  it.turtle.x = x
  it.turtle.y = y
  it.turtle.heading = heading
  return undefined
})
def('setxy', 2, ([x, y], it, at) => { it.turtle.setXY(it.num(x, at, 'setxy'), it.num(y, at, 'setxy')); return undefined })
def('setx', 1, ([x], it, at) => { it.turtle.setXY(it.num(x, at, 'setx'), it.turtle.y); return undefined })
def('sety', 1, ([y], it, at) => { it.turtle.setXY(it.turtle.x, it.num(y, at, 'sety')); return undefined })
def('setpos', 1, ([p], it, at) => { it.turtle.setXY(...point(p!, it, at, 'setpos')); return undefined })
def('setheading seth', 1, ([a], it, at) => { it.turtle.setHeading(it.num(a, at, 'setheading')); return undefined })
def('pos', 0, (_, it) => [it.turtle.x, it.turtle.y])
def('xcor', 0, (_, it) => it.turtle.x)
def('ycor', 0, (_, it) => it.turtle.y)
def('heading', 0, (_, it) => it.turtle.heading)
def('towards', 1, ([p], it, at) => {
  const [x, y] = point(p!, it, at, 'towards')
  return (deg(Math.atan2(x - it.turtle.x, y - it.turtle.y)) + 360) % 360
})
def('distance', 1, ([p], it, at) => {
  const [x, y] = point(p!, it, at, 'distance')
  return Math.hypot(x - it.turtle.x, y - it.turtle.y)
})
def('hideturtle ht showturtle st', 0, () => undefined)
def('label', 1, ([v], it, at) => { it.turtle.label(capped(show(v!), it, at, 'label')); return undefined })
def('arrow', 0, (_, it) => { it.turtle.arrow(); return undefined })
def('cell', 0, (_, it) => { it.turtle.cell(); return undefined })
def('ascii', 0, (_, it) => { it.turtle.useAscii(); return undefined })
def('setpen', 1, ([v], it, at) => {
  const p = pens[show(v!).toLowerCase()]
  if (!p) return it.fail(at, `setpen wants one of ${Object.keys(pens).join(' ')}`)
  it.turtle.setPen(p)
  return undefined
})
def('setglyph', 1, ([v], it, at) => {
  const g = show(v!)
  if ([...g].length !== 1) it.fail(at, 'setglyph wants one character')
  it.turtle.setPen({ glyph: g })
  return undefined
})
def('penerase pe', 0, (_, it) => { it.turtle.setPen('erase'); return undefined })
def('penpaint ppt', 0, (_, it) => { it.turtle.setPen('line'); return undefined })
def('setpencolor setpc', 1, ([v], it, at) => { it.turtle.color = color(v!, it, at); return undefined })
def('setpensize setpenwidth setwidth', 1, ([v], it, at) => {
  it.turtle.size = Math.max(0.5, Math.min(20, it.num(Array.isArray(v) ? v[0] : v, at, 'setpensize')))
  return undefined
})

// control
def('repeat', 2, ([n, body], it, at) => {
  const times = Math.floor(it.num(n, at, 'repeat'))
  for (let i = 1; i <= times; i++) {
    it.repcounts.push(i)
    try { it.runList(body!, at) } finally { it.repcounts.pop() }
  }
  return undefined
})
def('repcount', 0, (_, it) => it.repcounts.at(-1) ?? -1)
def('forever', 1, ([body], it, at) => {
  for (let i = 1; ; i++) {
    it.repcounts.push(i)
    try { it.runList(body!, at) } finally { it.repcounts.pop() }
  }
})
def('for', 2, ([spec, body], it, at) => {
  const tokens = SOURCE.get(it.list(spec, at, 'for')) ?? tokenize(show(spec!), at.line)
  const name = tokens[0]
  if (name?.kind !== 'word') return it.fail(at, 'for wants [name start end step]')
  const r = { tokens, pos: 1 }
  const from = it.num(it.expr(r), at, 'for')
  const to = it.num(it.expr(r), at, 'for')
  const step = r.pos < tokens.length ? it.num(it.expr(r), at, 'for') : from <= to ? 1 : -1
  if (step === 0) it.fail(at, 'for step is 0')
  const v = name.text.toLowerCase()
  it.frames.push(new Map())
  try {
    for (let x = from; step > 0 ? x <= to : x >= to; x += step) {
      it.frames.at(-1)!.set(v, x)
      it.runList(body!, at)
    }
  } finally { it.frames.pop() }
  return undefined
})
def('while', 2, ([cond, body], it, at) => {
  while (it.bool(it.runList(cond!, at, true), at, 'while')) it.runList(body!, at)
  return undefined
})
def('if', 2, ([c, body], it, at) => it.bool(c, at, 'if') ? it.runList(body!, at, true) : undefined)
def('ifelse', 3, ([c, a, b], it, at) => it.runList(it.bool(c, at, 'ifelse') ? a! : b!, at, true))
def('run', 1, ([body], it, at) => it.runList(body!, at, true))
def('stop', 0, (_, it, at) => {
  if (!it.frames.length) it.fail(at, 'stop outside a procedure')
  throw new Stop()
})
def('output op', 1, ([v], it, at) => {
  if (!it.frames.length) it.fail(at, 'output outside a procedure')
  throw new Output(v!)
})
def('make', 2, ([n, v], it) => { it.assign(show(n!).toLowerCase(), v!); return undefined })
def('name', 2, ([v, n], it) => { it.assign(show(n!).toLowerCase(), v!); return undefined })
def('local', 1, ([n], it, at) => {
  const frame = it.frames.at(-1)
  if (!frame) return it.fail(at, 'local outside a procedure')
  for (const x of Array.isArray(n) ? n : [n!]) frame.set(show(x).toLowerCase(), [])
  return undefined
})
def('thing', 1, ([n], it, at) => it.lookup(show(n!).toLowerCase(), at))
def('print pr', 1, (args, it) => { it.print(args.map(x => show(x)).join(' ')); return undefined }, true)
def('show', 1, (args, it) => { it.print(args.map(bracketed).join(' ')); return undefined }, true)
def('type', 1, (args, it) => { it.print(args.map(x => show(x)).join('')); return undefined }, true)

// arithmetic
const fold = (names: string, f: (a: number, b: number) => number, unit: number) =>
  def(names, 2, (args, it, at) => args.map(x => it.num(x, at, names.split(' ')[0]!)).reduce(f, unit), true)
fold('sum', (a, b) => a + b, 0)
fold('product', (a, b) => a * b, 1)
def('difference', 2, ([a, b], it, at) => it.num(a, at, 'difference') - it.num(b, at, 'difference'))
def('quotient', 2, ([a, b], it, at) => {
  const d = it.num(b, at, 'quotient')
  if (d === 0) it.fail(at, "can't divide by zero")
  return it.num(a, at, 'quotient') / d
})
def('remainder modulo', 2, ([a, b], it, at) => {
  const d = it.num(b, at, 'remainder')
  if (d === 0) it.fail(at, "can't divide by zero")
  return it.num(a, at, 'remainder') % d
})
def('power', 2, ([a, b], it, at) => it.num(a, at, 'power') ** it.num(b, at, 'power'))
def('minus', 1, ([a], it, at) => -it.num(a, at, 'minus'))
def('abs', 1, ([a], it, at) => Math.abs(it.num(a, at, 'abs')))
def('int', 1, ([a], it, at) => Math.trunc(it.num(a, at, 'int')))
def('round', 1, ([a], it, at) => Math.round(it.num(a, at, 'round')))
def('sqrt', 1, ([a], it, at) => {
  const x = it.num(a, at, 'sqrt')
  if (x < 0) it.fail(at, "sqrt doesn't like negative numbers")
  return Math.sqrt(x)
})
def('sin', 1, ([a], it, at) => Math.sin(rad(it.num(a, at, 'sin'))))
def('cos', 1, ([a], it, at) => Math.cos(rad(it.num(a, at, 'cos'))))
def('tan', 1, ([a], it, at) => Math.tan(rad(it.num(a, at, 'tan'))))
def('arctan', 1, ([a], it, at) => deg(Math.atan(it.num(a, at, 'arctan'))))
def('exp', 1, ([a], it, at) => Math.exp(it.num(a, at, 'exp')))
def('ln', 1, ([a], it, at) => Math.log(it.num(a, at, 'ln')))
def('pi', 0, () => Math.PI)
def('random', 1, ([n], it, at) => Math.floor(Math.random() * Math.max(1, Math.floor(it.num(n, at, 'random')))))

// logic
def('true', 0, () => 'true')
def('false', 0, () => 'false')
def('and', 2, (args, it, at) => BOOL(args.every(x => it.bool(x, at, 'and'))), true)
def('or', 2, (args, it, at) => BOOL(args.some(x => it.bool(x, at, 'or'))), true)
def('not', 1, ([a], it, at) => BOOL(!it.bool(a, at, 'not')))
def('equalp equal?', 2, ([a, b]) => BOOL(equal(a!, b!)))
def('lessp less?', 2, ([a, b], it, at) => BOOL(it.num(a, at, 'lessp') < it.num(b, at, 'lessp')))
def('greaterp greater?', 2, ([a, b], it, at) => BOOL(it.num(a, at, 'greaterp') > it.num(b, at, 'greaterp')))
def('numberp number?', 1, ([a]) => BOOL(typeof a === 'number' || (typeof a === 'string' && a.trim() !== '' && Number.isFinite(Number(a)))))
def('wordp word?', 1, ([a]) => BOOL(!Array.isArray(a)))
def('listp list?', 1, ([a]) => BOOL(Array.isArray(a)))
def('emptyp empty?', 1, ([a]) => BOOL(Array.isArray(a) ? a.length === 0 : show(a!) === ''))
def('memberp member?', 2, ([a, b]) => BOOL(Array.isArray(b) ? b.some(x => equal(x, a!)) : show(b!).includes(show(a!))))

// words and lists
const chars = (v: Value): string[] => [...show(v)]
def('first', 1, ([a], it, at) => {
  const xs = Array.isArray(a) ? a : chars(a!)
  if (!xs.length) it.fail(at, 'first of empty')
  return xs[0]!
})
def('last', 1, ([a], it, at) => {
  const xs = Array.isArray(a) ? a : chars(a!)
  if (!xs.length) it.fail(at, 'last of empty')
  return xs.at(-1)!
})
def('butfirst bf', 1, ([a], it, at) => {
  if (Array.isArray(a)) {
    if (!a.length) it.fail(at, 'butfirst of empty')
    return a.slice(1)
  }
  return chars(a!).slice(1).join('')
})
def('butlast bl', 1, ([a], it, at) => {
  if (Array.isArray(a)) {
    if (!a.length) it.fail(at, 'butlast of empty')
    return a.slice(0, -1)
  }
  return chars(a!).slice(0, -1).join('')
})
def('item', 2, ([n, a], it, at) => {
  const xs = Array.isArray(a) ? a : chars(a!)
  const i = it.num(n, at, 'item')
  if (!Number.isInteger(i) || i < 1 || i > xs.length) it.fail(at, `item ${i} is out of range`)
  return xs[i - 1]!
})
def('count', 1, ([a]) => Array.isArray(a) ? a.length : chars(a!).length)
// growth stays bounded
const capped = <T extends Value[] | string>(v: T, it: Interp, at: Token, who: string): T => {
  if (v.length > it.limits.size) it.fail(at, `${who} made something longer than ${it.limits.size}`)
  return v
}
const sizeOf = (v: Value | undefined): number => Array.isArray(v) || typeof v === 'string' ? v.length : 1
def('list', 2, (args, it, at) => capped(args, it, at, 'list'), true)
def('sentence se', 2, (args, it, at) => {
  if (args.reduce<number>((n, x) => n + sizeOf(x), 0) > it.limits.size) it.fail(at, `sentence made something longer than ${it.limits.size}`)
  return args.flatMap(x => Array.isArray(x) ? x : [x])
}, true)
def('word', 2, (args, it, at) => {
  if (args.reduce<number>((n, x) => n + (Array.isArray(x) ? it.limits.size : show(x).length), 0) > it.limits.size) it.fail(at, `word made something longer than ${it.limits.size}`)
  return args.map(x => show(x)).join('')
}, true)
def('fput', 2, ([a, b], it, at) => capped([a!, ...it.list(b, at, 'fput')], it, at, 'fput'))
def('lput', 2, ([a, b], it, at) => capped([...it.list(b, at, 'lput'), a!], it, at, 'lput'))
def('pick', 1, ([a], it, at) => {
  const xs = Array.isArray(a) ? a : chars(a!)
  if (!xs.length) it.fail(at, 'pick from empty')
  return xs[Math.floor(Math.random() * xs.length)]!
})

export const PRIMITIVES = [...BUILTINS.keys()].sort()

export interface LogoRun {
  turtle: Turtle
  printed: string[]
}

// runs a program, the turtle keeps what was drawn on errors
export const runLogo = (src: string, { turtle = new Turtle(), limits = LOGO_LIMITS }: { turtle?: Turtle, limits?: typeof LOGO_LIMITS } = {}): LogoRun => {
  const it = new Interp(turtle, limits)
  try {
    it.run(it.define(tokenize(src)))
  } catch (e) {
    if (e instanceof Stop || e instanceof Output) throw new LogoError('stop/output outside a procedure')
    if (e instanceof TurtleError) throw new LogoError(e.message)
    if (e instanceof RangeError) throw new LogoError('too deep')
    throw e
  }
  return { turtle, printed: turtle.printed }
}
