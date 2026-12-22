// Description:
//   Counts how often each command runs, by month. No users, no text.
//
// Commands:
//   hubot usage [prefix] [last month] - Shows command counts, most used first (owner only).
//

import type { Robot } from 'hubot'

import { defineFeature, featureFor, listenerId } from './lib/features.ts'
import { OWNER_ONLY, isOwner } from './lib/owner.ts'
import { DAY_MS } from './lib/time.ts'
import { count, monthOf, usageFor } from './lib/usage.ts'

defineFeature({ id: 'usage', label: 'Command counts', level: 'professional', help: ['hubot usage'] })

const MAX_SHOWN = 40

export default async (robot: Robot) => {
  robot.listenerMiddleware(async ({ listener }) => {
    try {
      const id = listenerId(listener)
      // not the ones that read every message
      if (id && !featureFor(id)?.passive) count(robot, id)
    } catch {}
    return true
  })

  robot.respond(/usage(?: (?!last month$)([\w.*-]+))?( last month)?$/i, { id: 'usage.show' }, async res => {
    if (!isOwner(res)) {
      await res.send(OWNER_ONLY)
      return
    }
    const prefix = (res.match[1] ?? '').replace(/\*$/, '').toLowerCase()
    // any day of last month
    const month = res.match[2] ? monthOf(Date.parse(`${monthOf()}-01T00:00:00Z`) - DAY_MS) : monthOf()
    const rows = Object.entries(usageFor(robot, month)).filter(([id]) => id.toLowerCase().startsWith(prefix)).sort((a, b) => b[1] - a[1])
    if (rows.length === 0) {
      await res.send(`Nothing counted${prefix ? ` under ${prefix}` : ''} in ${month}.`)
      return
    }
    const width = Math.max(...rows.slice(0, MAX_SHOWN).map(([id]) => id.length))
    const more = rows.length > MAX_SHOWN ? [`…and ${rows.length - MAX_SHOWN} more`] : []
    await res.send([`Usage in ${month}:`, '```', ...rows.slice(0, MAX_SHOWN).map(([id, n]) => `${id.padEnd(width)}  ${n}`), '```', ...more].join('\n'))
  })
}
