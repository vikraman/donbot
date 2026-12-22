import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

import { setupRobot, collect, brainUser, sendReturnsIds } from './helpers/setup.ts'
import type { TestRobot } from './helpers/setup.ts'
import { discordMessage, fakeClient, runDueJobs, tick, withMessage } from './helpers/fakes.ts'

import { parseDue } from '../scripts/Deadlines.ts'
import { policyFor } from '../scripts/lib/policy.ts'
import { DAY_MS, fromZoned } from '../scripts/lib/time.ts'

const TZ = 'Europe/London'
// wed 19 nov 2026, 10:00
const NOW = fromZoned(2026, 11, 19, 10, 0, TZ)

// user in g1, optionally staff
const sayer = (robot: TestRobot) => async (id: string, text: string, { room = 'room', staff = false } = {}) => {
  const user = withMessage(brainUser(robot, id, id), discordMessage(room, id, { manageChannels: staff }))
  await robot.adapter.say(user, `@${robot.name} ${text}`, room)
}

describe('parseDue', () => {
  it('reads iso and month-name dates, end of day by default', () => {
    assert.strictEqual(parseDue('2026-12-12', TZ, NOW), fromZoned(2026, 12, 12, 23, 59, TZ))
    assert.strictEqual(parseDue('2026-12-12 17:00', TZ, NOW), fromZoned(2026, 12, 12, 17, 0, TZ))
    assert.strictEqual(parseDue('dec 12', TZ, NOW), fromZoned(2026, 12, 12, 23, 59, TZ))
    assert.strictEqual(parseDue('12th December at 5pm', TZ, NOW), fromZoned(2026, 12, 12, 17, 0, TZ))
    assert.strictEqual(parseDue('on Dec 3, 2026 at 9:30am', TZ, NOW), fromZoned(2026, 12, 3, 9, 30, TZ))
  })
  it('rolls a past month and day into next year, and rejects past or repeating dates', () => {
    assert.strictEqual(parseDue('jan 10', TZ, NOW), fromZoned(2027, 1, 10, 23, 59, TZ))
    assert.strictEqual(parseDue('2026-01-10', TZ, NOW), undefined)
    assert.strictEqual(parseDue('every friday', TZ, NOW), undefined)
    assert.strictEqual(parseDue('feb 30 at noonish', TZ, NOW), undefined)
  })
  it('falls back to relative times', () => {
    assert.strictEqual(parseDue('in 3 days', TZ, NOW), NOW + 3 * DAY_MS)
  })
})

