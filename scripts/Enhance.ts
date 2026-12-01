// Description:
//   Cleans up whiteboard and blackboard photos: finds the board, evens its lighting, keeps ink colours,
//   crops and straightens it, and replies with the result. Nothing is kept.
//
// Commands:
//   hubot enhance [settings] - Enhances the photos on this message, or on the message it replies to; the tag can go anywhere in the message.
//   hubot enhance help - Lists the settings.
//
// Notes:
//   Settings combine: a preset (mild, strong, off) first, then anything to override it, e.g. "enhance strong, color 100, nocrop".
//   brightness 0-100 lifts a whiteboard towards white, contrast 0-100 deepens the writing, color 0-200 is saturation,
//   clean off/low/normal/high clears faint marks, straighten/box/nocrop picks the crop, whiteboard/blackboard overrides detection.
//   Photos are resized to 2000px and stripped of metadata (including location).
//

import type { Robot, Response } from 'hubot'

import { rawMessageOf } from './lib/discordMessage.ts'
import { defineFeature } from './lib/features.ts'
import { describeOptions, PRESETS, resolveEnhance } from './lib/enhance/board.ts'
import type { Preset } from './lib/enhance/board.ts'
import { imagesOf, processPhotos } from './lib/enhance/photos.ts'
import type { WithAttachments } from './lib/enhance/photos.ts'
import { ENHANCE_HELP, parseEnhanceSpec } from './lib/enhance/settings.ts'
import { postFiles } from './lib/rooms.ts'

defineFeature({ id: 'enhance', label: 'Board photo enhancement', level: 'professional', help: ['hubot enhance'] })

// discord upload limit, all files
const MAX_BYTES = 8 * 1024 * 1024
// discord attachment cap
const MAX_FILES = 10

interface Msg extends WithAttachments {
  id?: string
  reference?: { messageId?: string } | null
  channel?: { messages?: { fetch: (id: string) => Promise<Msg> }, sendTyping?: () => Promise<unknown> }
}

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// @mention anywhere
const commandPattern = (robot: Robot): RegExp => {
  const names = [robot.name, robot.alias].filter((n): n is string => Boolean(n)).map(escape).join('|')
  return new RegExp(`^\\s*[@]?(?:[\\s\\S]*?\\B@)?(?:${names})[:,]?\\s+enhance\\b(?:[ \\t]+([^\\n]*))?`, 'i')
}

const HELP = [
  `Tag me with \`enhance [settings]\` anywhere in a message with photos, or in a reply to one. Settings: ${ENHANCE_HELP}.`,
  'A preset comes first and the rest override it, e.g. `enhance strong, color 100, nocrop` or `enhance off, straighten`.',
  ...(Object.keys(PRESETS) as Preset[]).map(p => `\`${p}\`: ${describeOptions(PRESETS[p])}`),
  'Without settings it uses `mild`.'
].join('\n')

export default async (robot: Robot) => {
  robot.hear(commandPattern(robot), { id: 'enhance.run' }, async (res: Response) => {
    const args = (res.match[1] ?? '').trim()
    if (/^(help|\?)$/i.test(args)) {
      await res.send(HELP)
      return
    }
    const raw = rawMessageOf(res) as unknown as Msg | undefined
    let source = raw
    // replied-to message
    if (raw && !imagesOf(raw).length && raw.reference?.messageId && raw.channel?.messages) {
      try {
        source = await raw.channel.messages.fetch(raw.reference.messageId)
      } catch {
        source = undefined
      }
    }
    const count = source ? Math.min(imagesOf(source).length, MAX_FILES) : 0
    if (!source || !count) {
      await res.send(`Attach photos to your \`${robot.name} enhance\` message, or reply to a message that has them.`)
      return
    }
    const { spec, errors } = parseEnhanceSpec(args)
    if (errors.length) {
      await res.send(`${errors.join(', ')}. Settings: ${ENHANCE_HELP}.`)
      return
    }
    raw?.channel?.sendTyping?.().catch(() => undefined)
    const done = await processPhotos(source, Math.floor(MAX_BYTES / count), resolveEnhance(spec), { limit: MAX_FILES })
    const files = done.flatMap((p, i) => p.photo ? [{ data: p.photo.data, name: `enhanced-${i + 1}.jpg` }] : [])
    // reply to the photos
    const replyTo = source.id ?? raw?.id
    await postFiles(robot, res.message.room, done.map(p => p.line).join('\n'), files, { feature: 'enhance', ...replyTo ? { replyTo } : {} })
  })
}
