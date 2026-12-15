import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { setupRobot, chat } from './helpers/setup.ts'
import { settle } from './helpers/fakes.ts'

const SQUARE = [
  'b₁ ──q₁──→ c₂',
  '↑          ↑',
  'p₀   □     r₂',
  '│          │',
  'a₀ ──s₃──→ d₃'
]

const fence = (lines: string[]) => `\`\`\`\n${lines.join('\n')}\n\`\`\``

describe('Poly', () => {
  const state = setupRobot('Poly.ts')

  it('draws in a code block', async () => {
    const { sent, ask } = chat(state)
    await ask('poly Square')
    await settle()
    assert.deepEqual(sent, [fence(SQUARE)])
  })

  it('formats agda comments', async () => {
    const { sent, ask } = chat(state)
    await ask('poly Square :agda')
    await settle()
    assert.deepEqual(sent, [fence([...SQUARE.map(l => `-- ${l}`), '--'])])
  })

  it('attaches big pictures', async () => {
    const { sent, ask } = chat(state)
    const long = (s: string) => `(${s} with a very long label that keeps on going and going and going and going and going and going and going on and on)`
    await ask(`poly Square p ${long('q')} r ${long('s')}`)
    await settle()
    assert.equal(sent.length, 1)
    assert.match(sent[0]!, /attached/)
    assert.doesNotMatch(sent[0]!, /```/)
  })

  it('reads a pasted agda signature', async () => {
    const { sent, ask } = chat(state)
    await ask('poly σ▸-⊗ : {a b : El} (s : a ≡ b) (w c : El)\n  → Hexagon₀₂₃₅ (α a w) (ap f p) (σ s w)\n                (ap g q) (α b w) (ap h t)')
    await settle()
    assert.equal(sent.length, 1)
    const text = sent[0]!
    assert.match(text, /c₂ ──σ s w───→ d₃/)
    assert.match(text, /α a w ∙ ap f p │\s+₀₂₃₅\s+│ α b w ∙ ap g q/)
    assert.match(text, /a₀ ──ap h t──→ f₅/)
  })

  it('reports a bad name and still draws the good one', async () => {
    const { sent, ask } = chat(state)
    await ask('poly Squarex\nSquare')
    await settle()
    assert.equal(sent.length, 1)
    const [first, ...rest] = sent[0]!.split('\n')
    assert.match(first!, /^poly: Squarex: I don't understand what comes after Square/)
    assert.equal(rest.join('\n'), fence(SQUARE))
  })

  it('shows help without drawing', async () => {
    const { sent, ask } = chat(state)
    await ask('poly help')
    await settle()
    assert.equal(sent.length, 1)
    assert.match(sent[0]!, /poly Square p q r s/)
    assert.match(sent[0]!, /poly help labels/)
  })

  it('shows help topics', async () => {
    const { sent, ask } = chat(state)
    await ask('poly help labels')
    await settle()
    assert.equal(sent.length, 1)
    assert.match(sent[0]!, /Agda arguments/)
  })

  it('says when a help topic is unknown', async () => {
    const { sent, ask } = chat(state)
    await ask('poly help wombats')
    await settle()
    assert.equal(sent.length, 1)
    assert.match(sent[0]!, /^I don't have help on "wombats"/)
  })

  it('lists shapes', async () => {
    const { sent, ask } = chat(state)
    await ask('poly shapes')
    await settle()
    assert.equal(sent.length, 1)
    assert.match(sent[0]!, /Hexagon ⬡ \(3\+3\)/)
  })

  it('makes images outside the web', async () => {
    const { sent, ask } = chat(state)
    await ask('poly Square :png')
    await settle()
    assert.equal(sent.length, 1)
    assert.match(sent[0]!, /couldn't attach/)
  })

  it('sends text instead of images on the web', async () => {
    const { sent, ask } = chat(state, { room: 'web:abc', id: 'web:abc' })
    await ask('poly Square :svg')
    await settle()
    assert.equal(sent.length, 1)
    assert.match(sent[0]!, /only work on Discord/)
    assert.match(sent[0]!, /b₁ ──q₁──→ c₂/)
  })

  it('asks for a name', async () => {
    const { sent, ask } = chat(state)
    await ask('poly')
    await settle()
    assert.equal(sent.length, 1)
    assert.match(sent[0]!, /what should I draw/)
  })
})
