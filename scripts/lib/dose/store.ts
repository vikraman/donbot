import { cmd } from '../redis.ts'
import type { Entry, Substance } from './types.ts'

// dose log in redis beside the brain

export const MAX_ENTRIES = 20_000
export const MAX_CUSTOM = 100

const prefix = (): string => process.env.DOSE_REDIS_PREFIX || 'dose'
export const k = (...parts: (string | number)[]): string => [prefix(), ...parts].join(':')

const parse = <T>(raw: (string | null)[]): T[] => raw.filter((r): r is string => typeof r === 'string').map(r => JSON.parse(r) as T)

export const addEntry = async (uid: string, entry: Omit<Entry, 'id'>): Promise<Entry | undefined> => {
  if (await cmd<number>(['ZCARD', k('order', uid)]) >= MAX_ENTRIES) return undefined
  const full: Entry = { ...entry, id: String(await cmd<number>(['INCR', k('next', uid)])) }
  await cmd(['HSET', k('entries', uid), full.id, JSON.stringify(full)])
  await cmd(['ZADD', k('order', uid), String(full.ts), full.id])
  return full
}

export const getEntry = async (uid: string, id: string): Promise<Entry | undefined> => {
  const raw = await cmd<string | null>(['HGET', k('entries', uid), id])
  return raw ? JSON.parse(raw) as Entry : undefined
}

export const removeEntry = async (uid: string, id: string): Promise<Entry | undefined> => {
  const entry = await getEntry(uid, id)
  if (!entry) return undefined
  await cmd(['HDEL', k('entries', uid), id])
  await cmd(['ZREM', k('order', uid), id])
  return entry
}

// oldest first
export const entriesSince = async (uid: string, since = 0): Promise<Entry[]> => {
  const ids = await cmd<string[]>(['ZRANGEBYSCORE', k('order', uid), String(since), '+inf'])
  if (!ids.length) return []
  const out: Entry[] = []
  for (let i = 0; i < ids.length; i += 500) out.push(...parse<Entry>(await cmd<(string | null)[]>(['HMGET', k('entries', uid), ...ids.slice(i, i + 500)])))
  return out
}

// most recently logged
export const lastLogged = async (uid: string): Promise<Entry | undefined> =>
  (await entriesSince(uid)).reduce<Entry | undefined>((top, e) => !top || e.at > top.at || (e.at === top.at && Number(e.id) > Number(top.id)) ? e : top, undefined)

export const pruneBefore = async (uid: string, before: number): Promise<number> => {
  const ids = await cmd<string[]>(['ZRANGEBYSCORE', k('order', uid), '-inf', `(${before}`])
  for (let i = 0; i < ids.length; i += 500) await cmd(['HDEL', k('entries', uid), ...ids.slice(i, i + 500)])
  if (ids.length) await cmd(['ZREMRANGEBYSCORE', k('order', uid), '-inf', `(${before}`])
  return ids.length
}

// entries and custom substances
export const forgetUser = async (uid: string): Promise<number> => {
  const n = await cmd<number>(['ZCARD', k('order', uid)])
  await cmd(['DEL', k('entries', uid), k('order', uid), k('next', uid), k('custom', uid)])
  return n
}

// user substances and overrides, by slug
export const customOf = async <T>(uid: string): Promise<Record<string, T>> => {
  const flat = await cmd<string[]>(['HGETALL', k('custom', uid)])
  const out: Record<string, T> = {}
  for (let i = 0; i + 1 < flat.length; i += 2) out[flat[i]!] = JSON.parse(flat[i + 1]!) as T
  return out
}

export const setCustom = async (uid: string, slug: string, patch: unknown): Promise<boolean> => {
  if (!await cmd<number>(['HEXISTS', k('custom', uid), slug]) && await cmd<number>(['HLEN', k('custom', uid)]) >= MAX_CUSTOM) return false
  await cmd(['HSET', k('custom', uid), slug, JSON.stringify(patch)])
  return true
}

export const dropCustom = async (uid: string, slug: string): Promise<boolean> => await cmd<number>(['HDEL', k('custom', uid), slug]) > 0

export const cached = async (slug: string): Promise<Substance | undefined> => {
  const canonical = await cmd<string | null>(['HGET', k('alias'), slug]) ?? slug
  const raw = await cmd<string | null>(['HGET', k('cache'), canonical])
  return raw ? JSON.parse(raw) as Substance : undefined
}

export const cache = async (sub: Substance, names: readonly string[]) => {
  await cmd(['HSET', k('cache'), sub.slug, JSON.stringify(sub)])
  const aliases = [...new Set(names)].filter(n => n && n !== sub.slug)
  if (aliases.length) await cmd(['HSET', k('alias'), ...aliases.flatMap(a => [a, sub.slug])])
}

const MISS_SECONDS = 3600

export const missed = async (slug: string): Promise<boolean> => await cmd<number>(['EXISTS', k('miss', slug)]) > 0
export const markMissed = async (slug: string) => { await cmd(['SET', k('miss', slug), '1', 'EX', String(MISS_SECONDS)]) }

// every key under the prefix, for tests
export const wipeDose = async () => {
  const keys = await cmd<string[]>(['KEYS', `${prefix()}:*`])
  for (let i = 0; i < keys.length; i += 500) await cmd(['DEL', ...keys.slice(i, i + 500)])
}
