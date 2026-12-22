import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { MAX_PER_PERSON, parseRequest, snoozeAt } from '../scripts/Remind.ts'
import { setupRobot, chat, brainUser, sendReturnsIds } from './helpers/setup.ts'
import { clock, discordMessage, fakeClient, runDueJobs, tick, withMessage } from './helpers/fakes.ts'

// mon 2026-11-16 10:00 utc
const NOW = Date.UTC(2026, 10, 16, 10, 0)

const HINT = '\n↩️ Reply `snooze 2h` or `done`.'

describe('Remind request parsing', () => {
  it('splits time-first and time-last phrasings', () => {
    for (const [text, message] of [
      ['in 5 minutes to stretch', 'stretch'],
      ['to stretch in 5 minutes', 'stretch'],
      ['at 3pm to call mom', 'call mom'],
      ['to call mom at 3pm', 'call mom'],
      ['to talk to bob on friday at 10', 'talk to bob'],
      ['tonight that I owe vikraman £12.08', 'I owe vikraman £12.08'],
      ['at 11pm I owe vikraman £12.08', 'I owe vikraman £12.08'],
      ['at 11pm today to pay vikraman £12.08', 'pay vikraman £12.08'],
      ['about the meeting in half an hour', 'about the meeting'],
      ['tomorrow call bob at 3', 'call bob'],
      ['in 5: stretch', 'stretch'],
      ['in 10 minutes - stretch', 'stretch'],
      ['in 10 minutes — to stretch', 'stretch'],
      ['of the dentist tomorrow', 'the dentist'],
      ['in 5 for the call', 'for the call'],
      ['in 5 re the call', 're the call']
    ] as const) assert.strictEqual(parseRequest(text, 'UTC', NOW)?.message, message, text)
  })
  it('keeps " to " inside the message', () => {
    const parsed = parseRequest('tomorrow at 9am to talk to bob about moving to rust', 'UTC', NOW)
    assert.strictEqual(parsed?.message, 'talk to bob about moving to rust')
    assert.strictEqual(parsed?.when.at, Date.UTC(2026, 10, 17, 9, 0))
  })
  it('parses recurring requests', () => {
    const parsed = parseRequest('every weekday at 9am to post standup', 'UTC', NOW)
    assert.strictEqual(parsed?.message, 'post standup')
    assert.strictEqual(parsed?.when.repeat?.kind, 'weekly')
  })
  it('rejects requests without a time', () => {
    assert.strictEqual(parseRequest('to stretch', 'UTC', NOW), undefined)
    assert.strictEqual(parseRequest('sometime to stretch', 'UTC', NOW), undefined)
  })
})

