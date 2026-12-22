import type { Robot } from 'hubot'

import { anchorOf, postAnchored, type Anchor } from './anchors.ts'
import { allowsRoomAsync } from './policy.ts'
import type { FileOut } from './rooms.ts'

// buttons and reactions on anchored messages

export interface ControlContext {
  robot: Robot
  anchor: Anchor
  messageId: string
  room: string
  userId: string
  userName?: string
  via: 'button' | 'reaction'
  // form answers by field id
  values: Record<string, string>
  // reaction taken back
  removed: boolean
}

export interface Answer {
  text: string
  files?: FileOut[]
}

export interface Field {
  id: string
  label: string
  placeholder?: string
  value?: string
  required?: boolean
}

export interface Form {
  title: string
  fields: Field[]
}

export type Style = 'primary' | 'secondary' | 'success' | 'danger'

export interface Control {
  id: string
  label: string
  emoji?: string
  style?: Style
  // also works as a reaction with its emoji
  reaction?: boolean
  // runs again when the reaction is taken back
  undoable?: boolean
  // reaction only
  buttonless?: boolean
  // asked in a pop-up before running
  form?: Form | ((anchor: Anchor) => Form | undefined)
  // answer: private for buttons, public for reactions
  run: (ctx: ControlContext) => Promise<Answer | string | void> | Answer | string | void
}

export interface ControlSet {
  // anchor kind these act on
  kind: string
  feature?: string
  controls: Control[]
}

const sets = new Map<string, ControlSet>()

export const defineControls = (set: ControlSet) => { sets.set(set.kind, set) }

const PREFIX = 'ctl'
const SEP = '|'
const STYLES: Record<Style, number> = { primary: 1, secondary: 2, success: 3, danger: 4 }
const ROW = 5
const EPHEMERAL = 64
const MAX_TITLE = 45
// reactions answer in public, so not too often
export const REACTION_COOLDOWN_MS = 20_000

const picked = (kind: string, ids?: string[]): Control[] => {
  const all = sets.get(kind)?.controls ?? []
  return ids ? ids.flatMap(id => all.filter(c => c.id === id)) : all
}

// discord component rows for a message
export const buttonRows = (kind: string, ids?: string[], labels: Record<string, string> = {}): unknown[] => {
  const buttons = picked(kind, ids).filter(c => !c.buttonless).map(c => ({
    type: 2,
    style: STYLES[c.style ?? 'secondary'],
    label: labels[c.id] ?? c.label,
    ...c.emoji ? { emoji: { name: c.emoji } } : {},
    custom_id: [PREFIX, kind, c.id].join(SEP)
  }))
  const rows: unknown[] = []
  for (let i = 0; i < buttons.length; i += ROW) rows.push({ type: 1, components: buttons.slice(i, i + ROW) })
  return rows
}

export const reactionsOf = (kind: string, ids?: string[]): string[] =>
  picked(kind, ids).flatMap(c => c.reaction && c.emoji ? [c.emoji] : [])

interface Reactable { react?: (emoji: string) => Promise<unknown> }

// seed a sent message with its reaction controls
export const addReactions = async (sent: unknown, kind: string, ids?: string[]) => {
  const message = (Array.isArray(sent) ? sent[0] : sent) as Reactable | undefined
  if (typeof message?.react !== 'function') return
  try {
    for (const emoji of reactionsOf(kind, ids)) await message.react(emoji)
  } catch {}
}

const clip = (text: string, max: number): string => text.length > max ? `${text.slice(0, max - 1)}…` : text

const modalFor = (kind: string, control: Control, messageId: string, form: Form) => ({
  custom_id: [PREFIX, kind, control.id, messageId].join(SEP),
  title: clip(form.title, MAX_TITLE),
  components: form.fields.slice(0, ROW).map(f => ({
    type: 1,
    components: [{ type: 4, custom_id: f.id, label: clip(f.label, MAX_TITLE), style: 1, required: f.required ?? false, ...f.placeholder ? { placeholder: f.placeholder } : {}, ...f.value ? { value: f.value } : {} }]
  }))
})

interface Reply {
  content: string
  flags?: number
  files?: { attachment: Buffer, name: string }[]
}

export interface Interaction {
  customId?: string
  user?: { id: string, username?: string, bot?: boolean }
  channelId?: string
  message?: { id: string } | null
  isButton?: () => boolean
  isModalSubmit?: () => boolean
  fields?: { getTextInputValue: (id: string) => string }
  showModal?: (modal: unknown) => Promise<unknown>
  reply?: (o: Reply) => Promise<unknown>
  deferReply?: (o: { flags: number }) => Promise<unknown>
  editReply?: (o: Reply) => Promise<unknown>
  deleteReply?: () => Promise<unknown>
}

