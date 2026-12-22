import type { Market } from './market.ts'
import { MAX_TRADES, floorCents, pricesOf } from './market.ts'
import { DAY_MS, HOUR_MS, MINUTE_MS, fromZoned, zonedParts } from './time.ts'

// dark surface, validated categorical steps
const SURFACE = '#191919'
const TEXT = '#efefef'
const MUTED = '#9c9c9c'
const GRID = '#2e2e2e'
const SERIES = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263']
const OTHER = '#7a7a7a'
const FONT = 'DejaVu Sans, Helvetica, Arial, sans-serif'
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

const W = 800
const H = 420
const LEFT = 52
const RIGHT = 160
const BOTTOM = 36
const LABEL_GAP = 16
const MAX_LABEL = 18
const MAX_TITLE = 64

// stored text is discord-escaped
export const rawText = (text: string): string => text.replace(/\\(.)/g, '$1').replace(/\u200b/g, '')

const esc = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const clip = (text: string, max: number): string => text.length > max ? `${text.slice(0, max - 1)}…` : text

const pad2 = (n: number): string => String(n).padStart(2, '0')

const STEPS = [10 * MINUTE_MS, 15 * MINUTE_MS, 30 * MINUTE_MS, HOUR_MS, 2 * HOUR_MS, 3 * HOUR_MS, 6 * HOUR_MS, 12 * HOUR_MS, DAY_MS, 2 * DAY_MS, 7 * DAY_MS, 14 * DAY_MS, 30 * DAY_MS]
const MAX_TICKS = 6

// round hours or local midnights, at most six
const ticksOf = (start: number, end: number, tz: string): { at: number, label: string }[] => {
  const step = STEPS.find(s => (end - start) / s <= MAX_TICKS) ?? STEPS.at(-1)!
  const z = zonedParts(start, tz)
  const midnight = fromZoned(z.year, z.month, z.day, 0, 0, tz)
  const ticks: { at: number, label: string }[] = []
  for (let t = midnight; t <= end; t += step) {
    if (t < start) continue
    const p = zonedParts(t, tz)
    // days, or the hour with the date at midnight
    const day = step >= DAY_MS || (p.hour === 0 && p.minute === 0)
    ticks.push({ at: t, label: day ? `${MONTHS[p.month - 1]} ${p.day}` : `${pad2(p.hour)}:${pad2(p.minute)}` })
  }
  return ticks
}

// "Dec 14 15:20"
export const stamp = (ms: number, tz: string): string => {
  const z = zonedParts(ms, tz)
  return `${MONTHS[z.month - 1]} ${pad2(z.day)} ${pad2(z.hour)}:${pad2(z.minute)}`
}

interface Series {
  name: string
  color: string
  dashed?: boolean
  // price per history point
  values: number[]
}

// yes alone, or the top 7 plus other
const seriesOf = (market: Market): Series[] => {
  const points = market.history.map(h => h.p)
  const n = market.options.length
  const binary = n === 2 && market.options.join() === 'YES,NO'
  if (binary) return [{ name: 'YES', color: SERIES[0]!, values: points.map(p => p[0]!) }]
  const now = pricesOf(market)
  const shown = n <= SERIES.length
    ? market.options.map((_, i) => i)
    : market.options.map((_, i) => i).sort((a, b) => now[b]! - now[a]!).slice(0, SERIES.length - 1).sort((a, b) => a - b)
  const series: Series[] = shown.map((i, slot) => ({ name: rawText(market.options[i]!), color: SERIES[slot]!, values: points.map(p => p[i]!) }))
  if (shown.length < n) {
    const rest = market.options.map((_, i) => i).filter(i => !shown.includes(i))
    series.push({ name: `Other (${rest.length})`, color: OTHER, dashed: true, values: points.map(p => rest.reduce((sum, i) => sum + p[i]!, 0)) })
  }
  return series
}

// labels kept apart, inside the plot
const spread = (ys: number[], top: number, bottom: number): number[] => {
  const order = ys.map((y, i) => ({ y, i })).sort((a, b) => a.y - b.y)
  for (let k = 1; k < order.length; k++) order[k]!.y = Math.max(order[k]!.y, order[k - 1]!.y + LABEL_GAP)
  const overflow = order.length ? order.at(-1)!.y - bottom : 0
  if (overflow > 0) for (const o of order) o.y -= overflow
  for (let k = 0; k < order.length; k++) order[k]!.y = Math.max(order[k]!.y, top + k * LABEL_GAP)
  const out: number[] = []
  for (const o of order) out[o.i] = o.y
  return out
}

const statusLine = (market: Market, tz: string): string => {
  if (market.status === 'resolved') {
    const outcome = market.outcome === 'na' ? 'N/A' : rawText(market.options[market.outcome!]!)
    return `resolved ${outcome} · ${stamp(market.resolvedAt ?? market.closesAt, tz)}`
  }
  return `${market.status === 'closed' ? 'closed' : 'closes'} ${stamp(market.closesAt, tz)}`
}

