import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { MAX_ANCHORS, anchor, anchorOf, dropAnchors, messageLink } from '../scripts/lib/anchors.ts'
import { REACTION_COOLDOWN_MS, buttonRows, defineControls, installControls, reactionsOf } from '../scripts/lib/controls.ts'
import type { ControlContext } from '../scripts/lib/controls.ts'
import { setupRobot, collectRooms } from './helpers/setup.ts'
import { clock, fakeClient, settle } from './helpers/fakes.ts'

describe('anchors', () => {
  const state = setupRobot([])

  it('points messages at things and forgets the oldest', () => {
    const { robot } = state
    anchor(robot, ['a', 'b'], { kind: 'poll', ref: '7', room: 'r' }, 1)
    anchor(robot, 'c', { kind: 'market', ref: '7', room: 'r' }, 2)
    assert.deepEqual(anchorOf(robot, 'a'), { kind: 'poll', ref: '7', room: 'r', at: 1 })
    assert.equal(anchorOf(robot, 'a', 'market'), undefined)
    assert.equal(anchorOf(robot, undefined), undefined)
    dropAnchors(robot, 'poll', '7')
    assert.equal(anchorOf(robot, 'b'), undefined)
    assert.equal(anchorOf(robot, 'c')!.kind, 'market')
    for (let i = 0; i < MAX_ANCHORS; i++) anchor(robot, `n${i}`, { kind: 'x', ref: '1', room: 'r' }, 10 + i)
    assert.equal(anchorOf(robot, 'c'), undefined)
    assert.equal(anchorOf(robot, 'n0')!.at, 10)
    assert.equal(messageLink('g', 'r', 'm'), 'https://discord.com/channels/g/r/m')
  })
})

describe('controls', () => {
  const state = setupRobot([], { deferLoad: true })

  const define = (seen: ControlContext[]) => defineControls({
    kind: 'thing',
    controls: [
      { id: 'go', label: 'Go', style: 'primary', run: ctx => { seen.push(ctx); return `went ${ctx.anchor.ref}` } },
      { id: 'ask', label: 'Ask', form: a => ({ title: `Ask ${a.ref}`, fields: [{ id: 'q', label: 'What?', required: true }] }), run: ctx => `asked ${ctx.values.q}` },
      { id: 'star', label: 'Star', emoji: '⭐', reaction: true, undoable: true, buttonless: true, run: ctx => { seen.push(ctx) } },
      { id: 'peek', label: 'Peek', emoji: '👁', reaction: true, run: () => 'peeked' },
      { id: 'boom', label: 'Boom', run: () => { throw new Error('boom') } }
    ]
  })

  it('draws buttons in rows and lists reactions', () => {
    define([])
    const rows = buttonRows('thing') as { type: number, components: { label: string, custom_id: string, style: number, emoji?: { name: string } }[] }[]
    assert.deepEqual(rows.map(r => r.components.map(c => c.label)), [['Go', 'Ask', 'Peek', 'Boom']])
    assert.deepEqual(rows[0]!.components[0], { type: 2, style: 1, label: 'Go', custom_id: 'ctl|thing|go' } as never)
    assert.deepEqual(rows[0]!.components[2]!.emoji, { name: '👁' })
    assert.deepEqual((buttonRows('thing', ['boom', 'go'], { go: 'Run' }) as typeof rows)[0]!.components.map(c => c.label), ['Boom', 'Run'])
    assert.deepEqual(reactionsOf('thing'), ['⭐', '👁'])
    assert.deepEqual(buttonRows('nothing'), [])
  })

  it('runs buttons privately, forms first, and reactions in public', async () => {
    const seen: ControlContext[] = []
    define(seen)
    const client = await fakeClient(state)
    const { robot } = state
    installControls(robot)
    anchor(robot, 'm1', { kind: 'thing', ref: '42', room: 'r' })
    const sent = collectRooms(robot)
    const press = async (customId: string, values?: Record<string, string>) => {
      const calls: { modal?: { custom_id: string, title: string }, edited: string[], replies: string[], deleted: boolean } = { edited: [], replies: [], deleted: false }
      client.emit('interactionCreate', {
        customId,
        user: { id: 'u1', username: 'alice' },
        message: values ? null : { id: 'm1' },
        isButton: () => !values,
        isModalSubmit: () => Boolean(values),
        fields: { getTextInputValue: (id: string) => values?.[id] ?? '' },
        showModal: async (modal: { custom_id: string, title: string }) => { calls.modal = modal },
        reply: async (o: { content: string }) => { calls.replies.push(o.content) },
        deferReply: async () => {},
        editReply: async (o: { content: string }) => { calls.edited.push(o.content) },
        deleteReply: async () => { calls.deleted = true }
      })
      await settle()
      await settle()
      return calls
    }
    assert.deepEqual((await press('ctl|thing|go')).edited, ['went 42'])
    assert.deepEqual([seen[0]!.userId, seen[0]!.via, seen[0]!.room, seen[0]!.messageId], ['u1', 'button', 'r', 'm1'])
    const asked = await press('ctl|thing|ask')
    assert.deepEqual(asked.modal && [asked.modal.custom_id, asked.modal.title], ['ctl|thing|ask|m1', 'Ask 42'])
    assert.deepEqual((await press('ctl|thing|ask|m1', { q: ' why ' })).edited, ['asked why'])
    assert.deepEqual((await press('ctl|thing|boom')).edited, ["Something went wrong, that didn't happen."])
    assert.equal((await press('ctl|other|go')).edited.length, 0)
    assert.equal(sent.length, 0)

    const time = clock()
    const reactTo = async (event: string, emoji: string, bot = false) => {
      client.emit(event, { emoji: { name: emoji }, message: { id: 'm1', channelId: 'r' } }, { id: 'u2', bot })
      await settle()
      await settle()
    }
    await reactTo('messageReactionAdd', '👁')
    await reactTo('messageReactionAdd', '👁')
    await reactTo('messageReactionAdd', '👁', true)
    await reactTo('messageReactionRemove', '👁')
    assert.deepEqual(sent, [{ room: 'r', text: 'peeked' }])
    time.advance(REACTION_COOLDOWN_MS)
    await reactTo('messageReactionAdd', '👁')
    assert.equal(sent.length, 2)
    await reactTo('messageReactionAdd', '⭐')
    await reactTo('messageReactionRemove', '⭐')
    assert.deepEqual(seen.slice(-2).map(c => [c.via, c.removed]), [['reaction', false], ['reaction', true]])
    assert.equal(sent.length, 2)
  })
})
