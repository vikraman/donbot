// Description:
//   Draws polygon pictures (pasting diagrams) as text you can paste back into Agda.
//
// Commands:
//   hubot poly <name> [labels] [:options] - Draws a picture, e.g. poly Square p q r s or poly Square0122 :agda.
//   hubot poly help [names|labels|pastes|worms|options] - Explains how to name pictures, label edges and use options.
//   hubot poly shapes - Lists the shapes you can draw.
//
// Notes:
//   Names match the Agda ones (Square₀₁₂₂, □∙₀₃, ⬡∙₂□), and labels are written like Agda arguments, one per edge.
//   A whole Agda type can be pasted; anything before the shape name is skipped.
//   One picture per line; big pictures come back as a .txt file.
//

import type { Robot, Response } from 'hubot'
import sharp from 'sharp'

import { defineFeature } from './lib/features.ts'
import { postFiles } from './lib/rooms.ts'
import { isWebRoom } from './lib/web.ts'
import { formatPoly, polyGrid, renderPoly } from './lib/poly/index.ts'
import { SHAPES } from './lib/poly/model.ts'
import { width } from './lib/text/width.ts'

defineFeature({ id: 'poly', label: 'Polygon pictures', level: 'professional', web: true, help: ['hubot poly'] })

// discord limits, with room for fences
const MAX_CHARS = 1900
const MAX_COLS = 100

export const POLY_HELP: Record<string, string> = {
  intro: [
    '**poly** draws polygon pictures (pasting diagrams) as text you can paste into Agda. Try:',
    '• `poly Square` – a square with edges p₀ q₁ r₂ s₃',
    '• `poly Square p q r s` – your own edge labels, edge 0 first',
    '• `poly Square0122 :agda` – a view of the square, as Agda comments',
    '• `poly Hexagon.2Square` – a square pasted onto edge 2 of a hexagon',
    'You can also paste a whole Agda type: `poly → Hexagon₀₂₃₅ (α a b) (ap f q) …`',
    'More: `poly help names`, `poly help labels`, `poly help pastes`, `poly help worms`, `poly help options`, `poly shapes`'
  ].join('\n'),
  names: [
    '**Names**: a shape, then what to draw. The vertices a₀ b₁ c₂ … go round the shape, and edge k runs from vertex k to vertex k+1.',
    '• `Hexagon` – the shape itself (`poly shapes` lists them)',
    '• `Square0122` – a view: a square whose corners sit on vertices 0, 1, 2, 2 (bottom-left, top-left, top-right, bottom-right). A repeated vertex gives a refl side, and digits going backwards (`Square1321`) give the mirror image',
    '• `Square.03` or `□∙₀₃` – the two routes from vertex 0 to vertex 3',
    '• `Hexagon.` or `Hexagon..` – the shape with ∙ or ∙∙ in the middle (add `:routes` to see the two routes instead)',
    '• `Hexagon/03` – the shape cut in two by a line from vertex 0 to vertex 3',
    '• `Hexagon@1` turns the shape by one vertex, `Bigon~` flips it',
    '• `Square, Square0122` or `Square ↦ Square0122` – two pictures side by side',
    'Digits can be 012 or ₀₁₂ and the dot . or ∙, so names can be copied from Agda.'
  ].join('\n'),
  labels: [
    '**Labels** go after the name, one per edge, edge 0 first, just like Agda arguments:',
    '• `poly Square p q r s`, `poly Bigon p p`',
    '• brackets make one label: `poly Square (ap f p) q r s`',
    '• `refl` or `_` is a refl edge; `sym p` or `p⁻¹` is p backwards',
    "• Agda's `{…}` arguments are skipped, and anything before the shape name is ignored, so you can paste a type straight from your file; lines without a shape carry on the one before",
    "• a short form works too: `Square=pq-r_` (one letter per edge, `-` for backwards, `'` for primes, `_` for refl, `{…}` around longer labels)",
    '• `α≔(X a u)` draws α and explains it under the picture; `:legend` does this for every long label',
    '• a `|` group after the labels of a shape or view names its vertices, vertex 0 first: `poly Square p q r s | w x y z`; `_` keeps a default name',
    'Vertices joined by equal labels or by refl get the same name.'
  ].join('\n'),
  pastes: [
    '**Pastes** glue a square or a bigon onto an edge:',
    '• `Hexagon.2Square` – a square on edge 2; `Square.1Bigon` – a bigon on edge 1',
    '• `Hexagon0123.1Square` – a square on a side of a view (that side must be exactly edge 1)',
    '• `Square.2Square.2Square` – a stack of squares going outward',
    'Label each pasted piece after a `|`: `poly Square.1Square p q r s | a b c` names the new sides at the start of edge 1, at its end, and the far side.'
  ].join('\n'),
  worms: [
    '**Wormholes** put the shape inside a bigger copy of itself, joined at the corners:',
    '• `Squareworm` or `□worm` – with a square between each inner edge and its outer edge',
    '• `Square-slide` – the same, with the inner shape filled in',
    "Label the inner edges, outer edges and corner edges in `|` groups: `poly Squareworm p q r s | p' q' r' s' | e f g h`. Leave a group empty to keep the defaults (primed names, corners e₀ e₁ …)."
  ].join('\n'),
  options: [
    '**Options** are words starting with `:`, anywhere in the message.',
    'For one picture:',
    '• `:ortho` only straight edges, `:poly` allow 45° edges',
    '• `:legend` shorten labels over 8 columns to α β … with a key underneath',
    '• `:vtext` write short labels along vertical and slanted edges',
    '• `:dots` join cancelling edges with dotted lines, `:plain` draw a cancelling square without its lines',
    '• `:routes` draw a hub (`Hexagon.`) as its two routes',
    'For the whole message:',
    '• `:agda` Agda comments (`-- …`), `:ascii` plain ASCII characters, `:indent=2` indent every line',
    '• `:row` all pictures in one row, `:info` say whether the edges cancel',
    '• `:wrap=20` wrap long side labels at 20 columns, `:legend=12` shorten labels over 12 columns, `:chords=2` dotted lines per pair',
    '• `:png` or `:svg` send the pictures as an image',
    '• `:logo` show the turtle program instead, which you can change and run with `turtle` (`turtle png :cells` draws it like `:png`)',
    'Big pictures come back as a .txt file.'
  ].join('\n')
}

