import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { fc } from './helpers/arb.ts'
import { LogoError, runLogo, tokenize } from '../scripts/lib/turtle/logo.ts'
import { Grid } from '../scripts/lib/turtle/grid.ts'
import { Turtle } from '../scripts/lib/turtle/turtle.ts'

const draw = (src: string, mode?: 'auto' | 'cells' | 'braille') => runLogo(src).turtle.renderText({ mode })
const printed = (src: string) => runLogo(src).printed
const throws = (src: string, msg: RegExp) => assert.throws(() => runLogo(src), (e: unknown) => e instanceof LogoError && msg.test(e.message))

describe('logo', () => {
  it('draws a square with box corners', () => {
    assert.deepEqual(draw('repeat 4 [fd 3 rt 90]'), ['┌──┐', '│  │', '│  │', '└──┘'])
  })

  it('draws ascii corners', () => {
    assert.deepEqual(draw('ascii repeat 4 [fd 2 rt 90]'), ['+-+', '| |', '+-+'])
  })

  it('draws 45° lines with slashes', () => {
    assert.deepEqual(draw('setxy 2 2 setxy 4 0'), ['  X', ' / \\', '/   \\'])
  })

  it('uses braille off the grid', () => {
    const lines = draw('repeat 36 [fd 10 rt 10]')
    assert.ok(lines.length > 3)
    assert.ok(lines.join('').split('').every(ch => ch === ' ' || (ch >= '⠀' && ch <= '⣿')))
  })

  it('forces braille or cells', () => {
    assert.ok(/[⠀-⣿]/.test(draw('fd 4', 'braille').join('')))
    assert.throws(() => draw('rt 30 fd 4', 'cells'), /45° grid/)
  })

  it('counts with repcount', () => {
    assert.deepEqual(printed('repeat 3 [print repcount]'), ['1', '2', '3'])
  })

  it('runs procedures with output', () => {
    assert.deepEqual(printed('to fact :n\nif :n = 0 [output 1]\noutput :n * fact :n - 1\nend\nprint fact 5'), ['120'])
  })

  it('recurses into a tree', () => {
    const { turtle } = runLogo('to tree :n\nif :n < 2 [stop]\nfd :n lt 45 tree :n / 2 rt 90 tree :n / 2 lt 45 bk :n\nend\ntree 8')
    assert.ok(turtle.segs.length > 10)
    assert.equal(Math.round(turtle.x), 0)
    assert.equal(Math.round(turtle.y), 0)
  })

  it('keeps variables with make and local', () => {
    assert.deepEqual(printed('make "x 2 to f\nlocal "x make "x 5 print :x\nend\nf print :x'), ['5', '2'])
  })

  it('loops with for and while', () => {
    assert.deepEqual(printed('for [i 1 7 3] [print :i]'), ['1', '4', '7'])
    assert.deepEqual(printed('make "n 0 while [:n < 3] [make "n :n + 1] print :n'), ['3'])
  })

  it('works with lists and words', () => {
    assert.deepEqual(printed('show [a [b] c] print first [x y] print count "hello print (sum 1 2 3) print se [a] "b'), ['[a [b] c]', 'x', '5', '6', 'a b'])
  })

  it('puts infix before prefix calls', () => {
    assert.deepEqual(printed('print sum 2 3 * 4 print 2 - 3 print -3 + 1'), ['14', '-1', '-2'])
  })

  it('names the line of an error', () => {
    throws('fd 1\nfd', /^line 2: fd needs 1 input/)
    throws('foo 3', /I don't know how to foo/)
    throws('print :nope', /nope has no value/)
    throws('fd "x', /forward doesn't like x/)
    throws('to f\nfd 1', /f has no end/)
  })

  it('stops runaway programs', () => {
    throws('to f\nf\nend\nf', /too deep/)
    assert.throws(() => runLogo('forever [make "x 1]'), /steps/)
  })

  it('caps how big words and lists grow', () => {
    throws('make "x "ab repeat 40 [make "x word :x :x]', /word made something longer than 10000/)
    throws('make "x [a] repeat 25 [make "x se :x :x]', /sentence made something longer/)
    throws('label "' + 'x'.repeat(10001), /label made something longer/)
  })

  it('keeps hyphenated names and bar-quoted words', () => {
    assert.deepEqual(printed('to draw-it\nprint "|a b|\nend\ndraw-it'), ['a b'])
    assert.deepEqual(tokenize('a-b - c').map(t => t.kind), ['word', 'op', 'word'])
  })

  it('writes labels and arrows', () => {
    assert.deepEqual(draw('rt 90 fd 4 arrow pu fd 2 label "hi'), ['────→ hi'])
  })

  it('round-trips through its logo', () => {
    const progs = ['repeat 4 [fd 3 rt 90] label "x', 'setpen "double repeat 4 [fd 2 rt 90] pu setxy 5 0 pd setpen "dots fd 3 arrow', 'setxy 3 3 setxy 6 0 setglyph "* setx 10']
    for (const p of progs) {
      const first = runLogo(p).turtle
      assert.deepEqual(runLogo(first.toLogo()).turtle.renderText(), first.renderText(), p)
    }
  })

  it('round-trips plotted cells', () => {
    const t = new Turtle()
    t.joins = false
    for (let c = 0; c < 4; c++) t.plot(0, c, 'h')
    t.head(0, 4, 90)
    t.write(1, 0, 'a₀')
    for (let r = 2; r < 4; r++) t.plot(r, 1, 'v')
    assert.deepEqual(runLogo(t.toLogo()).turtle.renderText(), t.renderText())
  })

  it('makes svg', () => {
    const svg = runLogo('setpencolor "red fd 10 label "x').turtle.svg()
    assert.match(svg, /^<svg/)
    assert.match(svg, /<line [^>]*stroke="red"/)
    assert.match(svg, /<text [^>]*>x<\/text>/)
  })

  it('draws plotted cells in svg', () => {
    const t = new Turtle()
    t.plot(0, 0, 'v')
    assert.match(t.svg(), /<line /)
  })

  it('makes grid svg', () => {
    const t = new Turtle()
    t.joins = false
    for (let c = 0; c < 3; c++) t.plot(0, c, 'h')
    t.head(0, 3, 90)
    t.write(0, 5, 'a₀')
    const svg = Grid.of(t).svg()
    // one run of text, lines and a head
    assert.match(svg, /<path d="M15 30L20 30M15 30L10 30/)
    assert.match(svg, /<polygon /)
    assert.match(svg, /<text x="60" [^>]*textLength="20">a₀<\/text>/)
    assert.doesNotMatch(svg, />→</)
  })

  it('pastes grids side by side', () => {
    const g = Grid.row([Grid.text(['ab']), Grid.text(['c'])], 1)
    assert.equal(g.canvas.render().join('\n'), 'ab c')
  })

  it('comes home after a square', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 200 }), fc.integer({ min: 0, max: 359 }), (n, h) => {
      const t = runLogo(`seth ${h} repeat 4 [fd ${n} rt 90]`).turtle
      return Math.abs(t.x) < 1e-6 && Math.abs(t.y) < 1e-6 && t.heading === h
    }))
  })
})
