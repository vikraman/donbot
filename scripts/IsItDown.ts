// Description:
//   Checks whether a website answers from donbot's server.
//
// Commands:
//   hubot isitdown <site> - Checks whether <site> is up from here.
//   hubot is <site> down? - Same as isitdown.
//

import type { Robot } from 'hubot'

import { defineFeature } from './lib/features.ts'
import { plain } from './lib/markdown.ts'
import { parseTarget, probe } from './lib/probe.ts'

defineFeature({ id: 'isitdown', label: 'Is it down', level: 'professional', web: true, help: ['hubot isitdown', 'hubot is <site> down'] })

const PATTERN = /(?:is ?it ?(?:down|up)|isup)\s+(\S+?)\??$|is\s+(\S+)\s+(?:down|up)(?:\s+for everyone)?(?:\s+or (?:is it )?just me)?\??$/i

export default async (robot: Robot) => {
  robot.respond(PATTERN, { id: 'isitdown.check' }, async res => {
    const target = parseTarget(res.match[1] ?? res.match[2] ?? '')
    if (typeof target === 'string') {
      await res.send(`Can't check that – ${target}.`)
      return
    }
    const host = plain(target.hostname)
    const result = await probe(target)
    if (!result.up) {
      await res.send(`❌ ${host} looks down from here – ${result.reason}`)
      return
    }
    const via = result.finalHost !== target.hostname ? ` (via ${plain(result.finalHost)})` : ''
    const line = `${result.status} ${result.statusText}`.trim()
    await res.send(result.status >= 500
      ? `⚠️ ${host} answers but errors – ${line} in ${result.ms}ms${via}`
      : `✅ ${host} is up from here – ${line} in ${result.ms}ms${via}`)
  })
}
