import { DAY_MS, dayKey } from '../time.ts'
import { WITHDRAWAL, groupsOf } from './curated.ts'
import type { WithdrawalProfile } from './curated.ts'
import type { Entry, Substance } from './types.ts'

// withdrawal windows from use patterns, pure

export const profileFor = (sub: Substance): WithdrawalProfile | undefined => {
  const keys = new Set([sub.slug, ...sub.row ? [sub.row] : [], ...groupsOf(sub).filter(([, f]) => f === 1).map(([g]) => g)])
  return WITHDRAWAL.find(w => w.on === sub.slug) ?? WITHDRAWAL.find(w => w.on === sub.row) ?? WITHDRAWAL.find(w => keys.has(w.on))
}

export type Stage = 'using' | 'before' | 'early' | 'peak' | 'easing'

export interface Window {
  profile: WithdrawalProfile
  stage: Stage
  last: number
  // use-days in the pattern window before the last dose
  days: number
  // absolute times
  onsetAt: number
  peakUntil: number
  endsAt: number
}

export interface Taken {
  entry: Entry
  sub: Substance
}

// windows open or pending at `now`
export const windowsAt = (taken: readonly Taken[], tz: string, now: number): Window[] => {
  const byProfile = new Map<WithdrawalProfile, number[]>()
  for (const { entry, sub } of taken) {
    const profile = entry.ts <= now ? profileFor(sub) : undefined
    if (profile) byProfile.set(profile, [...byProfile.get(profile) ?? [], entry.ts])
  }
  const out: Window[] = []
  for (const [profile, times] of byProfile) {
    const last = Math.max(...times)
    const since = last - profile.of * DAY_MS
    const days = new Set(times.filter(t => t > since).map(t => dayKey(t, tz))).size
    if (days < profile.days) continue
    const age = now - last
    if (age >= profile.ends.max) continue
    const stage: Stage = age < DAY_MS && age < profile.onset.min ? 'using' : age < profile.onset.min ? 'before' : age < profile.peak.min ? 'early' : age < profile.peak.max ? 'peak' : 'easing'
    out.push({ profile, stage, last, days, onsetAt: last + profile.onset.min, peakUntil: last + profile.peak.max, endsAt: last + profile.ends.max })
  }
  return out.sort((a, b) => a.onsetAt - b.onsetAt)
}
