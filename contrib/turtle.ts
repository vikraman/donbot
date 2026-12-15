#!/usr/bin/env node
// local turtle cli

import { readFile, writeFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'

import sharp from 'sharp'

import { Grid } from '../scripts/lib/turtle/grid.ts'
import { LogoError, runLogo } from '../scripts/lib/turtle/logo.ts'
import { Turtle, TurtleError } from '../scripts/lib/turtle/turtle.ts'

const USAGE = `usage: turtle [file.logo] [--svg out.svg | --png out.png] [--ascii] [--braille | --cells]
reads the program from stdin without a file, prints the drawing`

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    svg: { type: 'string' },
    png: { type: 'string' },
    ascii: { type: 'boolean' },
    braille: { type: 'boolean' },
    cells: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' }
  }
})

if (values.help || positionals.length > 1 || (values.braille && values.cells)) {
  console.error(USAGE)
  process.exit(values.help ? 0 : 1)
}

const stdin = async (): Promise<string> => {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

const src = positionals[0] ? await readFile(positionals[0], 'utf8') : await stdin()

try {
  const turtle = new Turtle()
  if (values.ascii) turtle.useAscii()
  const { printed } = runLogo(src, { turtle })
  for (const line of printed) console.log(line)
  // --cells draws the character grid
  const svg = (): string => values.cells ? Grid.of(turtle).svg() : turtle.svg()
  if (values.svg) await writeFile(values.svg, svg())
  if (values.png) await writeFile(values.png, await sharp(Buffer.from(svg())).png().toBuffer())
  if (!values.svg && !values.png) {
    const lines = turtle.renderText({ mode: values.braille ? 'braille' : values.cells ? 'cells' : 'auto' })
    if (lines.length) console.log(lines.join('\n'))
  }
} catch (error) {
  console.error(`turtle: ${error instanceof LogoError || error instanceof TurtleError ? error.message : String(error)}`)
  process.exit(1)
}