describe('Remind', () => {
  const state = setupRobot('Remind.ts', { envVars: ['OWNER_USER_ID', 'DEFAULT_TIMEZONE'] })

  it('acknowledges one-off and recurring reminders', async () => {
    clock(NOW)
    const { sent, ask } = chat(state)
    await ask('remind me in 5 minutes to stretch')
    await ask('remind me every weekday at 9am to post standup')
    assert.deepStrictEqual(sent, ["Ok, I'll remind you in 5 minutes: stretch", "Ok, I'll remind you every weekday at 9am: post standup"])
  })
  it('takes polite phrasings and reminders without a message', async () => {
    clock(NOW)
    const { robot, sent, ask } = chat(state)
    await ask('can you please remind me tonight that I owe vikraman £12.08')
    await ask('remind me in 10 minutes')
    await ask('remind me to stretch every other day at 8am')
    assert.deepStrictEqual(sent, [
      "Ok, I'll remind you today at 8pm: I owe vikraman £12.08",
      "Ok, I'll remind you in 10 minutes.",
      "Ok, I'll remind you every 2 days, starting tomorrow at 8am: stretch"
    ])
    await runDueJobs(robot, 'remind')
    assert.ok(sent.includes('<@test-user> here is the reminder you asked for.' + HINT))
  })
  it('names the timezone only when it is not the default', async () => {
    clock(NOW)
    state.robot.brain.set('tz:user:test-user', 'Asia/Tokyo')
    const { sent, ask } = chat(state)
    await ask('remind me to call mom at 3pm')
    assert.strictEqual(sent[0], "Ok, I'll remind you tomorrow at 3pm (Asia/Tokyo): call mom")
  })
  it('uses DEFAULT_TIMEZONE when the requester has none', async () => {
    process.env.DEFAULT_TIMEZONE = 'America/New_York'
    clock(NOW)
    const { robot, sent, ask } = chat(state)
    await ask('remind me at 3pm to leave')
    assert.strictEqual(sent[0], "Ok, I'll remind you today at 3pm: leave")
    assert.strictEqual(robot.brain.get<{ tz: string }[]>('schedule:remind')![0]!.tz, 'America/New_York')
  })
  it('explains the formats when it cannot parse the time', async () => {
    const { sent, ask } = chat(state)
    await ask('remind me in 5 eons to stretch')
    assert.match(sent[0]!, /couldn't find a time/)
    assert.match(sent[0]!, /every weekday at 9am/)
  })
  it('fires when due and forgets one-off reminders', async () => {
    const { robot, sent, ask } = chat(state)
    await ask('remind me in 5 minutes to stretch')
    await runDueJobs(robot, 'remind')
    assert.strictEqual(sent[1], '<@test-user> reminder: stretch' + HINT)
    assert.deepStrictEqual(robot.brain.get('schedule:remind'), [])
  })
  it('notifies the target, by name or mention', async () => {
    const { robot, sent, ask } = chat(state)
    brainUser(robot, 'bob-id', 'bob')
    brainUser(robot, '12345', 'carol')
    await ask('remind bob to stretch in 1 minute')
    assert.strictEqual(sent[0], "Ok, I'll remind <@bob-id> in 1 minute: stretch")
    await runDueJobs(robot, 'remind')
    assert.strictEqual(sent[1], '<@bob-id> reminder: stretch' + HINT)
    await ask('remind <@12345> in 5 minutes to review')
    assert.strictEqual(sent[2], "Ok, I'll remind <@12345> in 5 minutes: review")
  })
  it('never pings unknown names, everyone or roles', async () => {
    const { sent, ask } = chat(state)
    await ask('remind nobody-known in 5 minutes to stretch')
    await ask('remind everyone in 5 minutes to stretch')
    await ask('remind <@&42> in 5 minutes to stretch')
    assert.strictEqual(sent[0], "Ok, I'll remind @​nobody-known in 5 minutes: stretch")
    assert.strictEqual(sent[1], "Ok, I'll remind @​everyone in 5 minutes: stretch")
    assert.doesNotMatch(sent[2]!, /<@&42>/)
  })
  it('lists reminders in this room, numbered by due time', async () => {
    clock(NOW)
    const { robot, sent, ask } = chat(state)
    brainUser(robot, 'bob-id', 'bob')
    await ask('remind bob in 1 hour to review PR')
    await ask('remind me every weekday at 9am to post standup')
    await ask('remind me in 5 minutes to stretch')
    await ask('remind me in 5 minutes to elsewhere', { room: 'other-room' })
    await ask('list reminders')
    assert.strictEqual(sent[4], [
      '1. today at 10:05am for <@test-user>: stretch',
      '2. today at 11am for <@bob-id>: review PR',
      '3. tomorrow at 9am, every weekday at 9am for <@test-user>: post standup'
    ].join('\n'))
    await ask('my reminders', { room: 'other-room' })
    assert.strictEqual(sent[5], '1. today at 10:05am for <@test-user>: elsewhere')
  })
  it('shows only your reminders, keeping room numbers', async () => {
    clock(NOW)
    const { robot, sent, ask } = chat(state)
    brainUser(robot, 'bob-id', 'bob')
    await ask('remind bob in 1 minute to review PR')
    await ask('remind me in 5 minutes to stretch')
    await ask('my reminders')
    assert.strictEqual(sent[2], '2. today at 10:05am for <@test-user>: stretch')
  })
  it('says when there is nothing pending', async () => {
    const { sent, ask } = chat(state)
    await ask('list reminders')
    await ask('my reminders')
    assert.deepStrictEqual(sent, ['No pending reminders in this room.', "You don't have any pending reminders."])
  })
  it('cancels a reminder by number', async () => {
    const { robot, sent, ask } = chat(state)
    await ask('remind me in 5 minutes to stretch')
    await ask('cancel reminder 1')
    assert.strictEqual(sent[1], 'Cancelled reminder for <@test-user>: stretch')
    assert.deepStrictEqual(robot.brain.get('schedule:remind'), [])
    await ask('forget reminder 1')
    assert.match(sent[2]!, /no reminder 1 here/)
  })
  it('only lets the setter, target or owner cancel', async () => {
    process.env.OWNER_USER_ID = 'owner-id'
    const { robot, sent, ask } = chat(state)
    brainUser(robot, 'bob-id', 'bob')
    const eve = brainUser(robot, 'eve-id', 'eve')
    const owner = brainUser(robot, 'owner-id', 'owner')
    await ask('remind bob in 5 minutes to stretch')
    await ask('cancel reminder 1', { user: eve })
    assert.match(sent[1]!, /Only the person/)
    await ask('cancel reminder 1', { user: owner })
    assert.match(sent[2]!, /^Cancelled/)
  })
  it('migrates legacy reminders on brain connect', async () => {
    const { robot, sent } = chat(state)
    robot.brain.set('reminders', [
      { id: 'old-1', targetId: 'bob-id', targetName: 'bob', room: 'test-room', message: 'legacy', dueAt: Date.now() + 30 }
    ])
    robot.brain.emit('connected')
    assert.strictEqual(robot.brain.get('reminders'), null)
    await tick(80)
    assert.strictEqual(sent[0], '<@bob-id> reminder: legacy' + HINT)
  })
  it('limits reminders per person and hourly repeats for others', async () => {
    delete process.env.OWNER_USER_ID
    const { robot, sent, ask } = chat(state)
    brainUser(robot, 'bob-id', 'bob')
    await ask('remind bob every 10 minutes to drink water')
    assert.strictEqual(sent[0], 'Repeating reminders for someone else can be at most hourly.')
    await ask('remind me every 10 minutes to drink water')
    assert.match(sent[1]!, /^Ok, I'll remind you every 10 minutes/)
    robot.brain.set('schedule:remind', Array.from({ length: MAX_PER_PERSON }, (_, i) => ({ id: `r${i}`, at: Date.now() + 3_600_000, tz: 'UTC', data: { targetId: 'test-user', targetName: 'x', room: 'other', message: 'm', byId: 'test-user' } })))
    await ask('remind me in 5 minutes to stretch')
    assert.match(sent[2]!, new RegExp(`^You already have ${MAX_PER_PERSON} reminders set`))
  })
})

describe('Remind snoozing', () => {
  const state = setupRobot('Remind.ts', { envVars: ['OWNER_USER_ID', 'DEFAULT_TIMEZONE'] })

  interface Stored { at: number, data: { message: string, targetId?: string } }
  const jobs = () => state.robot.brain.get<Stored[]>('schedule:remind') ?? []

  // fire one reminder, then say things as replies to it
  const fired = async (request = 'remind me in 5 minutes to stretch') => {
    const c = chat(state)
    sendReturnsIds(c.robot, 'm')
    await c.ask(request)
    await runDueJobs(c.robot, 'remind')
    const reply = async (text: string, { to = 'm-2', user = c.user, named = false }: { to?: string | null, user?: typeof c.user, named?: boolean } = {}) => {
      withMessage(user, { ...discordMessage('test-room', String(user.id)), ...to ? { reference: { messageId: to } } : {} })
      await c.say(named ? `@${c.robot.name} ${text}` : text, { user })
      await tick()
      withMessage(user, undefined)
    }
    return { ...c, reply }
  }

  it('reads snooze times', () => {
    assert.equal(snoozeAt('', 'UTC', NOW), NOW + 3_600_000)
    assert.equal(snoozeAt('2h', 'UTC', NOW), NOW + 7_200_000)
    assert.equal(snoozeAt('for 30 minutes', 'UTC', NOW), NOW + 1_800_000)
    assert.equal(snoozeAt('until tomorrow at 9', 'UTC', NOW), Date.UTC(2026, 10, 17, 9, 0))
    assert.equal(snoozeAt('every day at 9', 'UTC', NOW), undefined)
    assert.equal(snoozeAt('whenever', 'UTC', NOW), undefined)
  })
  it('snoozes by a plain reply', async () => {
    const { sent, reply } = await fired()
    assert.deepEqual(jobs(), [])
    await reply('snooze 2h')
    assert.match(sent[2]!, /^Ok, again .*: stretch$/)
    assert.equal(jobs().length, 1)
    assert.equal(jobs()[0]!.data.message, 'stretch')
    assert.ok(Math.abs(jobs()[0]!.at - Date.now() - 7_200_000) < 5000)
    // once only
    await reply('snooze')
    assert.equal(sent[3], 'That one is already snoozed.')
    assert.equal(jobs().length, 1)
  })
  it('marks done by a plain reply and leaves chatter alone', async () => {
    const { sent, reply } = await fired()
    await reply('thanks, will do')
    await reply('done', { to: 'elsewhere' })
    await reply('done', { to: null })
    assert.equal(sent.length, 2)
    await reply('done')
    assert.equal(sent[2], 'Done ✅')
    await reply('snooze 1h')
    assert.equal(sent[3], 'That one is already done.')
  })
  it('snoozes your latest reminder without a reply', async () => {
    const { sent, reply } = await fired()
    await reply('snooze 10m', { to: null, named: true })
    assert.match(sent[2]!, /^Ok, again /)
    await reply('snooze 10m', { to: null, named: true })
    assert.equal(sent[3], 'Reply to a reminder to snooze it.')
  })
  it('refuses strangers and unreadable times', async () => {
    const { robot, sent, reply } = await fired()
    await reply('snooze', { user: brainUser(robot, 'eve-id', 'eve') })
    assert.equal(sent[2], "That reminder isn't yours.")
    await reply('snooze until whenever')
    assert.match(sent[3]!, /^I couldn't read that time/)
    assert.deepEqual(jobs(), [])
  })
  it('stops a repeating reminder by reply', async () => {
    const { sent, reply } = await fired('remind me every 2 hours to drink water')
    assert.equal(sent[1], '<@test-user> reminder: drink water\n↩️ Reply `snooze 2h`, or `stop` to end it.')
    assert.equal(jobs().length, 1)
    await reply('stop')
    assert.equal(sent[2], 'Stopped: drink water')
    assert.deepEqual(jobs(), [])
  })
})

describe('Remind controls', () => {
  const state = setupRobot('Remind.ts', { envVars: ['OWNER_USER_ID', 'DEFAULT_TIMEZONE'], deferLoad: true })

  interface Out { content: string, components?: { components: { label: string }[] }[], allowedMentions?: { users?: string[] } }

  const discord = async () => {
    const outs: Out[] = []
    const edits: (Out & { id: string })[] = []
    const reacts: string[] = []
    const channel = {
      send: async (o: Out | string) => {
        outs.push(typeof o === 'string' ? { content: o } : o)
        return { id: `c-${outs.length}`, react: async (emoji: string) => { reacts.push(emoji) } }
      },
      messages: { edit: async (id: string, o: Out) => { edits.push({ id, ...o }) } }
    }
    const client = await fakeClient(state, { channels: { cache: new Map<string, unknown>([['test-room', channel]]) } })
    return { client, outs, edits, reacts, ...chat(state) }
  }

  const press = async (client: Awaited<ReturnType<typeof discord>>['client'], id: string, userId: string, messageId: string) => {
    const said: string[] = []
    client.emit('interactionCreate', {
      customId: `ctl|remind|${id}`,
      user: { id: userId },
      message: { id: messageId },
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

  it('puts buttons and reactions on one-off reminders only', async () => {
    const { robot, outs, reacts, ask } = await discord()
    await ask('remind me in 5 minutes to stretch')
    await ask('remind me every 2 hours to drink water')
    await runDueJobs(robot, 'remind')
    const once = outs.find(o => o.content.includes('stretch'))!
    assert.deepEqual(once.components![0]!.components.map(b => b.label), ['Done', '+1h', 'Tomorrow'])
    assert.deepEqual(once.allowedMentions!.users, ['test-user'])
    assert.deepEqual(reacts, ['✅', '💤'])
    assert.equal(outs.some(o => o.content.includes('drink water') && o.components), false)
  })
  it('snoozes and finishes from the buttons', async () => {
    const { robot, client, outs, edits, ask } = await discord()
    await ask('remind me in 5 minutes to stretch')
    await runDueJobs(robot, 'remind')
    const id = `c-${outs.findIndex(o => o.content.includes('reminder: stretch')) + 1}`
    assert.deepEqual(await press(client, 'hour', 'eve-id', id), ["That reminder isn't yours."])
    assert.match((await press(client, 'hour', 'test-user', id))[0]!, /^Ok, again .*: stretch$/)
    assert.match(edits[0]!.content, /^💤 <@test-user> reminder: stretch \(again /)
    assert.deepEqual(edits[0]!.components, [])
    assert.equal(robot.brain.get<unknown[]>('schedule:remind')!.length, 1)
    assert.deepEqual(await press(client, 'done', 'test-user', id), ['That one is already snoozed.'])
  })
  it('marks done from a reaction without a reply', async () => {
    const { robot, client, outs, edits, ask } = await discord()
    await ask('remind me in 5 minutes to stretch')
    await runDueJobs(robot, 'remind')
    const at = outs.findIndex(o => o.content.includes('reminder: stretch'))
    const before = outs.length
    client.emit('messageReactionAdd', { emoji: { name: '✅' }, message: { id: `c-${at + 1}`, channelId: 'test-room' } }, { id: 'test-user' })
    await tick()
    assert.equal(edits[0]!.content, '✅ <@test-user> reminder: stretch')
    assert.equal(outs.length, before)
  })
})