describe('Deadlines', () => {
  const state = setupRobot('Deadlines.ts')
  beforeEach(() => {
    policyFor(state.robot).update(d => { d.guilds.g1 = { mode: 'professional', on: [], off: [] } })
  })

  it('lets staff add and remove deadlines, and anyone list them', async () => {
    const say = sayer(state.robot)
    const sent = collect(state.robot)
    await say('u1', 'deadline HW3 due 2099-01-01')
    assert.strictEqual(sent.at(-1), 'Only someone who can manage this channel can do that.')
    await say('u1', 'deadline HW3 due in 3 days', { staff: true })
    assert.match(sent.at(-1)!, /^📅 \*\*HW3\*\* is due .+\. I'll post a reminder the day before\.$/)
    await say('u1', 'deadline Quiz due in 2 hours', { staff: true })
    assert.doesNotMatch(sent.at(-1)!, /reminder/)
    await say('u1', 'deadline Nope due someday', { staff: true })
    assert.match(sent.at(-1)!, /couldn't tell when/)
    await say('u2', 'deadlines')
    assert.match(sent.at(-1)!, /^1\. \*\*Quiz\*\*: .+\n2\. \*\*HW3\*\*: /)
    await say('u2', 'deadlines', { room: 'other' })
    assert.match(sent.at(-1)!, /^No deadlines here/)
    await say('u2', 'remove deadline 1')
    assert.strictEqual(sent.at(-1), 'Only someone who can manage this channel can do that.')
    await say('u1', 'remove deadline 1', { staff: true })
    assert.strictEqual(sent.at(-1), 'Removed **Quiz**.')
    await say('u1', 'remove deadline 5', { staff: true })
    assert.match(sent.at(-1)!, /no deadline 5/)
  })

  it('reminds the day before, then says when it is due', async () => {
    const { robot } = state
    await sayer(robot)('u1', 'deadline HW3 due in 3 days', { staff: true })
    const sent = collect(robot)
    const fire = () => runDueJobs(robot, 'deadline')
    await fire()
    assert.match(sent.at(-1)!, /^⏰ Reminder: \*\*HW3\*\* is due /)
    const [job] = robot.brain.get<{ data: { stage: string } }[]>('schedule:deadline')!
    assert.strictEqual(job!.data.stage, 'due')
    // pretend the due time came
    robot.brain.set('schedule:deadline', [{ ...job, data: { ...job!.data, due: Date.now() } }])
    await fire()
    assert.strictEqual(sent.at(-1), '📌 **HW3** is due now.\n↩️ Reply `push 2 days` if it needs longer.')
    assert.deepStrictEqual(robot.brain.get('schedule:deadline'), [])
  })

  interface Stored { id: string, at: number, data: { stage: string, due: number, title: string } }
  const jobs = () => state.robot.brain.get<Stored[]>('schedule:deadline') ?? []

  // a reply to one of the bot's messages
  const replier = (robot: TestRobot) => async (id: string, to: string | null, text: string, { staff = false } = {}) => {
    const user = withMessage(brainUser(robot, id, id), { ...discordMessage('room', id, { manageChannels: staff }), ...to ? { reference: { messageId: to } } : {} })
    await robot.adapter.say(user, text, 'room')
    await tick()
  }

  it('marks a deadline done from a reply to its reminder', async () => {
    const { robot } = state
    sendReturnsIds(robot, 'm')
    await sayer(robot)('u1', 'deadline HW3 due in 3 days', { staff: true })
    const sent = collect(robot)
    await runDueJobs(robot, 'deadline')
    assert.match(sent[0]!, /\n↩️ Reply `done`, or `push 2 days` to move it\.$/)
    const reply = replier(robot)
    await reply('u2', 'm-2', 'done')
    assert.strictEqual(sent[1], 'Only someone who can manage this channel can do that.')
    await reply('u2', 'm-2', 'nearly there!')
    await reply('u1', null, 'done')
    assert.strictEqual(sent.length, 2)
    assert.strictEqual(jobs().length, 1)
    // whoever set it, staff or not
    await reply('u1', 'm-2', 'done')
    assert.match(sent[2]!, /^✅ \*\*HW3\*\* is done, ahead of /)
    assert.deepStrictEqual(jobs(), [])
    await reply('u1', 'm-2', 'done')
    assert.strictEqual(sent[3], "I've lost track of that deadline.")
  })

  it('pushes a deadline back, before or after it is due', async () => {
    const { robot } = state
    sendReturnsIds(robot, 'm')
    await sayer(robot)('u1', 'deadline HW3 due in 3 days', { staff: true })
    const sent = collect(robot)
    await runDueJobs(robot, 'deadline')
    const reply = replier(robot)
    const due = jobs()[0]!.data.due
    await reply('u3', 'm-2', 'push 2 days', { staff: true })
    assert.match(sent.at(-1)!, /^📅 \*\*HW3\*\* is now due /)
    assert.strictEqual(jobs()[0]!.data.due, due + 2 * DAY_MS)
    assert.strictEqual(jobs()[0]!.data.stage, 'remind')
    await reply('u3', 'm-2', 'push to 2027-03-01 17:00', { staff: true })
    assert.strictEqual(jobs()[0]!.data.due, parseDue('2027-03-01 17:00', 'Europe/London'))
    await reply('u3', 'm-2', 'push whenever', { staff: true })
    assert.match(sent.at(-1)!, /^I couldn't tell when to move it to/)
    // after it has passed
    robot.brain.set('schedule:deadline', [{ ...jobs()[0]!, data: { ...jobs()[0]!.data, stage: 'due', due: Date.now() } }])
    await runDueJobs(robot, 'deadline')
    assert.match(sent.at(-1)!, /is due now/)
    assert.deepStrictEqual(jobs(), [])
    const id = Object.keys(robot.brain.get<Record<string, unknown>>('anchors')!).at(-1)!
    await reply('u1', id, 'done')
    assert.strictEqual(sent.at(-1), '**HW3** has already passed.')
    await reply('u1', id, 'push 1 week')
    assert.match(sent.at(-1)!, /^📅 \*\*HW3\*\* is now due /)
    assert.strictEqual(jobs().length, 1)
    assert.ok(Math.abs(jobs()[0]!.data.due - Date.now() - 7 * DAY_MS) < 5000)
  })
})

describe('Deadline controls', () => {
  const state = setupRobot('Deadlines.ts', { deferLoad: true })

  interface Out { content: string, components?: { components: { label: string }[] }[], reply?: { messageReference: string } }

  it('moves and finishes deadlines from the buttons, for staff or the setter', async () => {
    const outs: Out[] = []
    const edits: Out[] = []
    const perms = (yes: boolean) => ({ has: (flag: string) => flag === 'ManageChannels' && yes })
    const message = {
      guildId: 'g1',
      guild: { members: { fetch: async (id: string) => ({ id, permissions: perms(false) }) } },
      channel: { permissionsFor: (member: { id: string }) => perms(member.id === 'staff') }
    }
    const room = {
      send: async (o: Out | string) => { outs.push(typeof o === 'string' ? { content: o } : o); return { id: `c-${outs.length}` } },
      messages: { fetch: async () => message, edit: async (_id: string, o: Out) => { edits.push(o) } }
    }
    const client = await fakeClient(state, { channels: { cache: new Map<string, unknown>([['room', room]]) } })
    const { robot } = state
    policyFor(robot).update(d => { d.guilds.g1 = { mode: 'professional', on: [], off: [] } })
    await sayer(robot)('u1', 'deadline HW3 due in 3 days', { staff: true })
    await runDueJobs(robot, 'deadline')
    const at = outs.findIndex(o => o.content.startsWith('⏰ Reminder'))
    assert.deepStrictEqual(outs[at]!.components![0]!.components.map(b => b.label), ['Done', '+1 day', '+1 week'])
    const press = async (id: string, by: string) => {
      const said: string[] = []
      client.emit('interactionCreate', {
        customId: `ctl|deadline|${id}`,
        user: { id: by },
        message: { id: `c-${at + 1}` },
        isButton: () => true,
        isModalSubmit: () => false,
        reply: async (o: { content: string }) => { said.push(o.content) },
        deferReply: async () => {},
        editReply: async (o: { content: string }) => { said.push(o.content) },
        deleteReply: async () => {}
      })
      await tick()
      return said
    }
    const due = robot.brain.get<{ data: { due: number } }[]>('schedule:deadline')![0]!.data.due
    assert.deepStrictEqual(await press('week', 'stranger'), ['Only someone who can manage this channel can do that.'])
    assert.deepStrictEqual(await press('week', 'staff'), [])
    assert.strictEqual(robot.brain.get<{ data: { due: number } }[]>('schedule:deadline')![0]!.data.due, due + 7 * DAY_MS)
    assert.match(outs.at(-1)!.content, /^📅 \*\*HW3\*\* is now due /)
    assert.strictEqual(outs.at(-1)!.reply!.messageReference, `c-${at + 1}`)
    assert.match(edits[0]!.content, /^📅 \*\*HW3\*\* moved to /)
    assert.deepStrictEqual(await press('done', 'u1'), [])
    assert.deepStrictEqual(robot.brain.get('schedule:deadline'), [])
    assert.strictEqual(edits.at(-1)!.content, '✅ **HW3** is done.')
  })
})
