import type { Robot } from 'hubot'

import { findPeople, membersOf, type SpaceId } from './spaces.ts'

interface MentionTarget {
  id?: string
  name?: string
}

// <@id> is clickable in discord; else plain @name, defused so "everyone" or "<@&role>" can't ping
export const mentionFor = (user?: MentionTarget): string =>
  user && user.id ? `<@${user.id}>` : `@\u200b${((user && user.name) || 'unknown').replace(/[<>]/g, '')}`

// <@id> or a fuzzy name in the space -> one user, else why not
export const findUser = (robot: Robot, space: SpaceId, who: string): { id: string, name?: string } | string => {
  const mention = who.match(/^<@!?(\d+)>$/)
  const named = mention && (membersOf(robot, space)[mention[1]!]?.name ?? robot.brain.data.users[mention[1]!]?.name)
  const users = mention ? [{ id: mention[1]!, name: named || who }] : findPeople(robot, space, who.replace(/^@/, ''))
  const sole = users.length === 1 ? users[0] : undefined
  if (sole) return sole
  return users.length === 0 ? `I don't know ${who}.` : `Be more specific, that matches ${users.map(u => u.name).join(', ')}.`
}
