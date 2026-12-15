// Description:
//   Runs small Logo programs and draws what the turtle did, as text or as an image.
//
// Commands:
//   hubot turtle <program> - Runs a Logo program and shows the drawing, e.g. turtle repeat 4 [fd 6 rt 90].
//   hubot turtle png|svg <program> - Sends the drawing as an image instead.
//   hubot turtle help - Explains the turtle and the Logo words it knows.
//
// Notes:
//   Programs can span several lines or sit in a code block; to name :input ... end defines your own words.
//   Straight and 45° lines are drawn with box characters, other angles in braille dots; :braille, :cells and :ascii pick a style.
//   Images with :cells follow the text grid, e.g. for programs from poly :logo.
//   Programs stop after about a second.
//

import type { Robot, Response } from 'hubot'
import sharp from 'sharp'

import { defineFeature } from './lib/features.ts'
import { postFiles } from './lib/rooms.ts'
import { isWebRoom } from './lib/web.ts'
import { Grid } from './lib/turtle/grid.ts'
import { LogoError, runLogo } from './lib/turtle/logo.ts'
import { Turtle, TurtleError } from './lib/turtle/turtle.ts'
import { width } from './lib/text/width.ts'

defineFeature({ id: 'turtle', label: 'Turtle graphics', level: 'professional', web: true, help: ['hubot turtle'] })

// discord limits, with room for fences
const MAX_CHARS = 1900
const MAX_COLS = 100

export const TURTLE_HELP = [
  '**turtle** runs little Logo programs and draws what the turtle did.',
  'The turtle starts facing up. `fd 5` moves it 5 steps forward, drawing a line, and `rt 90` turns it 90° to the right.',
  'Try `turtle repeat 4 [fd 6 rt 90]` (a square) or `turtle repeat 36 [fd 10 rt 10]` (a circle).',
  '• Moving: `fd` `bk` `lt` `rt`, `pu` and `pd` (pen up and down), `home`, `cs` (clear), `setxy 3 4`, `seth 90` (face east), `pos` `xcor` `ycor` `heading` `towards` `distance`',
  '• Drawing: `label "hi` writes text, `arrow` draws an arrowhead, `setpen "double` (or `"dots`, `"erase`, `"line`), `setglyph "*` draws with any character, `setpencolor "red` and `setpensize 3` show in images',
  '• Repeating and choosing: `repeat 4 [...]` (`repcount` says which time), `for [i 1 10 2] [...]`, `while [:x < 5] [...]`, `if :x > 3 [...]`, `ifelse :x > 3 [...] [...]`',
  '• Your own words: `to square :n repeat 4 [fd :n rt 90] end` then `square 5`; inside them `output` gives back a value and `stop` leaves early',
  '• Values: `make "x 3` then `:x`, maths `+ - * /` `sqrt` `sin` `cos` `random` `round` …, words and lists `first` `butfirst` `item` `count` `list` `sentence` `word`, and `print` or `show` to write them out',
  'Straight and 45° lines come out as box characters and other angles as braille dots; add `:braille`, `:cells` or `:ascii` to choose. `turtle png …` or `turtle svg …` sends an image, and with `:cells` the image follows the text grid.',
  'Programs can be several lines or a code block, and they stop after about a second.'
].join('\n')

type Mode = 'auto' | 'cells' | 'braille'

// code fences and option words out
export const readProgram = (raw: string): { src: string, mode: Mode, ascii: boolean } => {
  let src = raw.replace(/```[a-z]*\n?/gi, '\n').replace(/`/g, '')
  let mode: Mode = 'auto'
  let ascii = false
  src = src.replace(/(^|\s):(braille|cells|ascii)(?=\s|$)/gi, (_m, pre: string, opt: string) => {
    const o = opt.toLowerCase()
    if (o === 'ascii') ascii = true
    else mode = o as Mode
    return pre
  })
  return { src: src.trim(), mode, ascii }
}

export interface Drawing { turtle: Turtle, printed: string[], lines: string[], mode: Mode }

export const draw = (raw: string): Drawing => {
  const { src, mode, ascii } = readProgram(raw)
  const turtle = new Turtle()
  if (ascii) turtle.useAscii()
  const { printed } = runLogo(src, { turtle })
  const empty = turtle.canvas.empty && !turtle.segs.length && !turtle.texts.length
  return { turtle, printed, lines: empty ? [] : turtle.renderText({ mode }), mode }
}

const messageOf = (e: unknown): string => e instanceof LogoError || e instanceof TurtleError ? e.message : String(e)

const block = (lines: string[]): string => `\`\`\`\n${lines.join('\n').replace(/```/g, "'''")}\n\`\`\``

const reply = async (robot: Robot, res: Response, d: Drawing): Promise<void> => {
  if (!d.lines.length) {
    await res.send(d.printed.length ? block(d.printed) : 'turtle: the program ran but drew nothing')
    return
  }
  const text = [...d.printed, ...d.printed.length ? [''] : [], ...d.lines].join('\n')
  const wide = Math.max(...d.lines.map(width)) > MAX_COLS
  const room = res.message.room
  if ((wide || text.length > MAX_CHARS) && !isWebRoom(room)) {
    await postFiles(robot, room, 'turtle: the drawing is big, so it is attached', [{ data: new TextEncoder().encode(`${text}\n`), name: 'turtle.txt' }])
    return
  }
  await res.send(block([...d.printed, ...d.printed.length ? [''] : [], ...d.lines]))
}

export default async (robot: Robot) => {
  robot.respond(/turtle\s+help\s*$/i, { id: 'turtle.help' }, async res => {
    await res.send(TURTLE_HELP)
  })

  robot.respond(/turtle(?!\s+(?:help\s*$|svg\b|png\b))(?:\s+([\s\S]*?))?\s*$/i, { id: 'turtle.run' }, async res => {
    const program = res.match[1] ?? ''
    if (!program.trim()) {
      await res.send('turtle: what should I draw? Try `turtle repeat 4 [fd 6 rt 90]`, or see `turtle help`')
      return
    }
    try {
      await reply(robot, res, draw(program))
    } catch (e) {
      await res.send(`turtle: ${messageOf(e)}`)
    }
  })

  robot.respond(/turtle\s+(svg|png)\b([\s\S]*)$/i, { id: 'turtle.image' }, async res => {
    const kind = res.match[1]!.toLowerCase()
    let d: Drawing
    try {
      d = draw(res.match[2] ?? '')
    } catch (e) {
      await res.send(`turtle: ${messageOf(e)}`)
      return
    }
    const room = res.message.room
    if (isWebRoom(room)) {
      await res.send('turtle: images only work on Discord, so here is the text version')
      await reply(robot, res, d)
      return
    }
    try {
      // :cells draws the character grid
      const svg = d.mode === 'cells' ? Grid.of(d.turtle).svg() : d.turtle.svg()
      const data = kind === 'svg' ? new TextEncoder().encode(svg) : new Uint8Array(await sharp(Buffer.from(svg)).png().toBuffer())
      await postFiles(robot, room, d.printed.join('\n'), [{ data, name: `turtle.${kind}` }])
    } catch (e) {
      await res.send(`turtle: couldn't make the image: ${messageOf(e)}`)
    }
  })
}
