import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { renderPoly } from '../scripts/lib/poly/index.ts'

// generated from polytope.py
interface Golden {
  name: string
  input: string
  lines?: string[]
  error?: boolean
  message?: string
}

const cases = JSON.parse(readFileSync(new URL('./fixtures/poly/golden.json', import.meta.url), 'utf8')) as Golden[]

describe('poly goldens', () => {
  for (const c of cases) {
    it(c.error ? `rejects ${c.input}` : `draws ${c.input}`, () => {
      const out = renderPoly(c.input)
      if (c.error) {
        assert.equal(out.errors.length, 1, `expected an error like: ${c.message}`)
        return
      }
      assert.deepStrictEqual(out.errors, [])
      assert.deepStrictEqual(out.blocks, [c.lines])
    })
  }
})
