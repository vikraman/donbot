import { after, before, beforeEach, describe, it, mock } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import type { User } from 'hubot'

import { parseFields } from '../scripts/Dose.ts'
import * as catalog from '../scripts/lib/dose/catalog.ts'
import { PW_API } from '../scripts/lib/dose/psychonautwiki.ts'
import * as store from '../scripts/lib/dose/store.ts'
import { slugOf } from '../scripts/lib/dose/types.ts'
import { policyFor } from '../scripts/lib/policy.ts'
import { closeRedis } from '../scripts/lib/redis.ts'
import { learnMember } from '../scripts/lib/spaces.ts'
import { setupRobot, brainUser } from './helpers/setup.ts'
import { clock, discordMessage, fakeClient, runDueJobs, tick, withMessage } from './helpers/fakes.ts'
import { noRedis, useTestRedis } from './helpers/redis.ts'

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
// 2026-12-31 20:00 utc
const NOW = Date.UTC(2026, 11, 31, 20)

interface Sources {
  pw: Record<string, { name: string }>
  drugs: Record<string, { aliases?: string[] }>
  combos: Record<string, unknown>
}

const sources = JSON.parse(readFileSync(new URL('./fixtures/dose/sources.json', import.meta.url), 'utf8')) as Sources
// what the live search resolves
const PW_ALIASES: Record<string, string> = { acid: 'LSD', xanax: 'Alprazolam', shrooms: 'Psilocybin mushrooms', molly: 'MDMA', oxy: 'Oxycodone', weed: 'Cannabis', zoloft: 'Selective serotonin reuptake inhibitor' }

interface Net {
  calls: string[]
  down: boolean
  // tripsit only
  chartDown: boolean
}

// both sources from the recorded fixture
const fakeSources = (): Net => {
  const net: Net = { calls: [], down: false, chartDown: false }
  mock.method(globalThis, 'fetch', async (url: string, init?: { body?: string }) => {
    if (net.down) throw new Error('offline')
    if (String(url) === PW_API) {
      const q = (JSON.parse(init?.body ?? '{}') as { variables: { q: string } }).variables.q
      net.calls.push(`pw:${q}`)
      const hit = Object.values(sources.pw).find(s => slugOf(s.name) === slugOf(q)) ?? sources.pw[PW_ALIASES[q.toLowerCase()] ?? '']
      return Response.json({ data: { substances: hit ? [hit] : [] } })
    }
    if (net.chartDown) throw new Error('offline')
    net.calls.push(String(url).split('/').at(-1)!)
    return Response.json(String(url).endsWith('combos.json') ? sources.combos : sources.drugs)
  })
  return net
}

