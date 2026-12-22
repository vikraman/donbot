import type { Robot } from 'hubot'

// monthly counters per listener or event id, no users

const MONTHS_KEPT = 6

export const monthOf = (now = Date.now()): string => new Date(now).toISOString().slice(0, 7)

const keyFor = (month: string): string => `usage:${month}`

const isCounts = (value: unknown): value is Record<string, number> => typeof value === 'object' && value !== null && !Array.isArray(value)

export const usageFor = (robot: Robot, month = monthOf()): Record<string, number> => {
  const stored = robot.brain.get(keyFor(month))
  return isCounts(stored) ? stored : {}
}

export const count = (robot: Robot, id: string, now = Date.now()) => {
  const month = monthOf(now)
  const counts = usageFor(robot, month)
  // first of the month, drop old ones
  if (Object.keys(counts).length === 0) {
    const data = robot.brain.data._private || {}
    const months = Object.keys(data).filter(k => k.startsWith('usage:')).sort()
    for (const old of months.slice(0, Math.max(0, months.length - MONTHS_KEPT + 1))) robot.brain.remove(old)
  }
  robot.brain.set(keyFor(month), { ...counts, [id]: (counts[id] ?? 0) + 1 })
}