// step chart of each outcome's price over the market's life
export const chartSvg = (market: Market, tz: string, now = Date.now()): string => {
  const series = seriesOf(market)
  const legend = series.length > 1
  const top = legend ? 96 : 72
  const start = market.history[0]?.ts ?? market.createdAt
  const end = Math.max(market.status === 'open' ? now : market.resolvedAt ?? market.closesAt, start + HOUR_MS)
  const plotW = W - LEFT - RIGHT
  const plotH = H - top - BOTTOM
  const x = (t: number): number => LEFT + (Math.min(Math.max(t, start), end) - start) / (end - start) * plotW
  const y = (p: number): number => top + (1 - p) * plotH
  const f = (n: number): string => n.toFixed(1)
  const out: string[] = []

  out.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="${FONT}">`)
  out.push(`<rect width="${W}" height="${H}" fill="${SURFACE}"/>`)
  out.push(`<text x="${LEFT}" y="30" font-size="18" font-weight="bold" fill="${TEXT}">${esc(clip(`#${market.id} ${rawText(market.question)}`, MAX_TITLE))}</text>`)
  out.push(`<text x="${LEFT}" y="52" font-size="13" fill="${MUTED}">${esc(statusLine(market, tz))}</text>`)
  if (legend) {
    let lx = LEFT
    for (const s of series) {
      out.push(`<line x1="${lx}" y1="74" x2="${lx + 16}" y2="74" stroke="${s.color}" stroke-width="3" stroke-linecap="round"${s.dashed ? ' stroke-dasharray="4 3"' : ''}/>`)
      const label = clip(s.name, MAX_LABEL)
      out.push(`<text x="${lx + 22}" y="78" font-size="12" fill="${TEXT}">${esc(label)}</text>`)
      lx += 22 + label.length * 7 + 18
    }
  }

  // recessive grid and axes
  for (const p of [0, 0.25, 0.5, 0.75, 1]) {
    out.push(`<line x1="${LEFT}" y1="${f(y(p))}" x2="${LEFT + plotW}" y2="${f(y(p))}" stroke="${GRID}" stroke-width="1"/>`)
    out.push(`<text x="${LEFT - 8}" y="${f(y(p) + 4)}" font-size="12" fill="${MUTED}" text-anchor="end">${p * 100}%</text>`)
  }
  for (const tick of ticksOf(start, end, tz)) {
    const tx = x(tick.at)
    out.push(`<line x1="${f(tx)}" y1="${top + plotH}" x2="${f(tx)}" y2="${top + plotH + 4}" stroke="${MUTED}" stroke-width="1"/>`)
    out.push(`<text x="${f(tx)}" y="${H - BOTTOM + 20}" font-size="12" fill="${MUTED}" text-anchor="${tx - LEFT < 20 ? 'start' : LEFT + plotW - tx < 20 ? 'end' : 'middle'}">${esc(tick.label)}</text>`)
  }
  if (market.status !== 'open' && market.closesAt < end - 60_000) {
    const cx = f(x(market.closesAt))
    out.push(`<line x1="${cx}" y1="${top}" x2="${cx}" y2="${top + plotH}" stroke="${MUTED}" stroke-width="1" stroke-dasharray="3 3"/>`)
    out.push(`<text x="${cx}" y="${top - 6}" font-size="11" fill="${MUTED}" text-anchor="middle">closed</text>`)
  }

  // prices hold between trades
  for (const s of series) {
    const d = [`M${f(x(start))},${f(y(s.values[0]!))}`]
    for (let k = 1; k < s.values.length; k++) d.push(`H${f(x(market.history[k]!.ts))}V${f(y(s.values[k]!))}`)
    d.push(`H${f(x(end))}`)
    out.push(`<path d="${d.join('')}" fill="none" stroke="${s.color}" stroke-width="2" stroke-linejoin="round"${s.dashed ? ' stroke-dasharray="6 4"' : ''}/>`)
  }

  // name and price at each line's end
  const ends = series.map(s => y(s.values.at(-1)!))
  const labelYs = spread(ends, top + 4, top + plotH)
  series.forEach((s, i) => {
    const ex = LEFT + plotW
    // leader back to a nudged label
    if (Math.abs(labelYs[i]! - ends[i]!) > 2) out.push(`<polyline points="${ex},${f(ends[i]!)} ${ex + 6},${f(labelYs[i]!)}" fill="none" stroke="${s.color}" stroke-width="1"/>`)
    out.push(`<circle cx="${ex}" cy="${f(ends[i]!)}" r="4" fill="${s.color}" stroke="${SURFACE}" stroke-width="2"/>`)
    out.push(`<line x1="${ex + 6}" y1="${f(labelYs[i]!)}" x2="${ex + 16}" y2="${f(labelYs[i]!)}" stroke="${s.color}" stroke-width="3" stroke-linecap="round"/>`)
    out.push(`<text x="${ex + 22}" y="${f(labelYs[i]! + 4)}" font-size="12" fill="${TEXT}">${esc(`${clip(s.name, 12)} ${Math.round(s.values.at(-1)! * 100)}%`)}</text>`)
  })
  out.push('</svg>')
  return out.join('\n')
}

// aligned trade rows, oldest first
export const tradeRows = (market: Market, nameOf: (id: string) => string, tz: string): string[] => {
  const trades = market.trades
  // opening prices, unless trades were dropped
  const opening = trades.length < MAX_TRADES ? market.options.map(() => 1 / market.options.length) : undefined
  const rows = trades.map((t, k) => {
    const before = k > 0 ? trades[k - 1]!.p : opening
    const option = clip(rawText(market.options[t.outcome]!), MAX_LABEL)
    const move = `${before ? `${Math.round(before[t.outcome]! * 100)}% → ` : ''}${Math.round(t.p[t.outcome]! * 100)}%`
    return [stamp(t.ts, tz), nameOf(t.userId), t.amount >= 0 ? 'bought' : 'sold', floorCents(Math.abs(t.shares)).toFixed(2), option, `D$${Math.abs(t.amount).toFixed(2)}`, move, t.note ? rawText(t.note) : '']
  })
  const widths = rows.reduce((w, r) => r.map((c, i) => Math.max(w[i] ?? 0, c.length)), [] as number[])
  // numbers right-aligned
  const right = new Set([3, 5])
  return rows.map(r => r.map((c, i) => right.has(i) ? c.padStart(widths[i]!) : c.padEnd(widths[i]!)).join('  ').trimEnd().replace(/`/g, "'"))
}
