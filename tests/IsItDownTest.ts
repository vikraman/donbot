import { describe, it, before, after, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'

import { setupRobot, chat, inGuild } from './helpers/setup.ts'
import { configureProbe, isBlockedAddress, parseTarget, probe } from '../scripts/lib/probe.ts'

const href = (t: URL | string) => typeof t === 'string' ? t : t.href

describe('probe lib', () => {
  it('parses targets', () => {
    assert.strictEqual(href(parseTarget('example.com')), 'https://example.com/')
    assert.strictEqual(href(parseTarget('<https://example.com/x>')), 'https://example.com/x')
    assert.strictEqual(href(parseTarget('http://example.com:80')), 'http://example.com/')
    assert.strictEqual(parseTarget('ftp://example.com'), 'only http and https sites')
    assert.strictEqual(parseTarget('example.com:22'), 'only ports 80 and 443')
    assert.strictEqual(parseTarget('https://u:p@example.com'), 'no passwords in urls')
    assert.strictEqual(parseTarget('hello'), "that doesn't look like a site")
  })

  it('blocks non-public addresses', () => {
    for (const ip of ['10.1.2.3', '127.0.0.1', '169.254.169.254', '172.20.0.1', '192.168.1.1', '100.64.0.1', '0.0.0.0', '::1', '::', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '[::1]', 'nonsense']) {
      assert.ok(isBlockedAddress(ip), ip)
    }
    for (const ip of ['93.184.216.34', '1.1.1.1', '2606:4700::1111', '::ffff:8.8.8.8']) {
      assert.ok(!isBlockedAddress(ip), ip)
    }
  })

  it('refuses private hosts by default', async () => {
    for (const t of ['http://127.0.0.1/', 'http://localhost/', 'http://[::1]/', 'http://169.254.169.254/']) {
      assert.deepStrictEqual(await probe(new URL(t)), { up: false, reason: "that's a private address" }, t)
    }
  })
})

describe('probe against a local server', () => {
  let server: http.Server
  let base = ''
  const methods: string[] = []

  before(async () => {
    configureProbe({ local: true })
    server = http.createServer((req, res) => {
      methods.push(`${req.method} ${req.url}`)
      if (req.url === '/head-405' && req.method === 'HEAD') { res.writeHead(405); res.end(); return }
      if (req.url === '/hop') { res.writeHead(302, { location: '/ok' }); res.end(); return }
      if (req.url === '/loop') { res.writeHead(302, { location: '/loop' }); res.end(); return }
      if (req.url === '/broken') { res.writeHead(503); res.end(); return }
      if (req.url === '/hang') return
      res.writeHead(200); res.end('hi')
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  after(async () => {
    configureProbe({})
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  })

  afterEach(() => { methods.length = 0 })

  it('reports up with status and time', async () => {
    const r = await probe(new URL(`${base}/ok`))
    assert.ok(r.up)
    assert.strictEqual(r.status, 200)
    assert.strictEqual(r.statusText, 'OK')
    assert.deepStrictEqual(methods, ['HEAD /ok'])
  })

  it('falls back to GET on 405', async () => {
    const r = await probe(new URL(`${base}/head-405`))
    assert.ok(r.up && r.status === 200)
    assert.deepStrictEqual(methods, ['HEAD /head-405', 'GET /head-405'])
  })

  it('follows redirects, at most five', async () => {
    assert.ok((await probe(new URL(`${base}/hop`))).up)
    assert.deepStrictEqual(methods, ['HEAD /hop', 'HEAD /ok'])
    methods.length = 0
    const r = await probe(new URL(`${base}/loop`))
    assert.ok(r.up && r.status === 302)
    assert.strictEqual(methods.length, 6)
  })

  it('reports 5xx', async () => {
    const r = await probe(new URL(`${base}/broken`))
    assert.ok(r.up && r.status === 503)
  })

  it('times out', async () => {
    assert.deepStrictEqual(await probe(new URL(`${base}/hang`), { timeoutMs: 200 }), { up: false, reason: 'no answer within 0.2s' })
  })

  it('reports refused connections', async () => {
    const closed = http.createServer()
    await new Promise<void>(resolve => closed.listen(0, '127.0.0.1', resolve))
    const port = (closed.address() as AddressInfo).port
    await new Promise(resolve => closed.close(resolve))
    assert.deepStrictEqual(await probe(new URL(`http://127.0.0.1:${port}/`)), { up: false, reason: 'connection refused' })
  })
})

describe('IsItDown', () => {
  const state = setupRobot('IsItDown.ts')
  let server: http.Server
  let host = ''

  before(async () => {
    configureProbe({ local: true })
    server = http.createServer((req, res) => {
      res.writeHead(req.url === '/broken' ? 500 : 200)
      res.end()
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    host = `127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  after(async () => {
    configureProbe({})
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  })

  for (const text of ['isitdown HOST', 'is it down HOST', 'isup HOST', 'is HOST down?', 'is HOST up', 'is HOST down for everyone or just me?']) {
    it(`checks for "${text}"`, async () => {
      const { sent, ask } = chat(state)
      await ask(text.replace('HOST', `http://${host}`))
      assert.match(sent[0]!, /^✅ 127\.0\.0\.1 is up from here – 200 OK in \d+ms$/)
    })
  }

  it('flags server errors', async () => {
    const { sent, ask } = chat(state)
    await ask(`isitdown http://${host}/broken`)
    assert.match(sent[0]!, /^⚠️ 127\.0\.0\.1 answers but errors – 500 Internal Server Error in \d+ms$/)
  })

  it('refuses bad targets', async () => {
    const { sent, ask } = chat(state)
    await ask('isitdown ftp://example.com')
    assert.strictEqual(sent[0], "Can't check that – only http and https sites.")
  })

  it('refuses private addresses outside tests', async () => {
    configureProbe({})
    try {
      const { sent, ask } = chat(state)
      await ask('is localhost down')
      assert.strictEqual(sent[0], "❌ localhost looks down from here – that's a private address")
    } finally {
      configureProbe({ local: true })
    }
  })

  it('works in a professional server', async () => {
    const { robot, sent, ask } = chat(state, { room: 'pro-room' })
    inGuild(robot, 'g1', ['pro-room'])
    await ask(`isitdown http://${host}`, { room: 'pro-room' })
    assert.match(sent[0]!, /^✅/)
  })
})
