import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { buy, newMarket, sell } from '../scripts/lib/market.ts'
import type { Market } from '../scripts/lib/market.ts'
import { chartSvg, rawText, tradeRows } from '../scripts/lib/marketChart.ts'

const HOUR = 3_600_000
const T0 = Date.UTC(2026, 11, 8, 9)

const binary = (): Market => {
  let m = newMarket({ id: 4, question: 'will it snow?', options: ['YES', 'NO'], creatorId: 'u1', space: 'g:1', room: 'r', createdAt: T0, closesAt: T0 + 72 * HOUR, b: 20 })
  m = buy(m, 'u2', 0, 10, T0 + 3 * HOUR).market
  m = buy(m, 'u3', 1, 15, T0 + 9 * HOUR).market
  return sell(m, 'u2', 0, 5, T0 + 20 * HOUR).market
}

// fee-free numbers
process.env.MARKET_FEE = '0'

describe('chartSvg', () => {
  it('draws one labelled yes line for a binary market, with no legend', () => {
    const svg = chartSvg(binary(), 'UTC', T0 + 30 * HOUR)
    assert.equal((svg.match(/<path /g) ?? []).length, 1)
    assert.match(svg, />#4 will it snow\?</)
    assert.match(svg, />closes Dec 11 09:00</)
    assert.match(svg, />YES \d+%</)
    assert.doesNotMatch(svg, />closed</)
  })

  it('marks the close of a market resolved later', () => {
    const m = { ...binary(), status: 'resolved' as const, outcome: 0, resolvedAt: T0 + 80 * HOUR }
    const svg = chartSvg(m, 'UTC')
    assert.match(svg, />resolved YES · Dec 11 17:00</)
    assert.match(svg, />closed</)
    assert.match(svg, />Dec 9</)
  })

  it('folds past seven options into other, with a legend', () => {
    const options = 'a b c d e f g h i j'.split(' ')
    let m = newMarket({ id: 5, question: 'which?', options, creatorId: 'u1', space: 'g:1', room: 'r', createdAt: T0, closesAt: T0 + 9 * HOUR, b: 20 })
    m = buy(m, 'u2', 9, 30, T0 + HOUR).market
    const svg = chartSvg(m, 'UTC', T0 + 2 * HOUR)
    assert.equal((svg.match(/<path /g) ?? []).length, 8)
    assert.match(svg, />Other \(3\)</)
    // j is the favourite, so it stays
    assert.match(svg, />j \d+%</)
    assert.match(svg, />10:00</)
  })

  it('escapes stored text for svg', () => {
    const m = newMarket({ id: 6, question: 'a \\*b\\* & <c>?', options: ['YES', 'NO'], creatorId: 'u1', space: 'g:1', room: 'r', createdAt: T0, closesAt: T0 + HOUR, b: 20 })
    assert.match(chartSvg(m, 'UTC', T0), />#6 a \*b\* &amp; &lt;c&gt;\?</)
    assert.equal(rawText('a\\_b\u200b'), 'a_b')
  })
})

describe('tradeRows', () => {
  it('aligns trades, oldest first, with the price before and after', () => {
    const rows = tradeRows(binary(), id => ({ u2: 'bob', u3: 'carol' })[id] ?? id, 'UTC')
    assert.deepEqual(rows.map(r => r.replace(/\s+/g, ' ')), [
      'Dec 08 12:00 bob bought 16.63 YES D$10.00 50% → 70%',
      'Dec 08 18:00 carol bought 30.87 NO D$15.00 30% → 67%',
      'Dec 09 05:00 bob sold 5.00 YES D$1.51 33% → 28%'
    ])
    // amounts right-aligned
    assert.equal(new Set(rows.map(r => { const m = r.match(/D\$[\d.]+/)!; return m.index! + m[0].length })).size, 1)
  })
})
