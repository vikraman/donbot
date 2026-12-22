import { createClient } from 'redis'

// shared connection beside the brain

const url = (): string | undefined => process.env.REDIS_URL || process.env.REDISTOGO_URL || process.env.REDISCLOUD_URL || process.env.BOXEN_REDIS_URL

// resp2, raw replies are positional arrays
const open = (url: string) =>
  createClient({ url, RESP: 2, socket: { connectTimeout: 5000, reconnectStrategy: n => (n > 30 ? new Error('redis unreachable') : Math.min(n * 200, 5000)) } })
type Client = ReturnType<typeof open>

let client: Client | null = null
let connecting: Promise<Client> | null = null

const redis = async () => {
  if (client) return client
  connecting ??= (async () => {
    const at = url()
    if (!at) throw new Error('no REDIS_URL')
    const c = open(at)
    c.on('error', () => {})
    // unref idle connections
    c.unref()
    await c.connect()
    client = c
    return c
  })().finally(() => {
    connecting = null
  })
  return connecting
}

export const cmd = async <T = unknown>(args: string[]): Promise<T> => (await redis()).sendCommand<T>(args)

export const closeRedis = async (): Promise<void> => {
  const c = client
  client = null
  if (c) await c.quit().catch(() => {})
}
