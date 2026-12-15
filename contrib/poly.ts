#!/usr/bin/env node
// local poly cli

import { readFileSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'

import sharp from 'sharp'

import { defaults, formatPoly, polyGrid, renderPoly } from '../scripts/lib/poly/index.ts'
import { POLY_HELP } from '../scripts/Poly.ts'

const USAGE = `usage: poly [--agda] [--ascii] [--ortho] [--row] [--info] [--logo] [--svg out.svg] [--png out.png] [--indent N] [--chords N] [--wrap N] [--legend N] [name [labels] ...]
names and labels as in donbot's poly command; with no names, reads one picture per line from stdin
the :options below also work as words in the input, e.g. poly 'Square p q r s :agda'

${Object.entries(POLY_HELP).filter(([k]) => k !== 'intro').map(([, v]) => v.replace(/\*\*/g, '')).join('\n\n')}`

const int = (s: string | undefined, fallback: number, min = 0): number => {
  if (s === undefined) return fallback
  const n = Number(s)
  if (!Number.isInteger(n) || n < min) {
    console.error(`poly: ${s} should be a whole number of at least ${min}`)
    process.exit(2)
  }
  return n
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    agda: { type: 'boolean' },
    ascii: { type: 'boolean' },
    ortho: { type: 'boolean' },
    row: { type: 'boolean' },
    info: { type: 'boolean' },
    logo: { type: 'boolean' },
    svg: { type: 'string' },
    png: { type: 'string' },
    indent: { type: 'string' },
    chords: { type: 'string' },
    wrap: { type: 'string' },
    legend: { type: 'string' },
    help: { type: 'boolean', short: 'h' }
  }
})

if (values.help) {
  console.log(USAGE)
  process.exit(0)
}

const base = defaults()
const opts = {
  ...base,
  agda: !!values.agda,
  ascii: !!values.ascii,
  row: !!values.row,
  info: !!values.info,
  logo: !!values.logo,
  svg: !!values.svg,
  png: !!values.png,
  indent: int(values.indent, base.indent),
  chords: int(values.chords, base.chords, 1),
  wrap: int(values.wrap, base.wrap),
  legend: int(values.legend, base.legend),
  styles: values.ortho ? ['ortho'] : []
}

// each argument is a picture unless it is just labels
const input = positionals.length ? positionals.join('\n') : readFileSync(0, 'utf8')
const r = renderPoly(input, opts)
for (const e of r.errors) console.error(`poly: ${e}`)
if (r.blocks.length && (values.svg || values.png)) {
  const svg = polyGrid(r).svg()
  if (values.svg) writeFileSync(values.svg, svg)
  if (values.png) writeFileSync(values.png, await sharp(Buffer.from(svg)).png().toBuffer())
} else if (r.blocks.length) console.log(formatPoly(r))
process.exit(r.errors.length ? 1 : 0)
