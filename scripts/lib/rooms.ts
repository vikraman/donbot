import type { Robot } from 'hubot'

import { allowsRoomAsync } from './policy.ts'

// robot.messageRoom only finds cached channels, and dms aren't cached again after a restart
// skipped if the feature is off by now
export const postToRoom = async (robot: Robot, room: string, text: string, feature?: string): Promise<unknown> => {
  if (feature && !await allowsRoomAsync(robot, room, feature)) return undefined
  const channels = robot.adapter.client?.channels
  if (channels?.cache && !channels.cache.get(room) && channels.fetch) {
    try {
      // fetching caches it for the adapter's send
      await channels.fetch(room)
    } catch (error) {
      robot.logger.warn(`rooms: couldn't fetch channel ${room}: ${String(error)}`)
    }
  }
  return robot.messageRoom(room, text)
}

// cached or fetched channel
export const channelOf = async <T>(robot: Robot, room: string): Promise<T | undefined> => {
  const channels = robot.adapter.client?.channels
  return (channels?.cache?.get(room) ?? await channels?.fetch?.(room) ?? undefined) as T | undefined
}

export interface FileOut {
  data: Uint8Array
  name: string
}

export interface PostOptions {
  feature?: string
  // message to reply to
  replyTo?: string
  // user ids allowed to ping
  pings?: string[]
  // raw discord component rows
  components?: unknown[]
}

interface Outgoing {
  content: string
  files?: { attachment: Buffer, name: string }[]
  allowedMentions: { parse: string[], users?: string[], repliedUser: boolean }
  reply?: { messageReference: string, failIfNotExists: boolean }
  components?: unknown[]
}

interface FileChannel {
  send?: (o: Outgoing) => Promise<unknown>
  messages?: { edit?: (id: string, o: Omit<Outgoing, 'files' | 'reply'>) => Promise<unknown> }
}

const mentions = (pings: string[] = []): Outgoing['allowedMentions'] => ({ parse: [], ...pings.length ? { users: pings } : {}, repliedUser: false })

// files, reply or components, else text
export const postFiles = async (robot: Robot, room: string, text: string, files: FileOut[], { feature, replyTo, pings, components }: PostOptions = {}): Promise<unknown> => {
  if (feature && !await allowsRoomAsync(robot, room, feature)) return undefined
  if (files.length || replyTo || components?.length) {
    try {
      const channel = await channelOf<FileChannel>(robot, room)
      if (channel?.send) {
        return await channel.send({
          content: text,
          files: files.map(f => ({ attachment: Buffer.from(f.data), name: f.name })),
          allowedMentions: mentions(pings),
          ...replyTo ? { reply: { messageReference: replyTo, failIfNotExists: false } } : {},
          ...components?.length ? { components } : {}
        })
      }
    } catch (error) {
      robot.logger.warn(`rooms: couldn't send files in ${room}: ${String(error)}`)
    }
  }
  return postToRoom(robot, room, files.length ? `${text}\n(couldn't attach the files)` : text)
}

// rewrite one of the bot's messages
export const editMessage = async (robot: Robot, room: string, id: string, text: string, { pings, components }: Pick<PostOptions, 'pings' | 'components'> = {}): Promise<boolean> => {
  try {
    const channel = await channelOf<FileChannel>(robot, room)
    if (!channel?.messages?.edit) return false
    await channel.messages.edit(id, { content: text, allowedMentions: mentions(pings), ...components ? { components } : {} })
    return true
  } catch (error) {
    robot.logger.warn(`rooms: couldn't edit ${id} in ${room}: ${String(error)}`)
    return false
  }
}

interface DmClient {
  users?: { fetch?: (id: string) => Promise<{ send?: (o: Outgoing) => Promise<unknown> } | null> }
}

// direct message, quietly skipped if closed
export const postToUser = async (robot: Robot, userId: string, text: string): Promise<boolean> => {
  try {
    const user = await (robot.adapter.client as DmClient | undefined)?.users?.fetch?.(userId)
    if (!user?.send) return false
    await user.send({ content: text, allowedMentions: mentions() })
    return true
  } catch (error) {
    robot.logger.warn(`rooms: couldn't dm ${userId}: ${String(error)}`)
    return false
  }
}
