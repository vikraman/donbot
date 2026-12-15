import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { ante, cost, prices, proceedsFor, sharesFor, withShares } from '../scripts/lib/lmsr.ts'

const close = (actual: number, expected: number, eps = 1e-9) =>
  assert.ok(Math.abs(actual - expected) < eps, `${actual} ≉ ${expected}`)

// seeded so failures reproduce
const lcg = (seed: number) => () => {
  seed = (seed * 1664525 + 1013904223) % 2 ** 32
  return seed / 2 ** 32
}

describe('lmsr', () => {
  it('should start at even prices', () => {
    assert.deepEqual(prices([0, 0], 100), [0.5, 0.5])
    for (const p of prices([0, 0, 0, 0], 100)) close(p, 0.25)
  })
  it('should keep prices summing to one, even for lopsided markets', () => {
    for (const q of [[10, -3, 50], [5000, 0], [-200, 300, 0, 7]]) {
      const ps = prices(q, 100)
      close(ps.reduce((a, b) => a + b, 0), 1)
      assert.ok(ps.every(p => p >= 0 && p <= 1))
    }
  })
  it('should cost the ante for an empty market', () => {
    close(cost([0, 0], 100), ante(2, 100))
    close(cost([0, 0, 0], 50), ante(3, 50))
  })
  it('should buy exactly the amount paid', () => {
    const q = [30, -10, 5]
    const shares = sharesFor(q, 100, 1, 42)
    close(cost(withShares(q, 1, shares), 100) - cost(q, 100), 42)
  })
  it('should move a binary market from 50% to about 70% for 50 at b=100', () => {
    const shares = sharesFor([0, 0], 100, 0, 50)
    close(shares, 83.18, 0.01)
    close(prices([shares, 0], 100)[0]!, 0.697, 0.001)
  })
  it('should price huge bets without overflowing', () => {
    const q = [0, 0]
    const shares = sharesFor(q, 10, 0, 100_000)
    assert.ok(Number.isFinite(shares))
    close(cost(withShares(q, 0, shares), 10) - cost(q, 10), 100_000, 1e-6)
  })
  it('should refund a buy when the same shares are sold', () => {
    const q = [12, 40]
    const shares = sharesFor(q, 100, 0, 75)
    close(proceedsFor(withShares(q, 0, shares), 100, 0, shares), 75)
  })
  it('should always hold enough to pay the winning outcome', () => {
    const rand = lcg(7)
    for (let run = 0; run < 200; run++) {
      const n = 2 + Math.floor(rand() * 4)
      const b = 20 + rand() * 200
      let q = Array<number>(n).fill(0)
      let pool = ante(n, b)
      for (let t = 0; t < 30; t++) {
        const i = Math.floor(rand() * n)
        if (rand() < 0.7 || q[i]! <= 0) {
          const amount = rand() * 300
          q = withShares(q, i, sharesFor(q, b, i, amount))
          pool += amount
        } else {
          const shares = rand() * q[i]!
          pool -= proceedsFor(q, b, i, shares)
          q = withShares(q, i, -shares)
        }
        close(pool, cost(q, b), 1e-6)
        assert.ok(pool >= Math.max(...q) - 1e-6)
      }
    }
  })
})
