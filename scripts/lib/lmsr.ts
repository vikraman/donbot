// logarithmic market scoring rule (LMSR), q = outstanding shares per outcome, b = liquidity

// log Σ e^xᵢ without overflow
const logSumExp = (xs: number[]): number => {
  const max = Math.max(...xs)
  return max + Math.log(xs.reduce((sum, x) => sum + Math.exp(x - max), 0))
}

export const cost = (q: number[], b: number): number => b * logSumExp(q.map(x => x / b))

export const prices = (q: number[], b: number): number[] => {
  const max = Math.max(...q)
  const weights = q.map(x => Math.exp((x - max) / b))
  const total = weights.reduce((sum, w) => sum + w, 0)
  return weights.map(w => w / total)
}

// subsidy the creator puts up, also the most the market maker can lose
export const ante = (outcomes: number, b: number): number => b * Math.log(outcomes)

// shares of outcome i that `amount` buys, closed form of cost(q + Δeᵢ) - cost(q) = amount
export const sharesFor = (q: number[], b: number, i: number, amount: number): number => {
  const ratio = q.reduce((sum, x) => sum + Math.exp((x - q[i]!) / b), 0)
  const a = amount / b
  // rearranged for big bets, where e^a overflows
  return a > 1 ? b * (a + Math.log(ratio + (1 - ratio) * Math.exp(-a))) : b * Math.log1p(Math.expm1(a) * ratio)
}

// shares of outcome i to sell for `amount`; undefined past what the market can pay
export const sharesToRaise = (q: number[], b: number, i: number, amount: number): number | undefined => {
  const ratio = q.reduce((sum, x) => sum + Math.exp((x - q[i]!) / b), 0)
  const left = 1 + ratio * Math.expm1(-amount / b)
  return left > 0 ? -b * Math.log(left) : undefined
}

// shares of outcome i that lift its price to p
export const sharesToPrice = (q: number[], b: number, i: number, p: number): number =>
  b * (Math.log(p / (1 - p)) + logSumExp(q.filter((_, j) => j !== i).map(x => x / b))) - q[i]!

// what selling `shares` of outcome i pays back
export const proceedsFor = (q: number[], b: number, i: number, shares: number): number =>
  cost(q, b) - cost(q.map((x, j) => j === i ? x - shares : x), b)

export const withShares = (q: number[], i: number, shares: number): number[] =>
  q.map((x, j) => j === i ? x + shares : x)
