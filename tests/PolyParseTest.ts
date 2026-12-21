import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { fc } from './helpers/arb.ts'
import { atoms, groupLabels, parsePoly, toLabel } from '../scripts/lib/poly/parse.ts'
import { formatPoly, polyGrid, renderPoly } from '../scripts/lib/poly/index.ts'
import { Grid } from '../scripts/lib/turtle/grid.ts'
import { runLogo } from '../scripts/lib/turtle/logo.ts'
import { Turtle } from '../scripts/lib/turtle/turtle.ts'

describe('poly labels', () => {
  it('splits top-level atoms', () => {
    assert.deepEqual(atoms('p (ap f (x y)) {a : A} q'), ['p', '(ap f (x y))', '{a : A}', 'q'])
  })

  it('reads agda arguments as labels', () => {
    assert.deepEqual(groupLabels('(p) refl _ (sym p) p⁻¹ (sym (sym q)) {a b : El} (ap f (x y))'), [
      ['p', true], null, null, ['p', false], ['p', false], ['q', true], ['ap f (x y)', true]
    ])
  })

  it('folds spaces inside a label', () => {
    assert.deepEqual(toLabel('(  ap   f\n p )'), ['ap f p', true])
  })

  it('inverts twice to the same label', () => {
    fc.assert(fc.property(fc.stringMatching(/^[a-z][a-z0-9]{0,5}$/), w => {
      assert.deepEqual(toLabel(`sym (sym ${w})`), [w, true])
      assert.deepEqual(toLabel(`(sym ${w})⁻¹`), [w, true])
    }))
  })

  it('matches the = shorthand', () => {
    // args fold runs of spaces, so single spaces only
    const word = fc.stringMatching(/^[a-zA-Z][a-zA-Z0-9∙▸⊗.]{0,4}(?: [a-zA-Z0-9∙▸⊗.]{1,4}){0,2}$/)
    fc.assert(fc.property(fc.array(word, { minLength: 4, maxLength: 4 }), ws => {
      const args = renderPoly(`Square ${ws.map(w => `(${w})`).join(' ')}`)
      const short = renderPoly(`Square=${ws.map(w => `{${w}}`).join('')}`)
      assert.deepEqual(args.blocks, short.blocks)
      assert.deepEqual(args.errors, short.errors)
    }), { numRuns: 50 })
  })
})

