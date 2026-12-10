#!/usr/bin/env node
// local enhance cli

import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { parseArgs } from 'node:util'

import { describeOptions, resolveEnhance } from '../scripts/lib/enhance/board.ts'
import { prepareImage } from '../scripts/lib/enhance/image.ts'
import { messageOf } from '../scripts/lib/enhance/photos.ts'
import { describeStats, ENHANCE_HELP, parseEnhanceSpec } from '../scripts/lib/enhance/settings.ts'

const USAGE = `usage: enhance [settings] <photo>... [-o dir]
settings: ${ENHANCE_HELP}
writes <name>-enhanced.jpg next to each photo, or into dir`

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { out: { type: 'string', short: 'o' }, help: { type: 'boolean', short: 'h' } }
})

// files vs setting words
const photos = positionals.filter(p => existsSync(p))
const words = positionals.filter(p => !existsSync(p))

if (values.help || !photos.length) {
  console.error(USAGE)
  process.exit(values.help ? 0 : 1)
}

const { spec, errors } = parseEnhanceSpec(words.join(' '))
if (errors.length) {
  console.error(`${errors.join(', ')}\n${USAGE}`)
  process.exit(1)
}
const enhance = resolveEnhance(spec)
console.error(describeOptions(enhance))

if (values.out) await mkdir(values.out, { recursive: true })

let failed = 0
for (const path of photos) {
  const out = join(values.out ?? dirname(path), `${basename(path, extname(path))}-enhanced.jpg`)
  try {
    // no upload cap locally
    const photo = await prepareImage(await readFile(path), Number.MAX_SAFE_INTEGER, { enhance })
    await writeFile(out, photo.data)
    console.log(`${out}: ${photo.stats ? describeStats(photo.stats, photo) : ''}`)
  } catch (error) {
    failed++
    console.error(`${path}: ${messageOf(error)}`)
  }
}
process.exit(failed ? 1 : 0)