interface ReactionLike {
  emoji: { name: string }
  message: { id: string, channelId: string }
}

const answerOf = (result: Answer | string | void): Answer | undefined =>
  typeof result === 'string' ? { text: result } : result || undefined

const formOf = (control: Control, anchor: Anchor): Form | undefined =>
  typeof control.form === 'function' ? control.form(anchor) : control.form

const installed = new WeakSet<object>()

// wires the client once
export const installControls = (robot: Robot) => {
  const client = robot.adapter?.client as { on?: (event: string, listener: (...args: never[]) => void) => void } | undefined
  if (!client || typeof client.on !== 'function' || installed.has(client)) return
  installed.add(client)

  const run = async (control: Control, ctx: ControlContext): Promise<Answer | undefined> => {
    try {
      return answerOf(await control.run(ctx))
    } catch (error) {
      robot.logger.error(`controls: ${ctx.anchor.kind}.${control.id} failed: ${String(error)}`)
      return { text: "Something went wrong, that didn't happen." }
    }
  }

  client.on('interactionCreate', (async (i: Interaction) => {
    const [prefix, kind, id, formMessage] = (i.customId ?? '').split(SEP)
    const set = kind ? sets.get(kind) : undefined
    const control = set?.controls.find(c => c.id === id)
    const submitted = Boolean(i.isModalSubmit?.())
    if (prefix !== PREFIX || !set || !control || !i.user || !(submitted || i.isButton?.())) return
    try {
      const messageId = formMessage ?? i.message?.id
      const anchor = anchorOf(robot, messageId, kind)
      if (!anchor || !messageId) {
        await i.reply?.({ content: "That message is too old, I've lost track of what it was about.", flags: EPHEMERAL })
        return
      }
      if (set.feature && !await allowsRoomAsync(robot, anchor.room, set.feature)) {
        await i.reply?.({ content: "That isn't enabled here.", flags: EPHEMERAL })
        return
      }
      const form = submitted ? undefined : formOf(control, anchor)
      if (form) {
        await i.showModal?.(modalFor(set.kind, control, messageId, form))
        return
      }
      const fields = submitted ? formOf(control, anchor)?.fields ?? [] : []
      const values = Object.fromEntries(fields.map(f => {
        try { return [f.id, i.fields?.getTextInputValue(f.id)?.trim() ?? ''] } catch { return [f.id, ''] }
      }))
      await i.deferReply?.({ flags: EPHEMERAL })
      const answer = await run(control, { robot, anchor, messageId, room: anchor.room, userId: i.user.id, userName: i.user.username, via: 'button', values, removed: false })
      if (answer) await i.editReply?.({ content: answer.text, files: (answer.files ?? []).map(f => ({ attachment: Buffer.from(f.data), name: f.name })) })
      else await i.deleteReply?.()
    } catch (error) {
      robot.logger.warn(`controls: ${kind}.${id}: ${String(error)}`)
    }
  }))

  // message:control -> last public answer
  const cooled = new Map<string, number>()

  const onReaction = (removed: boolean) => (async (reaction: ReactionLike, user: { id: string, bot?: boolean, username?: string }) => {
    if (user.bot) return
    const messageId = reaction.message?.id
    const anchor = anchorOf(robot, messageId)
    const set = anchor && sets.get(anchor.kind)
    const control = set?.controls.find(c => c.reaction && c.emoji === reaction.emoji?.name)
    if (!anchor || !set || !control || (removed && !control.undoable)) return
    if (set.feature && !await allowsRoomAsync(robot, anchor.room, set.feature)) return
    const key = `${messageId}:${control.id}`
    const now = Date.now()
    if (!control.undoable) {
      if (now - (cooled.get(key) ?? 0) < REACTION_COOLDOWN_MS) return
      cooled.set(key, now)
      if (cooled.size > 1000) cooled.clear()
    }
    const answer = await run(control, { robot, anchor, messageId, room: anchor.room, userId: user.id, userName: user.username, via: 'reaction', values: {}, removed })
    if (answer) await postAnchored(robot, anchor.room, answer.text, { kind: anchor.kind, ref: anchor.ref, files: answer.files, replyTo: messageId, feature: set.feature })
  }) as never

  client.on('messageReactionAdd', onReaction(false))
  client.on('messageReactionRemove', onReaction(true))
}
