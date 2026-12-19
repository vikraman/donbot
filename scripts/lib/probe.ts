import { lookup as dnsLookup, type LookupAddress } from 'node:dns'
import http, { type IncomingMessage } from 'node:http'
import https from 'node:https'
import { BlockList, isIP, type LookupFunction } from 'node:net'

const PORTS = new Set(['', '80', '443'])
const MAX_REDIRECTS = 5

// non-public ranges
const blocked = new BlockList()
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4]
] as const) blocked.addSubnet(net, bits, 'ipv4')
for (const [net, bits] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]] as const) blocked.addSubnet(net, bits, 'ipv6')

let local = false

// test hook: private addresses, any port
export const configureProbe = (o: { local?: boolean }) => { local = o.local ?? false }

export const isBlockedAddress = (ip: string): boolean => {
  const bare = ip.replace(/^\[|\]$/g, '')
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(bare)
  const addr = mapped ? mapped[1]! : bare
  const family = isIP(addr)
  if (family === 0) return true
  return blocked.check(addr, family === 4 ? 'ipv4' : 'ipv6')
}

export const parseTarget = (text: string): URL | string => {
  const raw = text.trim().replace(/^<(.*)>$/, '$1')
  let url: URL
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`)
  } catch {
    return "that doesn't look like a site"
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'only http and https sites'
  if (url.username || url.password) return 'no passwords in urls'
  if (!local && !PORTS.has(url.port)) return 'only ports 80 and 443'
  if (!url.hostname.includes('.') && isIP(url.hostname.replace(/^\[|\]$/g, '')) === 0 && url.hostname !== 'localhost') return "that doesn't look like a site"
  return url
}

const blockedError = () => Object.assign(new Error('blocked address'), { code: 'EBLOCKED' })

// checks every resolved address at connect time
const guardedLookup: LookupFunction = (host, options, callback) => {
  dnsLookup(host, { ...options, all: true }, (err, addresses: LookupAddress[]) => {
    if (err) return callback(err, '', 0)
    const ok = local ? addresses : addresses.filter(a => !isBlockedAddress(a.address))
    if (ok.length === 0 || ok.length < addresses.length) return callback(blockedError(), '', 0)
    if (options.all) return (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, ok)
    callback(null, ok[0]!.address, ok[0]!.family)
  })
}

export type ProbeResult =
  | { up: true, status: number, statusText: string, ms: number, finalHost: string }
  | { up: false, reason: string }

const once = (url: URL, method: string, signal: AbortSignal): Promise<IncomingMessage> => new Promise((resolve, reject) => {
  const literal = url.hostname.replace(/^\[|\]$/g, '')
  if (isIP(literal) && !local && isBlockedAddress(literal)) return reject(blockedError())
  const req = (url.protocol === 'https:' ? https : http).request(url, {
    method,
    signal,
    lookup: guardedLookup,
    headers: { 'user-agent': 'donbot-isitdown/1.0', accept: '*/*' }
  }, res => {
    resolve(res)
    res.destroy()
  })
  req.on('error', reject)
  req.end()
})

const REASONS: Record<string, string> = {
  ENOTFOUND: "doesn't resolve",
  EAI_AGAIN: "doesn't resolve",
  ECONNREFUSED: 'connection refused',
  ECONNRESET: 'connection reset',
  EHOSTUNREACH: 'host unreachable',
  ENETUNREACH: 'network unreachable',
  EPROTO: 'TLS handshake failed',
  EBLOCKED: "that's a private address"
}

const reasonFor = (err: unknown, timeoutMs: number): string => {
  const e = err as { code?: string, name?: string }
  if (e.name === 'AbortError' || e.code === 'ABORT_ERR') return `no answer within ${timeoutMs / 1000}s`
  if (e.code && REASONS[e.code]) return REASONS[e.code]!
  if (e.code && /CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO_VERIFY/.test(e.code)) return `bad TLS certificate (${e.code})`
  return e.code ? `error (${e.code})` : 'unknown error'
}

export const probe = async (start: URL, { timeoutMs = 10000 } = {}): Promise<ProbeResult> => {
  const signal = AbortSignal.timeout(timeoutMs)
  const began = Date.now()
  let url = start
  try {
    for (let hop = 0; ; hop++) {
      let res = await once(url, 'HEAD', signal)
      if (res.statusCode === 405 || res.statusCode === 501) res = await once(url, 'GET', signal)
      const status = res.statusCode ?? 0
      const location = res.headers.location
      if (status >= 300 && status < 400 && location && hop < MAX_REDIRECTS) {
        const next = parseTarget(new URL(location, url).href)
        if (typeof next !== 'string') { url = next; continue }
      }
      return { up: true, status, statusText: res.statusMessage ?? '', ms: Date.now() - began, finalHost: url.hostname }
    }
  } catch (err) {
    return { up: false, reason: reasonFor(err, timeoutMs) }
  }
}