describe('poly input', () => {
  it('puts | groups on pasted pieces', () => {
    const item = parsePoly('Square.1Square p q r s | a b c').pictures[0]![0]
    assert.equal(item!.suffix.kind, 'paste')
    if (item!.suffix.kind !== 'paste') return
    assert.deepEqual(item!.suffix.paste.pieces[0]!.names, [['a', true], ['b', true], ['c', true]])
    assert.equal(item!.envs[0]!.length, 4)
  })

  it('puts | groups on wormholes, empty ones keep defaults', () => {
    const item = parsePoly('Squareworm p q r s | | e f g h').pictures[0]![0]
    assert.equal(item!.envs.length, 3)
    assert.equal(item!.envs[1], null)
    assert.deepEqual(item!.envs[2], [['e', true], ['f', true], ['g', true], ['h', true]])
  })

  it('reads vertex names on shapes and views', () => {
    const item = parsePoly('Square p q r s | w (f x) _ z').pictures[0]![0]
    assert.deepEqual(item!.envs[0], [['p', true], ['q', true], ['r', true], ['s', true]])
    assert.deepEqual(item!.verts, ['w', 'f x', null, 'z'])
    assert.deepEqual(parsePoly('Hexagon0235 | a b c d e f').pictures[0]![0]!.verts, ['a', 'b', 'c', 'd', 'e', 'f'])
  })

  it('rejects two vertex groups', () => {
    assert.equal(parsePoly('Square p q r s | a b c d | e f g h').errors.length, 1)
  })

  it('draws vertex names in place of letters', () => {
    const r = renderPoly('Square p q r s | w (f x) _ z')
    assert.deepEqual(r.errors, [])
    const pic = r.blocks[0]!.join('\n')
    for (const v of ['w', 'f x', 'c₂', 'z']) assert.ok(pic.includes(v), v)
    assert.ok(!pic.includes('a₀'))
  })

  it('draws hidden vertices as (name) when named', () => {
    const named = renderPoly('Hexagon2350 p q r s t u | A B C D E F').blocks[0]!.join('\n')
    assert.ok(named.includes('(B)') && named.includes('(E)'))
    assert.ok(!renderPoly('Hexagon2350 p q r s t u').blocks[0]!.join('\n').includes('('))
  })

  it('rejects the wrong number of vertex names', () => {
    assert.equal(renderPoly('Square p q r s | a').errors.length, 1)
  })

  it('keeps global options global and styles per item', () => {
    const { pictures, opts } = parsePoly(':agda Square :ortho\nHexagon :ascii')
    assert.equal(opts.agda, true)
    assert.equal(opts.ascii, true)
    assert.deepEqual(pictures.map(p => p[0]!.styles), [['ortho'], []])
  })

  it('takes numeric options', () => {
    const { opts } = parsePoly('Square :indent=2 :chords=5 :wrap=10 :legend=6')
    assert.deepEqual([opts.indent, opts.chords, opts.wrap, opts.legend], [2, 5, 10, 6])
  })

  it('rejects unknown options', () => {
    assert.match(parsePoly('Square :fancy').errors[0]!.message, /unknown option :fancy/)
  })

  it('keeps the = shorthand', () => {
    const item = parsePoly("Square=pq-r'_").pictures[0]![0]
    assert.deepEqual(item!.envs[0], [['p', true], ['q', false], ["r'", true], null])
  })

  it('skips junk before the shape', () => {
    const { pictures } = parsePoly('foo : {a : A} (p : a ≡ a) → Bigon p p')
    assert.equal(pictures[0]![0]!.shape, 'Bigon')
    assert.deepEqual(pictures[0]![0]!.envs[0], [['p', true], ['p', true]])
  })

  it('continues a line with no shape', () => {
    const { pictures } = parsePoly('Square p q\n  r s\nBigon')
    assert.equal(pictures.length, 2)
    assert.equal(pictures[0]![0]!.envs[0]!.length, 4)
  })

  it('continues inside open brackets', () => {
    const { pictures } = parsePoly('Square (ap f\n Square) q r s')
    assert.equal(pictures.length, 1)
    assert.deepEqual(pictures[0]![0]!.envs[0]![0], ['ap f Square', true])
  })

  it('pairs with , or ↦', () => {
    assert.equal(parsePoly('Square, Square0122').pictures[0]!.length, 2)
    assert.equal(parsePoly('Square ↦ Square0122').pictures[0]!.length, 2)
  })

  it('reports unbalanced brackets', () => {
    assert.match(parsePoly('Square (p q r s').errors[0]!.message, /unbalanced/)
  })

  it('strips agda comment dashes', () => {
    assert.equal(parsePoly('-- Square p q r s').pictures.length, 1)
  })
})

describe('poly logo', () => {
  for (const name of ['Square', 'Hexagon.2Square', 'Squareworm', 'Bigon=pp0111', 'Square.03', 'Hexagon/03', 'Hexagon :ascii', 'Hexagon=pqq-r-rp0134']) {
    it(`replays ${name}`, () => {
      const picture = renderPoly(name).blocks[0]
      const turtle = new Turtle()
      turtle.joins = false
      runLogo(formatPoly(renderPoly(`${name} :logo`)), { turtle })
      assert.deepEqual(turtle.renderText({ mode: 'cells' }), picture)
    })
  }

  it('draws the same grid as its image', () => {
    for (const name of ['Square', 'Hexagon.2Square', 'Hexagon :ascii']) {
      const turtle = new Turtle()
      turtle.joins = false
      runLogo(formatPoly(renderPoly(`${name} :logo`)), { turtle })
      assert.equal(Grid.of(turtle).svg(), polyGrid(renderPoly(`${name} :png`)).svg(), name)
    }
  })

  it('keeps α≔(text) together as a legend label', () => {
    assert.deepEqual(groupLabels('α≔(X a u) q'), [['α≔X a u', true], ['q', true]])
  })
})
