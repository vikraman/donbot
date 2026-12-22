import { after, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { TextMessage } from 'hubot'
import type { User } from 'hubot'

import { IDLE_MS, parseArgs } from '../scripts/Journal.ts'
import * as journal from '../scripts/lib/journal.ts'
import type { Entry, Log } from '../scripts/lib/journal.ts'
import { policyFor } from '../scripts/lib/policy.ts'
import { closeRedis } from '../scripts/lib/redis.ts'
import { setupRobot, chat, brainUser, inGuild } from './helpers/setup.ts'
import { clock, discordMessage, fakeClient, runDueJobs, settle, tick, withMessage } from './helpers/fakes.ts'
import { noRedis, useTestRedis } from './helpers/redis.ts'

// 2026-12-22 14:05 utc
const T0 = Date.UTC(2026, 11, 22, 14, 5)
const MIN = 60_000

const log = (over: Partial<Log> = {}): Log => ({ id: 'u1:1', n: 1, owner: 'u1', name: 'alice', space: 'g:111', room: '222', title: 'Trip', tz: 'Europe/London', startedAt: T0, at: T0, ...over })

describe('journal rendering', () => {
  const list: Entry[] = [
    { id: '900', ts: T0, text: 'left the hut #alps\nsnow on the col' },
    { id: '901', ts: T0 + 3 * MIN, text: '', files: ['col.jpg'] },
    { id: '902', ts: T0 + 20 * 60 * MIN, text: 'summit! #Alps #day-2', edited: true, reply: '900' }
  ]

  it('renders markdown by day with tags and file links', () => {
    assert.strictEqual(journal.renderMarkdown(log(), list), [
      '# Trip',
      '',
      '*alice · Tue 22 Dec 2026 – Wed 23 Dec 2026 · Europe/London · 3 entries*',
      '',
      'Tags: #alps #day-2',
      '',
      '## Tue 22 Dec 2026',
      '',
      '- **14:05** left the hut #alps',
      '  snow on the col',
      '- **14:08** [col.jpg](https://discord.com/channels/111/222/901)',
      '',
      '## Wed 23 Dec 2026',
      '',
      '- **10:05** summit! #Alps #day-2',
      ''
    ].join('\n'))
  })
  it('renders plain text in the log\'s timezone', () => {
    assert.strictEqual(journal.renderText(log({ tz: 'Asia/Kolkata' }), list.slice(0, 2)), 'Trip — alice, 2 entries\n\nTue 22 Dec 2026\n19:35  left the hut #alps\n       snow on the col\n19:38  [file: col.jpg]\n')
  })
  it('renders json with iso times', () => {
    const out = JSON.parse(journal.renderJson(log({ stoppedAt: T0 + MIN }), list)) as { started: string, stopped: string, tags: string[], entries: { at: string, edited?: boolean, reply?: string, link?: string }[] }
    assert.strictEqual(out.started, '2026-12-22T14:05:00.000Z')
    assert.strictEqual(out.stopped, '2026-12-22T14:06:00.000Z')
    assert.deepStrictEqual(out.tags, ['alps', 'day-2'])
    assert.deepStrictEqual(out.entries[2], { id: '902', at: '2026-12-23T10:05:00.000Z', text: 'summit! #Alps #day-2', edited: true, reply: '900', link: 'https://discord.com/channels/111/222/902' })
  })
  it('skips headings, anchors and issue numbers as tags', () => {
    assert.deepStrictEqual(journal.tagsOf([{ id: '1', ts: 0, text: '# heading\nsee https://x.org/a#frag and #42, then #real' }]), ['real'])
  })
  it('links only real discord ids and names files safely', () => {
    assert.strictEqual(journal.messageLink(log({ space: 'dm:u1' }), '5'), 'https://discord.com/channels/@me/222/5')
    assert.strictEqual(journal.messageLink(log({ space: '' }), '5'), undefined)
    assert.strictEqual(journal.messageLink(log(), 'x1-a'), undefined)
    assert.strictEqual(journal.slug('Trip: Alps / 2026!'), 'trip-alps-2026')
    assert.strictEqual(journal.slug('!!!'), 'log')
  })
  it('parses a title with trailing options', () => {
    const known = (who: string) => who === 'alice'
    assert.deepStrictEqual(parseArgs('alps trip last 5 json by alice', known), { title: 'alps trip', by: 'alice', format: 'json', window: { last: 5 } })
    assert.deepStrictEqual(parseArgs('stand by me today', known), { title: 'stand by me', window: { since: 'today' } })
    assert.deepStrictEqual(parseArgs('', known), { title: '', window: {} })
    assert.deepStrictEqual(parseArgs('all txt', known), { title: '', format: 'txt', window: { all: true } })
  })
})

describe('journal store', { skip: noRedis }, () => {
  before(async () => {
    useTestRedis('store')
    await journal.wipeJournal()
  })
  beforeEach(() => journal.wipeJournal())
  after(async () => {
    await journal.wipeJournal()
    await closeRedis()
  })

  const make = (title: string, owner = 'u1') => journal.createLog({ owner, name: 'alice', space: 'g:1', room: 'r', title, tz: 'UTC', startedAt: T0 })

  it('keeps entries in time order and updates them in place', async () => {
    const made = (await make('a'))!
    assert.strictEqual(await journal.saveEntry(made.id, { id: 'm2', ts: T0 + 2, text: 'second' }), 'added')
    assert.strictEqual(await journal.saveEntry(made.id, { id: 'm1', ts: T0 + 1, text: 'first' }), 'added')
    assert.strictEqual(await journal.saveEntry(undefined, { id: 'm1', ts: T0 + 99, text: 'first!' }), 'updated')
    assert.strictEqual(await journal.saveEntry(undefined, { id: 'm1', ts: T0 + 99, text: 'first!' }), 'none')
    assert.strictEqual(await journal.saveEntry(undefined, { id: 'm9', ts: T0, text: 'stray' }), 'none')
    assert.deepStrictEqual(await journal.entriesOf(made.id), [{ id: 'm1', ts: T0 + 1, text: 'first!', edited: true }, { id: 'm2', ts: T0 + 2, text: 'second' }])
    assert.deepStrictEqual((await journal.entriesOf(made.id, { last: 1 })).map(e => e.id), ['m2'])
    assert.deepStrictEqual((await journal.entriesOf(made.id, { since: T0 + 2 })).map(e => e.id), ['m2'])
    assert.strictEqual(await journal.lastEntryAt(made.id), T0 + 2)
    assert.strictEqual(await journal.removeEntry('m2'), made.id)
    assert.strictEqual(await journal.removeEntry('m2'), undefined)
    assert.strictEqual(await journal.countEntries(made.id), 1)
  })
  it('numbers logs per owner and forgets deleted ones', async () => {
    const a = (await make('a'))!
    const b = (await make('b'))!
    const other = (await make('a', 'u2'))!
    assert.deepStrictEqual([a.id, b.id, other.id], ['u1:1', 'u1:2', 'u2:1'])
    await journal.saveEntry(a.id, { id: 'm1', ts: T0, text: 'x' })
    await journal.updateLog(b.id, { title: 'bee', stoppedAt: T0 + 5, at: T0 + 5 })
    assert.deepStrictEqual((await journal.logsOf('u1')).map(l => [l.title, l.stoppedAt]), [['bee', T0 + 5], ['a', undefined]])
    await journal.updateLog(b.id, { stoppedAt: undefined })
    assert.strictEqual((await journal.getLog(b.id))!.stoppedAt, undefined)
    await journal.deleteLog(a)
    assert.strictEqual(await journal.logOfMessage('m1'), undefined)
    assert.deepStrictEqual((await journal.logsOf('u1')).map(l => l.n), [2])
    assert.strictEqual((await make('c'))!.n, 3)
  })
  it('caps entry length and the number of logs', async () => {
    const made = (await make('long'))!
    await journal.saveEntry(made.id, { id: 'm1', ts: T0, text: 'x'.repeat(journal.MAX_ENTRY + 50) })
    assert.strictEqual((await journal.entriesOf(made.id))[0]!.text.length, journal.MAX_ENTRY)
    for (let i = 1; i < journal.MAX_LOGS; i++) await make(`log ${i}`)
    assert.strictEqual(await make('one too many'), undefined)
  })
})

describe('Journal', { skip: noRedis }, () => {
  const state = setupRobot(['MessageGuard.ts', 'Policy.ts', 'Journal.ts'], { deferLoad: true })

  before(async () => {
    useTestRedis('bot')
    await journal.wipeJournal()
  })
  beforeEach(() => journal.wipeJournal())
  after(async () => {
    await journal.wipeJournal()
    await closeRedis()
  })

  interface Sent { content: string, files: { attachment: Buffer, name: string }[] }

  // robot with a fake discord client and file-taking channels
  const start = async (rooms: string[] = ['room']) => {
    const files: Sent[] = []
    const cache = new Map<string, unknown>(rooms.map(r => [r, { id: r, send: async (m: Sent) => { files.push(m) } }]))
    const client = await fakeClient(state, { channels: { cache }, user: { id: 'bot' } })
    const c = chat(state, { id: 'u1', name: 'alice', room: 'room' })
    const bob = brainUser(c.robot, 'u2', 'bob')
    let next = 1000
    // a message with an id and a raw discord message
    const post = async (text: string, { user = c.user, room = 'room', id = String(++next), raw = {} }: { user?: User, room?: string, id?: string, raw?: Record<string, unknown> } = {}) => {
      const reacted: string[] = []
      withMessage(user, { id, channelId: room, react: async (e: string) => { reacted.push(e) }, ...raw })
      user.room = room
      await c.robot.receive(new TextMessage(user, text, id))
      withMessage(user, undefined)
      return { id, reacted }
    }
    const mine = async () => (await journal.logsOf('u1'))
    const texts = async (title?: string) => (await journal.entriesOf((await mine()).find(l => !title || l.title === title)!.id)).map(e => e.text)
    return { ...c, bob, client, files, post, mine, texts }
  }

  it('logs the author\'s own messages between start and stop', async () => {
    const { sent, ask, say, post, bob, texts, mine } = await start()
    await say('before the log')
    await ask('log start Alps trip')
    assert.match(sent[0]!, /^📝 Logging \*\*Alps trip\*\*\. Everything you write here is an entry until `Dumbotheelephant log stop`/)
    const first = await post('left the hut')
    assert.deepStrictEqual(first.reacted, ['📝'])
    await post('not mine', { user: bob })
    await post('elsewhere', { room: 'other' })
    await post('// off the record')
    await post('kept\n// dropped line\nalso kept')
    await ask('log')
    assert.match(sent[1]!, /^📝 Logging \*\*Alps trip\*\* here, 2 entries so far/)
    await ask('log stop')
    assert.match(sent[2]!, /^📝 Stopped \*\*Alps trip\*\* with 2 entries/)
    await post('after the log')
    assert.deepStrictEqual(await texts(), ['left the hut', 'kept\nalso kept'])
    const [made] = await mine()
    assert.strictEqual(typeof made!.stoppedAt, 'number')
    assert.strictEqual(made!.name, 'alice')
  })
  it('titles a log by date, pauses and resumes it', async () => {
    const { sent, ask, post, texts, mine } = await start()
    await ask('log start')
    assert.match((await mine())[0]!.title, /^\d{4}-\d\d-\d\d$/)
    await post('one')
    await ask('log pause')
    await post('while paused')
    await ask('log resume')
    await post('two')
    await ask('log start')
    assert.match(sent.at(-1)!, /^You're already logging/)
    await ask('log stop')
    await ask('log stop')
    assert.strictEqual(sent.at(-1), 'You have no log open here.')
    await ask('log resume')
    assert.match(sent.at(-1)!, /^📝 Reopened \*\*.*\*\*\. It has 2 entries\./)
    await post('three')
    assert.deepStrictEqual(await texts(), ['one', 'two', 'three'])
    assert.strictEqual((await mine()).length, 1)
  })
  it('reopens a log by title and refuses one open elsewhere', async () => {
    const { sent, ask, post, texts, mine } = await start()
    await ask('log start devlog')
    await post('day one')
    await ask('log start Devlog', { room: 'other' })
    assert.match(sent.at(-1)!, /^\*\*devlog\*\* is already open in <#room>/)
    await ask('log stop')
    await ask('log start trip')
    await ask('log stop')
    await ask('log start DEVLOG', { room: 'other' })
    await post('day two', { room: 'other' })
    assert.deepStrictEqual((await mine()).map(l => l.title).sort(), ['devlog', 'trip'])
    assert.deepStrictEqual(await texts('devlog'), ['day one', 'day two'])
    await ask('log resume nope')
    assert.strictEqual(sent.at(-1), 'No log called `nope`.')
  })
  it('adds single entries and undoes the last one', async () => {
    const { sent, ask, texts } = await start()
    await ask('log: nothing yet')
    assert.match(sent[0]!, /^You have no log here yet/)
    await ask('log start notes')
    await ask('log stop')
    await ask('log: remembered later')
    assert.strictEqual(sent.at(-1), '📝 Added to **notes**.')
    await ask('log: and this')
    await ask('log undo')
    assert.strictEqual(sent.at(-1), 'Removed from **notes**: and this')
    assert.deepStrictEqual(await texts(), ['remembered later'])
  })
  it('follows edits, deletions and the author\'s ❌', async () => {
    const { ask, post, texts, client, bob } = await start()
    await ask('log start edits')
    const a = await post('frist')
    const b = await post('second')
    const c = await post('third')
    await ask('log stop')
    await post('first', { id: a.id, raw: { editedTimestamp: 5 } })
    await post('hijack', { id: b.id, user: bob, raw: { editedTimestamp: 5 } })
    await post('never logged, edited later', { raw: { editedTimestamp: 5 } })
    assert.deepStrictEqual(await texts(), ['first', 'second', 'third'])
    client.emit('messageReactionAdd', { emoji: { name: '❌' }, message: { id: b.id, channelId: 'room' } }, { id: 'u2', bot: false })
    await tick()
    assert.strictEqual((await texts()).length, 3)
    client.emit('messageReactionAdd', { emoji: { name: '❌' }, message: { id: b.id, channelId: 'room' } }, { id: 'u1', bot: false })
    client.emit('messageDelete', { id: c.id })
    await tick()
    assert.deepStrictEqual(await texts(), ['first'])
    await post('// gone', { id: a.id, raw: { editedTimestamp: 6 } })
    assert.deepStrictEqual(await texts(), [])
  })
  it('keeps names for mentions, attachment names and replies', async () => {
    const { ask, post, mine } = await start()
    await ask('log start rich')
    const users = new Map([['42', { username: 'carol' }]])
    await post('with <@42> and <@77>', { raw: { mentions: { users }, createdTimestamp: T0, reference: { messageId: '7' }, attachments: new Map([['1', { name: 'map.png', url: 'https://cdn/x/map.png?sig=1' }]]) } })
    await post('', { raw: { createdTimestamp: T0 + MIN, attachments: new Map([['1', { url: 'https://cdn/x/photo.jpg?sig=1' }]]) } })
    const list = await journal.entriesOf((await mine())[0]!.id)
    assert.deepStrictEqual(list[0], { id: list[0]!.id, ts: T0, text: 'with @carol and <@77>', files: ['map.png'], reply: '7' })
    assert.deepStrictEqual([list[1]!.text, list[1]!.files], ['', ['photo.jpg']])
  })
  it('shows, searches and exports a log', async () => {
    const { sent, ask, post, files, bob } = await start()
    clock(T0 + 2 * 24 * 60 * MIN)
    await ask('logs')
    assert.match(sent[0]!, /^You have no logs here/)
    await ask('log start Field notes')
    await post('saw a ```heron``` by the weir', { raw: { createdTimestamp: T0 } })
    await post('two herons now', { raw: { createdTimestamp: T0 + MIN } })
    await ask('log show')
    assert.strictEqual(sent.at(-1), "**Field notes** by alice, 2 entries\n```\nTue 22 Dec 2026\n14:05  saw a '''heron''' by the weir\n14:06  two herons now\n```")
    await ask('log show field last 1 by alice', { user: bob })
    assert.match(sent.at(-1)!, /^\*\*Field notes\*\* by alice, 1 of 2 entries\n```\nTue 22 Dec 2026\n14:06 {2}two herons now\n```$/)
    await ask('log show #1 today')
    assert.strictEqual(sent.at(-1), '**Field notes** has no entries today.')
    await ask('log search HERONS two')
    assert.strictEqual(sent.at(-1), '**Field notes** · Tue 22 Dec 2026 14:06 · two herons now')
    await ask('log search otter')
    assert.strictEqual(sent.at(-1), 'Nothing in your logs matches that.')
    await ask('logs')
    assert.strictEqual(sent.at(-1), 'Your logs:\n`#1` **Field notes** · Tue 22 Dec 2026 · 2 entries · open')
    await ask('logs for alice', { user: bob })
    assert.match(sent.at(-1)!, /^alice's logs:\n`#1` \*\*Field notes\*\*/)
    await ask('log export json')
    await ask('log export field notes')
    assert.deepStrictEqual(files.map(f => [f.content, f.files[0]!.name]), [['**Field notes** by alice, 2 entries', 'field-notes.json'], ['**Field notes** by alice, 2 entries', 'field-notes.md']])
    assert.match(files[1]!.files[0]!.attachment.toString(), /^# Field notes\n\n\*alice · Tue 22 Dec 2026 · .* · 2 entries\*\n\n## Tue 22 Dec 2026\n\n- \*\*14:05\*\* saw a/)
    for (let i = 0; i < 40; i++) await post(`entry number ${i} `.repeat(4), { raw: { createdTimestamp: T0 + i * MIN } })
    await ask('log show all')
    assert.deepStrictEqual([files[2]!.content, files[2]!.files[0]!.name], ['**Field notes** by alice, 42 entries (too long to show here)', 'field-notes.txt'])
  })
  it('renames and deletes only with a confirmation, and only the author\'s', async () => {
    const { sent, ask, post, mine, bob } = await start()
    await ask('log start draft')
    await post('x')
    await ask('log start other', { room: 'other' })
    await ask('log rename draft to other')
    assert.strictEqual(sent.at(-1), 'You already have a log called `other`.')
    await ask('log rename draft to Final report')
    assert.strictEqual(sent.at(-1), 'Renamed **draft** to **Final report**.')
    await ask('log delete final', { user: bob })
    assert.strictEqual(sent.at(-1), 'No logs yet.')
    await ask('log delete final')
    assert.match(sent.at(-1)!, /^That deletes \*\*Final report\*\* and its 1 entry for good\. `Dumbotheelephant log delete #1 confirm`/)
    assert.strictEqual((await mine()).length, 2)
    await ask('log delete #1 confirm')
    assert.strictEqual(sent.at(-1), 'Deleted **Final report** (1 entry).')
    assert.deepStrictEqual((await mine()).map(l => l.title), ['other'])
    await ask('log')
    assert.match(sent.at(-1)!, /^You have no log open here/)
  })
  it('closes a log left quiet and says so', async () => {
    const { sent, ask, post, mine } = await start()
    const time = clock(T0)
    await ask('log start sleepy')
    await post('awake')
    time.advance(IDLE_MS - MIN)
    await post('still here')
    time.advance(2 * MIN)
    await runDueJobs(state.robot, 'journal', 80)
    assert.strictEqual(sent.length, 1)
    time.advance(IDLE_MS)
    await runDueJobs(state.robot, 'journal', 80)
    assert.strictEqual(sent.at(-1), '📝 Closed alice\'s log **sleepy** after 12h of quiet (2 entries). `Dumbotheelephant log resume` reopens it.')
    assert.strictEqual((await mine())[0]!.stoppedAt, time.now)
    await post('too late')
    assert.strictEqual(await journal.countEntries((await mine())[0]!.id), 2)
  })
  it('logs in a new thread, and stops when it is archived', async () => {
    const { sent, ask, post, texts, client, user, robot } = await start()
    const said: string[] = []
    const made: { name: string }[] = []
    withMessage(user, { id: '1', channelId: 'room', startThread: async (o: { name: string }) => { made.push(o); return { id: 'thread-1', send: async (t: string) => { said.push(t) } } } })
    user.room = 'room'
    await robot.receive(new TextMessage(user, '@Dumbotheelephant log start in thread Reading group', '1'))
    assert.deepStrictEqual(made.map(m => m.name), ['Reading group'])
    assert.match(said[0]!, /^📝 Logging \*\*Reading group\*\*\. Everything you write in this thread is an entry/)
    assert.strictEqual(sent.length, 0)
    await post('in the channel')
    await post('in the thread', { room: 'thread-1' })
    assert.deepStrictEqual(await texts(), ['in the thread'])
    client.emit('threadUpdate', { id: 'thread-1' }, { id: 'thread-1', archived: true })
    await tick()
    await post('after archiving', { room: 'thread-1' })
    assert.deepStrictEqual(await texts(), ['in the thread'])
    await ask('log start in thread No rights')
    assert.match(sent.at(-1)!, /I couldn't make a thread here \(I need Create Public Threads\), so it's in this channel\.$/)
  })
  it('treats dm lines as entries while a log is open, and keeps dm logs private', async () => {
    const { robot, sent, post, texts, user, bob } = await start()
    const dm = (text: string, who: User = user, room = 'dm-1') => post(`@Dumbotheelephant ${text}`, { user: who, room, raw: { ...discordMessage(room, who.id, { guild: null }) } })
    await dm('log start Diary')
    assert.match(sent[0]!, /^📝 Logging \*\*Diary\*\*/)
    await dm('the weather is grim')
    await dm('log: an aside')
    await dm('log pause')
    await dm('not an entry')
    await dm('log resume')
    await dm('walked anyway')
    await dm('log stop')
    assert.deepStrictEqual(await texts(), ['the weather is grim', 'an aside', 'walked anyway'])
    await dm('logs')
    assert.match(sent.at(-1)!, /^Your logs:\n`#1` \*\*Diary\*\*/)
    await dm('logs for alice', bob, 'dm-2')
    assert.match(sent.at(-1)!, /^(They have no logs here\.|I don't know alice\.)$/)
    inGuild(robot, 'g1', ['guild-room'])
    await post('@Dumbotheelephant logs', { room: 'guild-room', raw: { ...discordMessage('guild-room', 'u1') } })
    assert.match(sent.at(-1)!, /^You have no logs here/)
  })
  it('stays out where the feature is off', async () => {
    const { robot, sent, post, mine } = await start()
    inGuild(robot, 'g1', ['guild-room'], 'professional')
    const raw = { ...discordMessage('guild-room', 'u1') }
    await post('@Dumbotheelephant log start here', { room: 'guild-room', raw })
    assert.strictEqual((await mine()).length, 1)
    policyFor(robot).update(d => { d.guilds.g1 = { mode: 'professional', on: [], off: ['journal'] } })
    await post('written while off', { room: 'guild-room', raw })
    assert.strictEqual(await journal.countEntries((await mine())[0]!.id), 0)
    await settle()
    assert.strictEqual(sent.length, 1)
  })
})
