import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { setupRobot, chat } from './helpers/setup.ts'
import { settle, tick } from './helpers/fakes.ts'
import { readProgram } from '../scripts/Turtle.ts'

describe('Turtle', () => {
  const state = setupRobot('Turtle.ts')

  it('draws in a code block', async () => {
    const { sent, ask } = chat(state)
    await ask('turtle repeat 4 [fd 3 rt 90]')
    await settle()
    assert.equal(sent.length, 1)
    assert.equal(sent[0], '```\n┌──┐\n│  │\n│  │\n└──┘\n```')
  })

  it('runs multi-line programs in fences', async () => {
    const { sent, ask } = chat(state)
    await ask('turtle ```logo\nto sq :n\nrepeat 4 [fd :n rt 90]\nend\nprint "done\nsq 2\n```')
    await settle()
    assert.equal(sent[0], '```\ndone\n\n┌─┐\n│ │\n└─┘\n```')
  })

  it('takes options', async () => {
    const { sent, ask } = chat(state)
    await ask('turtle :ascii repeat 4 [fd 2 rt 90]')
    await settle()
    assert.equal(sent[0], '```\n+-+\n| |\n+-+\n```')
  })

  it('reports errors on one line', async () => {
    const { sent, ask } = chat(state)
    await ask('turtle fd 1\nfoo')
    await settle()
    assert.deepEqual(sent, ["turtle: line 2: I don't know how to foo"])
  })

  it('shows help without running it', async () => {
    const { sent, ask } = chat(state)
    await ask('turtle help')
    await settle()
    assert.equal(sent.length, 1)
    assert.match(sent[0]!, /turtle repeat 4 \[fd 6 rt 90\]/)
  })

  it('attaches big drawings', async () => {
    const { sent, ask } = chat(state)
    await ask('turtle rt 90 fd 150 label "x')
    await settle()
    assert.equal(sent.length, 1)
    assert.match(sent[0]!, /attached/)
  })

  it('makes images outside the web', async () => {
    const { sent, ask } = chat(state)
    await ask('turtle png fd 10')
    await tick(300)
    assert.equal(sent.length, 1)
    assert.match(sent[0]!, /couldn't attach/)
  })

  it('sends text instead of images on the web', async () => {
    const { sent, ask } = chat(state, { room: 'web:abc', id: 'web:abc' })
    await ask('turtle svg repeat 4 [fd 2 rt 90]')
    await settle()
    assert.match(sent[0]!, /only work on Discord/)
    assert.match(sent[1]!, /┌─┐/)
  })

  it('reads options out of programs', () => {
    assert.deepEqual(readProgram(':braille fd :size :ascii'), { src: 'fd :size', mode: 'braille', ascii: true })
  })
})