describe('dose fields', () => {
  it('splits a name from field value pairs', () => {
    assert.deepStrictEqual(parseFields('my tea onset 20m duration 3-4h class stimulant'), { name: 'my tea', fields: [['onset', '20m'], ['duration', '3-4h'], ['class', 'stimulant']] })
    assert.deepStrictEqual(parseFields('lsd'), { name: 'lsd', fields: [] })
  })

  it('reads fields into a patch', () => {
    const patch: catalog.Patch = { name: 'tea' }
    assert.strictEqual(catalog.setField(patch, 'onset', '20m'), undefined)
    assert.strictEqual(catalog.setField(patch, 'duration', '3-4h'), undefined)
    assert.strictEqual(catalog.setField(patch, 'common', '2-4g'), undefined)
    assert.strictEqual(catalog.setField(patch, 'baseline', '10 days'), undefined)
    assert.strictEqual(catalog.setField(patch, 'cross', 'stimulants, caffeine'), undefined)
    assert.deepStrictEqual(patch, { name: 'tea', phases: { onset: { min: 20 * MIN, max: 20 * MIN }, total: { min: 3 * HOUR, max: 4 * HOUR } }, unit: 'g', common: { min: 2, max: 4 }, tolerance: { zero: '10 days' }, cross: ['stimulant', 'caffeine'] })
    assert.match(catalog.setField(patch, 'onset', 'soon')!, /can't read `soon` as a time/)
    assert.match(catalog.setField(patch, 'half', 'a while')!, /can't read/)
    assert.match(catalog.setField(patch, 'colour', 'red')!, /don't know the field `colour`/)
  })
})

describe('Dose', { skip: noRedis }, () => {
  const state = setupRobot(['Policy.ts', 'Dose.ts'], { deferLoad: true, envVars: ['DOSE_QUIET_HOURS'] })

  before(async () => {
    useTestRedis('dose')
    await store.wipeDose()
  })
  beforeEach(() => store.wipeDose())
  after(async () => {
    await store.wipeDose()
    await closeRedis()
  })

  interface Out { content: string, components?: { components: { label: string }[] }[] }

  // alice in her dm, with dose enabled there
  const start = async ({ enabled = true } = {}) => {
    const net = fakeSources()
    const time = clock(NOW)
    const sent: string[] = []
    const dms: { to: string, content: string }[] = []
    const outs: Out[] = []
    const room = (id: string, extra: Record<string, unknown> = {}) => [id, { id, ...extra, send: async (o: Out) => { outs.push(o); sent.push(o.content); return { id: `m-${outs.length}` } } }] as const
    const client = await fakeClient(state, {
      channels: { cache: new Map<string, unknown>([room('dm-u1', { isDMBased: () => true, recipientId: 'u1' }), room('chan', { guildId: 'g1', nsfw: true }), room('plain', { guildId: 'g1' })]) },
      users: { fetch: async (to: string) => ({ send: async (o: { content: string }) => { dms.push({ to, content: o.content }) } }) }
    })
    const { robot } = state
    robot.on('send', (_envelope: unknown, ...strings: string[]) => { sent.push(strings.join('')) })
    const alice = brainUser(robot, 'u1', 'alice')
    const bob = brainUser(robot, 'u2', 'bob')
    policyFor(robot).update(d => {
      if (enabled) d.dms.u1 = { on: ['dose'], off: [] }
      d.guilds.g1 = { mode: 'casual', on: [], off: [] }
      d.channels.chan = { on: ['dose'], off: [] }
      d.channels.plain = { on: ['dose'], off: [] }
    })
    learnMember(robot, 'g:g1', 'u1', 'alice')
    const tell = async (user: User, raw: unknown, where: string, text: string) => {
      withMessage(user, raw)
      await robot.adapter.say(user, `@${robot.name} ${text}`, where)
      await tick(80)
    }
    const dm = (text: string) => tell(alice, { guildId: null, author: { id: 'u1' } }, 'dm-u1', text)
    const inChan = (text: string, user: User = alice, where = 'chan') => tell(user, discordMessage(where, user.id, { guild: 'g1', nsfw: where === 'chan' }), where, text)
    const press = async (id: string, by: string, message: string) => {
      const said: string[] = []
      client.emit('interactionCreate', {
        customId: `ctl|dose|${id}`, user: { id: by }, message: { id: message }, isButton: () => true, isModalSubmit: () => false,
        reply: async (o: { content: string }) => { said.push(o.content) }, deferReply: async () => {}, editReply: async (o: { content: string }) => { said.push(o.content) }, deleteReply: async () => {}
      })
      await tick(80)
      return said
    }
    const jobs = () => (robot.brain.get<{ id: string, at: number }[]>('schedule:dose') ?? []).map(j => j.id).sort()
    return { robot, net, time, sent, dms, outs, alice, bob, dm, inChan, press, jobs }
  }

  it('stays off until enabled', async () => {
    const { dm, sent } = await start({ enabled: false })
    await dm('dose 100ug lsd')
    assert.deepStrictEqual(await store.entriesSince('u1'), [])
    assert.ok(!sent.some(s => s.includes('Logged')))
  })

  it('logs a dose with its timeline and buttons, then shows it in status', async () => {
    const { dm, sent, outs } = await start()
    await dm('dose 100ug acid')
    const [entry] = await store.entriesSince('u1')
    assert.deepStrictEqual(entry, { id: '1', ts: NOW, slug: 'lsd', name: 'LSD', amount: 100, unit: 'ug', space: 'dm:u1', room: 'dm-u1', at: NOW })
    assert.match(sent[0]!, /^💊 Logged \*\*100µg LSD\*\*\.\n• 100µg: in the common range for sublingual use\.\n• It can take until today at 8:30pm \(30m\) to come on\. Feeling nothing before then says little about the dose\.\n• Main effects until about tomorrow at 8am, after-effects until about Sun, Jan 3 at 8am\.\n/)
    assert.match(sent[0]!, /\n-# Estimates from community data, not medical advice\. Data: PsychonautWiki, TripSit \(`dose sources`\)\.$/)
    assert.deepStrictEqual(outs[0]!.components![0]!.components.map(b => b.label), ['Undo', 'Status', 'Ping at baseline', 'Mute nudges'])
    await dm('dose status')
    assert.match(sent[1]!, /^\*\*Active now\*\*\n• \*\*100µg LSD\*\* — onset, taken just now · onset window until today at 8:30pm · main effects until about tomorrow at 8am/)
    assert.match(sent[1]!, /\*\*Redosing\*\*\n• \*\*LSD\*\*: Still inside the onset window \(until today at 8:30pm\), too early to judge its strength\. Tolerance is close to full within hours/)
    assert.match(sent[1]!, /\*\*Tolerance \(estimates\)\*\*\n• \*\*Psychedelics\*\* ▰+▱* \d+% (partial|high) — /)
  })

  it('takes a past time and a route', async () => {
    const { dm, sent } = await start()
    await dm('took 5mg weed smoked 2h ago')
    const [entry] = await store.entriesSince('u1')
    assert.strictEqual(entry!.ts, NOW - 2 * HOUR)
    assert.strictEqual(entry!.route, 'smoked')
    assert.match(sent[0]!, /^💊 Logged \*\*5mg Cannabis smoked\*\*, taken today at 6pm\./)
  })

  it('explains what it could not read or find', async () => {
    const { dm, sent } = await start()
    await dm('dose 100ug')
    assert.match(sent[0]!, /^I couldn't read that\./)
    await dm('dose 5mg unobtainium')
    assert.match(sent[1]!, /^I don't know `unobtainium`\. Check the spelling, or add your own: `Dumbotheelephant substance add unobtainium onset 30m duration 4h`\.$/)
    assert.deepStrictEqual(await store.entriesSince('u1'), [])
  })

  it('says so when the sources are unreachable, and gets by on one of them', async () => {
    const { dm, sent, net, time } = await start()
    net.down = true
    await dm('dose 5mg mdma')
    assert.strictEqual(sent[0], "I can't reach the substance data right now, and I have no saved copy of that one.")
    assert.deepStrictEqual(await store.entriesSince('u1'), [])
    await dm('dose status')
    assert.strictEqual(sent[1], 'You have nothing active, no tolerance above baseline and no withdrawal window open.')
    net.down = false
    time.advance(10 * MIN)
    await dm('substance lsd')
    net.down = true
    await dm('dose 80mg mdma')
    assert.match(sent[3]!, /^💊 Logged \*\*80mg MDMA\*\*\.[\s\S]+\n-# The sources were unreachable, so this uses a saved copy\.$/)
  })

  it('warns about a dangerous combination when a dose is logged', async () => {
    const { dm, sent } = await start()
    await dm('dose 30g alcohol 1h ago')
    await dm('dose 10mg oxy')
    assert.match(sent[1]!, /• ☠️ \*\*Oxycodone \+ Alcohol\*\*: Dangerous — .+ \(TripSit, PsychonautWiki\)\n/)
    assert.match(sent[1]!, /🚑 If someone is unresponsive, having a seizure or struggling to breathe, call emergency services and stay with them\./)
    await dm('doses')
    assert.match(sent[2]!, /\*\*Combinations\*\*\n☠️ \*\*(Oxycodone \+ Alcohol|Alcohol \+ Oxycodone)\*\*: Dangerous/)
  })

  it('says when the combination chart is missing', async () => {
    const { dm, sent, net } = await start()
    net.chartDown = true
    await dm('dose 30g alcohol')
    assert.match(sent[0]!, /^💊 Logged \*\*30g Alcohol\*\*\.[\s\S]+\n-# TripSit's combination chart is unreachable right now, so combinations may be missing\.\n-# Estimates/)
    await dm('dose 10mg oxy')
    assert.match(sent[1]!, /☠️ \*\*Oxycodone \+ Alcohol\*\*: Dangerous \(PsychonautWiki\)/)
  })

  it('checks a dose without logging it', async () => {
    const { dm, sent } = await start()
    await store.addEntry('u1', { ts: NOW - 26 * HOUR, slug: 'lsd', name: 'LSD', amount: 150, unit: 'ug', space: 'dm:u1', room: 'dm-u1', at: NOW - 26 * HOUR })
    await dm('dose check shrooms')
    assert.match(sent[0]!, /^\*\*Psilocybin mushrooms\*\*, if taken now:/)
    assert.match(sent[0]!, /🟢 \*\*Psilocybin mushrooms \+ LSD\*\*: Low Risk & Synergy \(TripSit\)/)
    assert.match(sent[0]!, /• \*\*Psychedelics\*\* ▰▰▰▰▰▰▰▱▱▱ 70% partial — under half Sat, Jan 2, baseline about Sun, Jan 10 · about ×3\.3 for the same effect/)
    assert.strictEqual((await store.entriesSince('u1')).length, 1)
  })

  it('gives a psychedelic dose figure only below the heavy range', async () => {
    const { dm, sent } = await start()
    await store.addEntry('u1', { ts: NOW - 6 * DAY, slug: 'lsd', name: 'LSD', amount: 100, unit: 'ug', space: 'dm:u1', room: 'dm-u1', at: NOW - 6 * DAY })
    await dm('dose check lsd 100ug')
    assert.match(sent[0]!, /• With current tolerance, the effect of 100µg would take roughly 13\dµg \(a folklore curve, not a measurement\)\. Baseline about Tue, Jan 5\./)
    await store.addEntry('u1', { ts: NOW - 26 * HOUR, slug: 'lsd', name: 'LSD', amount: 150, unit: 'ug', space: 'dm:u1', room: 'dm-u1', at: NOW - 26 * HOUR })
    await dm('dose check lsd 100ug')
    assert.match(sent[1]!, /• With current tolerance, matching 100µg would take more than a heavy dose \(300µg\+\); waiting is the safer way\./)
    assert.ok(!/would take roughly/.test(sent[1]!))
    // never for depressants
    await store.addEntry('u1', { ts: NOW - 26 * HOUR, slug: 'alprazolam', name: 'Alprazolam', amount: 1, unit: 'mg', space: 'dm:u1', room: 'dm-u1', at: NOW })
    await dm('dose check xanax 1mg')
    assert.ok(!/would take|for the same effect/.test(sent[2]!))
  })

  it('shows tolerance by group and for one substance', async () => {
    const { dm, sent } = await start()
    await dm('tolerance')
    assert.strictEqual(sent[0], 'No tolerance above baseline from what is logged.')
    await store.addEntry('u1', { ts: NOW - 26 * HOUR, slug: 'lsd', name: 'LSD', amount: 150, unit: 'ug', space: 'dm:u1', room: 'dm-u1', at: NOW })
    await dm('tolerance 2c-b')
    assert.match(sent[1]!, /^\*\*Tolerance for 2C-B \(estimates\)\*\*\n• \*\*Psychedelics\*\* ▰▰▰▰▰▰▰▱▱▱ 70%/)
    assert.match(sent[1]!, /Cross-tolerance: psychedelics\./)
    await dm('tolerance dmt')
    assert.match(sent[2]!, /^\*\*Tolerance for DMT \(estimates\)\*\*\n• \*\*DMT\*\*: DMT builds little or no tolerance/)
    await dm('tolerance caffeine')
    assert.strictEqual(sent[3], 'No logged doses bear on Caffeine tolerance.')
  })

  it('warns when tolerance has dropped and a withdrawal window is open', async () => {
    const { dm, sent } = await start()
    for (let d = 33; d >= 5; d--) await store.addEntry('u1', { ts: NOW - d * DAY, slug: 'alprazolam', name: 'Alprazolam', amount: 1, unit: 'mg', space: 'dm:u1', room: 'dm-u1', at: NOW })
    await dm('dose status')
    assert.match(sent[0]!, /• \*\*Benzodiazepines\*\* ▰+▱+ \d+% (low|partial) — baseline about Sun, Jan 10\n {2}⚠️ Tolerance has fallen a long way from where it was\. A dose that was normal before the break can now be an overdose; start far lower\./)
    assert.ok(!sent[0]!.includes('GABAergic'))
    assert.match(sent[0]!, /\*\*Withdrawal\*\*\n• \*\*Benzodiazepine\*\*: withdrawal window open \(used on 28 of the 28 days before the last dose\); likely building, usually worst until about Sat, Jan 9, easing by about Sat, Jan 23\. Common signs: .+ Stopping abruptly can cause seizures\. Tapering with a doctor is the safe way down\./)
    assert.match(sent[0]!, /🚑/)
  })

  it('fetches a substance once and falls back to the saved copy', async () => {
    const { dm, sent, net, time } = await start()
    await dm('substance acid')
    assert.match(sent[0]!, /^\*\*LSD\*\* — psychedelic\n• sublingual: light 15–75µg, common 75–150µg, strong 150–300µg, heavy 300µg\+ · onset 15m–30m, total 8h–12h, after-effects 12h–2d\n• Tolerance: builds almost immediately after ingestion; baseline after 5 days \(psychedelic model\)\n• Cross-tolerance: psychedelics\n• Avoid with: ☠️ Lithium, 🛑 Tramadol/)
    assert.match(sent[0]!, /\[PsychonautWiki\]\(<https:\/\/psychonautwiki\.org\/wiki\/LSD>\) · \[TripSit\]\(<https:\/\/tripsit\.me\/factsheets\/lsd>\) · \[Erowid search\]/)
    assert.deepStrictEqual(net.calls.sort(), ['combos.json', 'drugs.json', 'pw:acid'])
    await dm('substance lsd')
    await dm('substance acid')
    assert.strictEqual(net.calls.length, 3)
    time.advance(8 * DAY)
    net.down = true
    await dm('substance lsd')
    assert.match(sent[3]!, /^\*\*LSD\*\*[\s\S]+\n-# The sources were unreachable, so this is a saved copy\.$/)
  })

  it('skips class pages and assumes class times where the source has none', async () => {
    const { dm, sent } = await start()
    await dm('substance zoloft')
    assert.match(sent[0]!, /^\*\*Sertraline\*\* — ssri\n/)
    await dm('substance 2c-b')
    assert.match(sent[1]!, /• Tolerance: times assumed from its class \(psychedelic model\)\n• Cross-tolerance: psychedelics/)
  })

  it('keeps your own substances and changes', async () => {
    const { dm, sent } = await start()
    await dm('substance add my tea onset 20m duration 3h common 2-4g class stimulant')
    assert.match(sent[0]!, /^Saved your substance\.\n\*\*my tea\*\* \(with your changes\) — stimulant\n• any: common 2–4g · onset 20m, total 3h/)
    await dm('dose 3g my tea')
    assert.match(sent[1]!, /^💊 Logged \*\*3g my tea\*\*\.\n• 3g: in the common range for this substance\.\n• It can take until today at 8:20pm \(20m\) to come on\./)
    await dm('substance add lsd onset 1h')
    assert.match(sent[2]!, /^I already know \*\*LSD\*\*\. Change values with `Dumbotheelephant substance set lsd <field> <value>`\.$/)
    await dm('substance set acid baseline 10 days onset 1h')
    assert.match(sent[3]!, /^Saved, for you only\.\n\*\*LSD\*\* \(with your changes\)[\s\S]+onset 1h, total 8h–12h[\s\S]+baseline after 10 days/)
    await dm('substances')
    assert.strictEqual(sent[4], '• **my tea** — your own\n• **LSD** — changed')
    await dm('substance reset acid')
    assert.strictEqual(sent[5], 'Dropped your version of `acid`.')
    await dm('substance lsd')
    assert.match(sent[6]!, /^\*\*LSD\*\* — psychedelic\n[\s\S]+baseline after 5 days/)
    await dm('substance set lsd flavour sour')
    assert.match(sent[7]!, /^Set what\?/)
  })

  it('lists, undoes and deletes doses', async () => {
    const { dm, sent, jobs } = await start()
    await dm('dose 100ug lsd 3h ago')
    await dm('dose 80mg molly')
    await dm('dose history')
    assert.strictEqual(sent[2], '2 doses:\n`#1` today at 5pm — 100µg LSD\n`#2` today at 8pm — 80mg MDMA')
    await dm('dose history mdma')
    assert.strictEqual(sent[3], '1 dose:\n`#2` today at 8pm — 80mg MDMA')
    assert.ok(jobs().includes('u1:2:onset'))
    await dm('dose undo')
    assert.strictEqual(sent[4], 'Removed **80mg MDMA** (#2).')
    assert.ok(!jobs().some(j => j.startsWith('u1:2:')))
    await dm('dose delete 7')
    assert.strictEqual(sent[5], 'You have no dose #7.')
    await dm('dose delete #1')
    assert.strictEqual(sent[6], 'Removed **100µg LSD** (#1).')
    assert.deepStrictEqual(await store.entriesSince('u1'), [])
    await dm('dose undo')
    assert.strictEqual(sent[7], 'You have no doses logged.')
  })

  it('messages at the onset, comedown and end, unless turned off', async () => {
    const { robot, dm, dms, jobs } = await start()
    await dm('dose 100ug lsd')
    assert.deepStrictEqual(jobs(), ['u1:1:comedown', 'u1:1:onset', 'u1:1:over'])
    await runDueJobs(robot, 'dose', 150)
    assert.deepStrictEqual(dms.map(d => d.to), ['u1', 'u1', 'u1'])
    const text = dms.map(d => d.content).sort()
    assert.match(text[0]!, /^⏱️ The onset window for \*\*100µg LSD\*\* has passed\. If it feels weaker than expected, timing is no longer the likely reason/)
    assert.match(text[1]!, /^✅ The main effects of \*\*100µg LSD\*\* should be over about now\. After-effects can run until about Sun, Jan 3 at 8am\.$/)
    assert.match(text[2]!, /^🌙 \*\*100µg LSD\*\* is likely past its peak now, with main effects until about tomorrow at 8am\./)
    assert.deepStrictEqual(jobs(), [])
    await dm('dose 80mg mdma')
    assert.ok(jobs().length > 0)
    await dm('dose nudges off')
    assert.deepStrictEqual(jobs(), [])
    await dm('dose 10mg oxy')
    assert.deepStrictEqual(jobs(), [])
    assert.strictEqual(dms.length, 3)
  })

  it('messages when a withdrawal window opens, after quiet hours', async () => {
    process.env.DOSE_QUIET_HOURS = '1-8'
    const { robot, dm, dms, jobs, time } = await start()
    for (let d = 28; d >= 1; d--) await store.addEntry('u1', { ts: NOW - d * DAY, slug: 'alprazolam', name: 'Alprazolam', amount: 1, unit: 'mg', space: 'dm:u1', room: 'dm-u1', at: NOW })
    await dm('dose 1mg xanax')
    assert.ok(jobs().includes('u1:wd:benzodiazepine'))
    await dm('dose nudges on')
    // 03:00 two days later: held until 08:00
    time.set(NOW + 2 * DAY + 7 * HOUR)
    await runDueJobs(robot, 'dose', 150)
    assert.ok(!dms.some(d => d.content.includes('withdrawal')))
    assert.deepStrictEqual(robot.brain.get<{ id: string, at: number }[]>('schedule:dose')!.filter(j => j.id === 'u1:wd:benzodiazepine').map(j => j.at), [NOW + 2 * DAY + 12 * HOUR])
    time.set(NOW + 2 * DAY + 12 * HOUR)
    await runDueJobs(robot, 'dose', 150)
    assert.match(dms.at(-1)!.content, /^• \*\*Benzodiazepine\*\*: withdrawal window open .+ Stopping abruptly can cause seizures\. Tapering with a doctor is the safe way down\. .+\n🚑 .+\n-# Estimates/)
  })

  it('answers the buttons only for the person who logged the dose', async () => {
    const { dm, press, jobs } = await start()
    await dm('dose 100ug lsd')
    assert.deepStrictEqual(await press('undo', 'u2', 'm-1'), ["That isn't your dose."])
    const status = await press('status', 'u1', 'm-1')
    assert.match(status[0]!, /^\*\*Active now\*\*\n• \*\*100µg LSD\*\*/)
    const ping = await press('baseline', 'u1', 'm-1')
    assert.match(ping[0]!, /^I'll message you about .+, if nothing else is logged before then\.$/)
    assert.ok(jobs().includes('u1:1:baseline'))
    assert.match((await press('mute', 'u1', 'm-1'))[0]!, /^Timeline messages are off\./)
    assert.deepStrictEqual(jobs(), [])
    assert.deepStrictEqual(await press('undo', 'u1', 'm-1'), ['Removed **100µg LSD** (#1).'])
    assert.deepStrictEqual(await store.entriesSince('u1'), [])
  })

  it('keeps one log per person wherever it is written', async () => {
    const { dm, inChan, sent, dms } = await start()
    await dm('dose 100ug lsd 1h ago')
    await inChan('dose 5mg weed smoked')
    assert.match(sent[1]!, /^💊 Logged \*\*5mg Cannabis smoked\*\*\.[\s\S]+⚠️ \*\*Cannabis \+ LSD\*\*: Caution/)
    await inChan('dose status')
    assert.match(sent[2]!, /^\*\*Active now\*\*\n• \*\*5mg Cannabis smoked\*\*.+\n• \*\*100µg LSD\*\*/)
    await dm('dose history')
    assert.strictEqual(sent[3], '2 doses:\n`#1` today at 7pm — 100µg LSD\n`#2` today at 8pm — 5mg Cannabis smoked')
    await inChan('dose export')
    assert.strictEqual(sent[4], 'Ask me for that in a DM.')
    assert.deepStrictEqual(dms, [])
  })

  it('looks up other members in a server channel only', async () => {
    const { dm, inChan, sent, bob } = await start()
    await dm('dose 150ug lsd yesterday at 6pm')
    await inChan('dose status for alice', bob)
    assert.match(sent[1]!, /^Status for alice:\n\*\*Active now\*\*\n• \*\*150µg LSD\*\* — after-effects, taken 1d 2h ago/)
    await inChan('tolerance for alice', bob)
    assert.match(sent[2]!, /^For alice:\n\*\*Tolerance \(estimates\)\*\*\n• \*\*Psychedelics\*\* ▰▰▰▰▰▰▰▱▱▱ 70%/)
    await inChan('tolerance shrooms for alice', bob)
    assert.match(sent[3]!, /^For alice:\n\*\*Tolerance for Psilocybin mushrooms \(estimates\)\*\*\n• \*\*Psychedelics\*\*/)
    await inChan('dose history week for alice', bob)
    assert.strictEqual(sent[4], '1 dose for alice:\n`#1` Wed, Dec 30 at 6pm — 150µg LSD')
    await inChan('tolerance for lsd', bob)
    assert.strictEqual(sent[5], 'No logged doses bear on LSD tolerance.')
    await inChan('dose status for carol', bob)
    assert.strictEqual(sent[6], "I don't know carol here.")
    await inChan('dose status for alice')
    assert.match(sent[7]!, /^\*\*Active now\*\*/)
    await dm('dose status for bob')
    assert.strictEqual(sent[8], 'Other people can only be looked up in a server channel you share with them.')
    await dm('dose history for bob')
    assert.strictEqual(sent[9], 'Other people can only be looked up in a server channel you share with them.')
  })

  it('takes doses from earlier days', async () => {
    const { dm, sent, jobs } = await start()
    await dm('dose 100ug lsd on dec 24 at 9pm')
    await dm('took 80mg molly last friday')
    await dm('dose 10mg oxy 3 days ago at 8am')
    await dm('dose 1mg xanax on 2026-11-30')
    assert.match(sent[0]!, /^💊 Logged \*\*100µg LSD\*\*, taken Thu, Dec 24 at 9pm\./)
    assert.deepStrictEqual((await store.entriesSince('u1')).map(e => [e.name, new Date(e.ts).toISOString()]), [
      ['Alprazolam', '2026-11-30T12:00:00.000Z'], ['LSD', '2026-12-24T21:00:00.000Z'], ['MDMA', '2026-12-25T12:00:00.000Z'], ['Oxycodone', '2026-12-28T08:00:00.000Z']
    ])
    // nothing left to announce
    assert.deepStrictEqual(jobs(), [])
    await dm('dose 100ug lsd on 2027-01-05')
    assert.match(sent[4]!, /^I couldn't read that\./)
    await dm('dose sources')
    assert.match(sent[5]!, /^\*\*Where the data comes from\*\*\n• PsychonautWiki \(CC BY-SA 4\.0\).+\n• TripSit \(Copyright TripSit, PolyForm Noncommercial License 1\.0\.0\).+<https:\/\/tripsit\.me> · <https:\/\/polyformproject\.org\/licenses\/noncommercial\/1\.0\.0>/)
  })

  it('shows the curve and numbers behind a tolerance estimate', async () => {
    const { dm, sent } = await start()
    await dm('dose 7g shrooms yesterday at 9pm')
    await dm('dose 100ug lsd on dec 20')
    await dm('took 1mg xanax 3 days ago')
    await dm('tolerance')
    assert.match(sent[3]!, /\n-# `tolerance details` shows the curve and numbers behind this\.\n-# Estimates/)
    assert.doesNotMatch(sent[3]!, /◦/)
    await dm('tolerance details')
    const text = sent[4]!
    assert.match(text, /^\*\*Tolerance \(estimates\)\*\*\n• \*\*Psychedelics\*\* .+baseline about Mon, Jan 11.+\n {2}◦ factor = 2\.801 × days\^-0\.413 · 1 at 12\.1 d\n {2}◦ 7g Psilocybin mushrooms, Wed, Dec 30 at 9pm · age 1\.0 d · factor 2\.85\n {2}◦ weight 2\.80 \(7g ÷ 2\.5g common, whole material\) · extra 5\.18 · level 84%\n {2}◦ baseline <5% · factor <1\.019 · 11\.6 d after dose\n/)
    assert.match(text, /• \*\*Benzodiazepines\*\* .+\n {2}◦ exposure 1\.0 d per dose · 90% after \d+ days · halving [\d.]+ d\n {2}◦ Alprazolam half [\d.]+ d · zero [\d.]+ d \(PsychonautWiki\)\n {2}◦ doses 1 · last 1mg Alprazolam, Mon, Dec 28 at 8pm · age 3\.0 d · level \d+% · peak \d+%\n {2}◦ baseline <5% · [\d.]+ d after last dose\nbands: baseline <5% · low <35% · partial <70% · high\n-# Estimates/)
    await dm('tolerance details lsd')
    assert.match(sent[5]!, /^\*\*Tolerance for LSD \(estimates\)\*\*\n• \*\*Psychedelics\*\*.+\n {2}◦ factor = /)
  })

  it('checks a planned dose against cross-tolerance at that time', async () => {
    const { dm, sent, time } = await start()
    await dm('dose 7g shrooms yesterday at 9pm')
    await dm('dose check 110ug lsd')
    assert.match(sent[1]!, /^\*\*110µg LSD\*\*, if taken now:\n[\s\S]+• With current tolerance, matching 110µg would take more than a heavy dose \(300µg\+\); waiting is the safer way\. Tolerance is back to baseline about Mon, Jan 11\.\n {2}◦ 110µg \+ 5\.18 × 113µg common = 693µg · factor 2\.85 · weight 2\.80 from 7g Psilocybin mushrooms\n/)
    await dm('dose check 110ug lsd on jan 6 at 9pm')
    assert.match(sent[2]!, /^\*\*110µg LSD\*\*, if taken Wed, Jan 6 at 9pm:\n• 110µg: in the common range for sublingual use\.\n• It can take until Wed, Jan 6 at 9:30pm \(30m\) to come on\./)
    assert.match(sent[2]!, /• With current tolerance, the effect of 110µg would take roughly 190µg \(a folklore curve, not a measurement\)\. Baseline about Mon, Jan 11\.\n {2}◦ 110µg \+ 0\.71 × 113µg common = 190µg · factor 1\.25 · weight 2\.80 from 7g Psilocybin mushrooms\n/)
    await dm('dose check 110ug lsd on jan 20')
    assert.match(sent[3]!, /^\*\*110µg LSD\*\*, if taken Wed, Jan 20 at 12pm:/)
    assert.doesNotMatch(sent[3]!, /With current tolerance|Psychedelics/)
    assert.deepStrictEqual((await store.entriesSince('u1')).map(e => e.name), ['Psilocybin mushrooms'])
    // a refresh by the canonical name keeps the dried ranges
    time.advance(8 * DAY)
    await dm('tolerance details')
    assert.match(sent[4]!, /weight 2\.80 \(7g ÷ 2\.5g common, whole material\)/)
  })

  it('reads grams of mushrooms as dried material, not as psilocybin', async () => {
    const { dm, sent } = await start()
    await dm('dose 2g shrooms')
    assert.match(sent[0]!, /^💊 Logged \*\*2g Psilocybin mushrooms\*\*\.\n• 2g: in the common range for oral use\.\n/)
    await dm('dose check 20mg shrooms')
    assert.match(sent[1]!, /^\*\*20mg Psilocybin mushrooms\*\*, if taken now:\n/)
    assert.doesNotMatch(sent[1]!, /doses active/)
    await dm('substance shrooms')
    assert.match(sent[2]!, /• oral: light 2\.5–10mg, common 10–25mg, strong 25–50mg, heavy 50mg\+; whole material light 0\.5–1\.5g, common 1\.5–3\.5g/)
  })

  it('needs an age-restricted channel in a server', async () => {
    const { inChan, sent, alice } = await start()
    await inChan('dose 100ug lsd', alice, 'plain')
    assert.deepStrictEqual(await store.entriesSince('u1'), [])
    assert.ok(!sent.some(s => s.includes('Logged')))
  })

  it('sets how long doses are kept and forgets everything on request', async () => {
    const { robot, dm, sent, jobs } = await start()
    await store.addEntry('u1', { ts: NOW - 100 * DAY, slug: 'lsd', name: 'LSD', space: 'dm:u1', room: 'dm-u1', at: NOW })
    await dm('dose keep 7 days')
    assert.strictEqual(sent[0], 'The shortest is 30 days, since tolerance estimates need that much history.')
    await dm('dose keep 90 days')
    assert.strictEqual(sent[1], 'Doses older than 90 days are dropped from now on (1 removed).')
    await dm('dose keep forever')
    assert.strictEqual(sent[2], 'Doses are kept until you delete them.')
    await dm('substance add my tea onset 20m')
    await dm('dose 100ug lsd')
    await dm('dose forget everything')
    assert.match(sent[5]!, /^This deletes every dose you logged and your own substances, for good\./)
    assert.strictEqual((await store.entriesSince('u1')).length, 1)
    await dm('dose forget everything confirm')
    assert.strictEqual(sent[6], 'Deleted 1 dose, your substances and your settings.')
    assert.deepStrictEqual(await store.entriesSince('u1'), [])
    assert.deepStrictEqual(await catalog.patchesOf('u1'), {})
    assert.deepStrictEqual(jobs(), [])
    assert.strictEqual(robot.brain.get('dose:settings:u1'), null)
  })
})
