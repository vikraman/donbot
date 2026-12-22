import type { Response, Robot } from 'hubot'

import { sentIds } from './discordMessage.ts'
import { postFiles, type FileOut, type PostOptions } from './rooms.ts'

// message id -> the thing it is about

export interface Anchor {
  // owning feature, e.g. market
  kind: string
  // the thing's id within that feature
  ref: string
  room: string
  at: number
}

const KEY = 'anchors'
export const MAX_ANCHORS = 3000

const isAnchors = (value: unknown): value is Record<string, Anchor> => typeof value === 'object' && value !== null && !Array.isArray(value)

const read = (robot: Robot): Record<string, Anchor> => {
  const stored = robot.brain.get(KEY)
  return isAnchors(stored) ? stored : {}
}

// point messages at a thing
export const anchor = (robot: Robot, messageIds: string | string[] | undefined, to: Omit<Anchor, 'at'>, now = Date.now()) => {
  const ids = (Array.isArray(messageIds) ? messageIds : [messageIds]).filter((id): id is string => Boolean(id))
  if (ids.length === 0) return
  const all = { ...read(robot) }
  for (const id of ids) all[id] = { ...to, at: now }
  const keys = Object.keys(all)
  if (keys.length > MAX_ANCHORS) {
    for (const id of keys.sort((a, b) => all[a]!.at - all[b]!.at).slice(0, keys.length - MAX_ANCHORS)) delete all[id]
  }
  robot.brain.set(KEY, all)
}

// whatever a send returned
export const anchorSent = (robot: Robot, sent: unknown, to: Omit<Anchor, 'at'>): string[] => {
  const ids = sentIds(Array.isArray(sent) ? sent : [sent])
  anchor(robot, ids, to)
  return ids
}

export const anchorOf = (robot: Robot, messageId: string | undefined, kind?: string): Anchor | undefined => {
  const found = messageId ? read(robot)[messageId] : undefined
  return found && (!kind || found.kind === kind) ? found : undefined
}

// the message this one replies to
export const repliedToMessage = (message: { user?: { message?: unknown } }): string | undefined =>
  (message.user?.message as { reference?: { messageId?: string } | null } | undefined)?.reference?.messageId ?? undefined

export const repliedTo = (res: Response): string | undefined => repliedToMessage(res.message)

// the thing a reply is about
export const replyAnchor = (robot: Robot, res: Response, kind: string): Anchor | undefined => anchorOf(robot, repliedTo(res), kind)

// command replies need not name the bot
export const hearReplies = (robot: Robot, kind: string, commands: RegExp) => {
  robot.receiveMiddleware(({ response }) => {
    const { text } = response.message
    if (typeof text === 'string' && commands.test(text) && replyAnchor(robot, response, kind)) response.message.text = `${robot.name} ${text}`
    return true
  })
}

export const dropAnchors = (robot: Robot, kind: string, ref: string) => {
  const all = read(robot)
  const kept = Object.fromEntries(Object.entries(all).filter(([, a]) => a.kind !== kind || a.ref !== ref))
  if (Object.keys(kept).length !== Object.keys(all).length) robot.brain.set(KEY, kept)
}

// jump link to a message in a server
export const messageLink = (guild: string, room: string, messageId: string): string => `https://discord.com/channels/${guild}/${room}/${messageId}`

export interface AnchoredPost extends PostOptions {
  kind: string
  ref: string
  files?: FileOut[]
}

// post about a thing, returns the new ids
export const postAnchored = async (robot: Robot, room: string, text: string, { kind, ref, files = [], ...options }: AnchoredPost): Promise<string[]> => {
  const sent = await postFiles(robot, room, text, files, options)
  return anchorSent(robot, sent, { kind, ref, room })
}