const SHAPE_LIST = SHAPES.filter(s => s.N > 1).map(s => `${s.name}${s.glyph.includes('+') ? '' : ` ${s.glyph}`} (${s.n}+${s.m})`).join(', ')

const block = (text: string): string => `\`\`\`\n${text.replace(/```/g, "'''")}\n\`\`\``

const reply = async (robot: Robot, res: Response, input: string): Promise<void> => {
  let r: ReturnType<typeof renderPoly>
  try {
    r = renderPoly(input)
  } catch (e) {
    robot.logger.error(`poly: ${String(e)}`)
    await res.send(`poly: something broke drawing that: ${e instanceof Error ? e.message : String(e)}`)
    return
  }
  const errors = r.errors.map(e => `poly: ${e}`)
  if (!r.blocks.length) {
    await res.send(errors.join('\n') || 'poly: nothing to draw')
    return
  }
  const room = res.message.room
  if ((r.opts.svg || r.opts.png) && !r.opts.logo) {
    if (!isWebRoom(room)) {
      try {
        const svg = polyGrid(r).svg()
        const data = r.opts.svg ? new TextEncoder().encode(svg) : new Uint8Array(await sharp(Buffer.from(svg)).png().toBuffer())
        await postFiles(robot, room, errors.join('\n'), [{ data, name: r.opts.svg ? 'poly.svg' : 'poly.png' }])
        return
      } catch (e) {
        errors.push(`poly: couldn't make the image: ${e instanceof Error ? e.message : String(e)}`)
      }
    } else errors.push('poly: images only work on Discord, so here is the text version')
  }
  const text = formatPoly(r)
  const wide = Math.max(...text.split('\n').map(width)) > MAX_COLS
  if ((wide || text.length + errors.join('\n').length > MAX_CHARS) && !isWebRoom(room)) {
    const name = r.opts.logo ? 'poly.logo' : 'poly.txt'
    await postFiles(robot, room, [...errors, 'poly: the picture is big, so it is attached'].join('\n'), [{ data: new TextEncoder().encode(`${text}\n`), name }])
    return
  }
  await res.send([...errors, block(text)].join('\n'))
}

export default async (robot: Robot) => {
  robot.respond(/poly\s+help(?:\s+(\w+))?\s*$/i, { id: 'poly.help' }, async res => {
    const topic = res.match[1]?.toLowerCase()
    if (topic && POLY_HELP[topic]) {
      await res.send(POLY_HELP[topic])
      return
    }
    await res.send([...topic ? [`I don't have help on "${topic}", here's the overview.`] : [], POLY_HELP.intro!].join('\n'))
  })

  robot.respond(/poly\s+shapes\s*$/i, { id: 'poly.shapes' }, async res => {
    await res.send(`Shapes: ${SHAPE_LIST}, and Monogon ○, a single loop. Or write n+m for n edges along the top and m along the bottom, up to 10 vertices, e.g. \`poly 3+4\`.`)
  })

  robot.respond(/poly(?!\s+(?:help(?:\s+\w+)?|shapes)\s*$)(?:\s+([\s\S]*?))?\s*$/i, { id: 'poly.draw' }, async res => {
    const input = (res.match[1] ?? '').replace(/```[a-z]*\n?/gi, '\n').replace(/`/g, '')
    if (!input.trim()) {
      await res.send('poly: what should I draw? Try `poly Square` or `poly Square p q r s`, or see `poly help`')
      return
    }
    await reply(robot, res, input)
  })
}
