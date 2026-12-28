import { isCanvasElementHtml } from '../../../shared/canvasPreview.ts'
import { activeComponents, type ComponentDef } from '../../../shared/components.ts'
import { canvasPages, COMPONENTS_PAGE, framePageId } from '../../../shared/pages.ts'
import { resolveToken, type DesignToken } from '../../../shared/designTokens.ts'
import type { Canvas, Frame } from '../../../shared/types.ts'
import { findComponentCandidates, type CandidateFrame } from './componentCandidates.ts'
import { DOOP_ATTR } from '../../../shared/doopAttrs.ts'
import { firstBlock, withoutBlock } from '../../../shared/htmlBlocks.ts'
import { authoredCss, declarationsOnly, hexesIn, normalHex } from '../frames/authoredCss.ts'

/**
 * Notes an agent hears right after writing a whole frame or a component: blocks it wrote out
 * three times instead of making a component, colors it hardcoded that the canvas has as tokens,
 * a palette of its own on :root. Agents follow what a tool says at the moment of the mistake far
 * more reliably than a guide read at the start of a session (an agent's own account of building
 * a canvas with neither tokens nor components until a human asked).
 */

/** The third copy of a block is where the guide asks for a component. */
const REPEATS = 3
const MAX_REPEAT_NOTES = 2
/** A frame with this many hardcoded colors on a canvas with no tokens is a palette in hiding. */
const UNTOKENED_COLORS = 4
const ROOT_PALETTE = 3

/** What the notes on a frame are read from: fields alone, so that a worker can be sent them
 *  (server/canvas/frames/frameChange/reviewFrame.ts). */
export type ReviewedCanvas = Pick<Canvas, 'id' | 'components' | 'tokens' | 'tokenThemes' | 'pages'>
export type ReviewedFrame = CandidateFrame & Pick<Frame, 'pageId'>

/** Repeated structures inside one frame's markup, biggest first. */
function repeatsIn(frame: CandidateFrame) {
  /* the threshold goes in first: two panels of three rows each are three rows repeated, not two panels */
  return findComponentCandidates([frame], MAX_REPEAT_NOTES, REPEATS).filter((candidate) => candidate.elements_each >= 2)
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`

/** Each color token's resolved value, by hex, for tokens that hold one value in every theme:
 *  a themed token would change the color in a frame drawn under another theme. */
function tokenHexes(tokens: readonly DesignToken[], themes: readonly string[]): Map<string, string> {
  const byHex = new Map<string, string>()
  for (const token of tokens) {
    if (token.type !== 'color') continue
    const value = resolveToken(tokens, token.name)
    if (themes.some((theme) => resolveToken(tokens, token.name, theme) !== value)) continue
    const hex = value?.startsWith('#') ? normalHex(value) : null
    if (hex && !byHex.has(hex)) byHex.set(hex, token.name)
  }
  return byHex
}

const COLOR_VALUE = /^\s*(?:#[0-9a-fA-F]{3,8}|rgba?\(|hsla?\(|oklch\(|oklab\(|lab\(|lch\()/

/** Custom properties a frame declares on :root, with whether each holds a color. */
function rootProperties(sheets: string[]): { name: string; color: boolean }[] {
  const found: { name: string; color: boolean }[] = []
  for (const sheet of sheets) {
    for (const block of declarationsOnly(sheet).matchAll(/:root\s*\{([^}]*)\}?/g)) {
      for (const decl of (block[1] ?? '').matchAll(/(--[\w-]+)\s*:([^;]+)/g)) {
        found.push({ name: decl[1]!, color: COLOR_VALUE.test(decl[2] ?? '') })
      }
    }
  }
  return found
}

function tokenNotes(canvas: ReviewedCanvas, frame: ReviewedFrame): string[] {
  const tokens = canvas.tokens ?? []
  const { sheets, inline } = authoredCss(frame.html)
  const notes: string[] = []
  const declared = rootProperties(sheets)
  /* one redefined token is enough: that frame stops following it */
  const clashes = [...new Set(declared.map((property) => property.name))].filter((name) =>
    tokens.some((token) => token.name === name),
  )
  const palette = declared.filter((property) => property.color && !clashes.includes(property.name))
  if (clashes.length)
    notes.push(
      `TOKENS: this frame redefines canvas tokens on :root (${clashes.slice(0, 4).join(', ')}${clashes.length > 4 ? ', …' : ''}), so it stops following them. Remove those declarations and use var(--…) as it is.`,
    )
  if (palette.length >= ROOT_PALETTE) {
    const named = palette
      .slice(0, 4)
      .map((property) => property.name)
      .join(', ')
    notes.push(
      `TOKENS: this frame declares its own color palette on :root (${named}${palette.length > 4 ? ', …' : ''}). The canvas cannot see it, and no other frame shares it. Create these with create_tokens${tokens.length ? ' (or use the canvas tokens get_tokens lists)' : ''}, then remove the :root block.`,
    )
  }
  const hexes = new Set([
    ...sheets.flatMap((css) => [...hexesIn(css, { sheet: true })]),
    ...inline.flatMap((css) => [...hexesIn(css, { sheet: false })]),
  ])
  const byHex = tokenHexes(tokens, canvas.tokenThemes ?? [])
  if (byHex.size) {
    const matched = [...hexes].filter((hex) => byHex.has(hex))
    if (matched.length) {
      const pairs = matched
        .slice(0, 4)
        .map((hex) => `${hex} → var(${byHex.get(hex)})`)
        .join(', ')
      notes.push(
        `TOKENS: this frame hardcodes ${plural(matched.length, 'color', 'colors')} the canvas has as tokens: ${pairs}${matched.length > 4 ? ', …' : ''}. Use the tokens, so a change to one reaches this frame.`,
      )
    }
  } else if (!tokens.length && hexes.size >= UNTOKENED_COLORS && palette.length < ROOT_PALETTE) {
    notes.push(
      `TOKENS: this canvas has no design tokens, and this frame hardcodes ${hexes.size} colors. Create the palette (and fonts, sizes, radii) with create_tokens and write var(--…), so every frame shares one set of values.`,
    )
  }
  return notes
}

/* ---- the component system: a screen is composed from the canvas's components ---- */

/** A screen worth composing from components: enough markup, and something a product UI is made of. */
const SCREEN_ELEMENTS = 8
const UI_ELEMENT = /<(?:button|input|select|textarea|nav|form)\b|<a\b[^<>]*\bhref=/i
const NAMED_COMPONENTS = 6

/** The markup a person sees: the body, without its styles and scripts. */
function bodyMarkup(html: string): string {
  const tag = html.search(/<body\b/i)
  const open = tag === -1 ? 0 : html.indexOf('>', tag) + 1
  const body = open ? html.slice(open) : withoutBlock(html, firstBlock(html, 'head'))
  return body.replace(/<(style|script)\b[\s\S]*?(?:<\/\1>|$)/gi, '')
}

/** A screen of a product, as opposed to a component's main, a shape on the canvas or a demo. */
function isScreen(canvas: ReviewedCanvas, frame: ReviewedFrame): boolean {
  if (frame.demo) return false
  if (frame.html.includes(DOOP_ATTR.component)) return false
  if (isCanvasElementHtml(frame.html)) return false
  const page = canvasPages(canvas).find((candidate) => candidate.id === framePageId(canvas, frame))
  if (page?.name === COMPONENTS_PAGE) return false
  const body = bodyMarkup(frame.html)
  return (body.match(/<[a-z][\w-]*\b/gi)?.length ?? 0) >= SCREEN_ELEMENTS && UI_ELEMENT.test(body)
}

function namedComponents(defs: readonly ComponentDef[]): string {
  const names = defs.slice(0, NAMED_COMPONENTS).map((def) => def.name)
  const more = defs.length - names.length
  return `${names.join(', ')}${more > 0 ? ` and ${more} more` : ''}`
}

/** Before a screen is written (create_frame with no HTML yet): set up the system, or compose from it. */
export function componentSystemPlan(canvas: Canvas): string {
  const defs = activeComponents(canvas.components)
  if (!defs.length)
    return 'COMPONENT SYSTEM: this canvas has no components yet. Before you write this screen, set up its component system the way a designer sets up a Figma file: create_components with the primitives and patterns it is built from (a Button with its variants, inputs, a badge; the nav, a card, a list row), styled with the canvas tokens. Then compose the screen from them with <doop-use>. One-off layout (a hero composition, section wrappers) stays plain HTML.'
  return `COMPONENT SYSTEM: compose this screen from the canvas's components (${namedComponents(defs)}; list_components shows their props) with <doop-use>. When it needs a reusable piece the system lacks, add it to the system first (create_component) rather than drawing it inline.`
}

/** After a screen is written: built without any component, on a canvas with or without a system. */
export function componentSystemNotes(canvas: ReviewedCanvas, frame: ReviewedFrame): string[] {
  if (frame.html.includes(DOOP_ATTR.instance) || !isScreen(canvas, frame)) return []
  const defs = activeComponents(canvas.components)
  if (!defs.length)
    return [
      `COMPONENT SYSTEM: this screen is built without components, and the canvas has no component system yet. Set one up the way a designer would in Figma: make the screen's reusable parts (buttons, inputs, nav, cards, rows) components, with create_components, or create_component with frame_id "${frame.id}" and an element's data-doop-id to turn one in place. Then use them through <doop-use>. One-off layout stays plain HTML.`,
    ]
  return [
    `COMPONENT SYSTEM: this canvas's components are ${namedComponents(defs)}, and this screen uses none of them. Where it draws one of those, write <doop-use> instead; where it needs a reusable piece the system lacks, add it (create_component) and use that.`,
  ]
}

/** What a whole-frame write should have reused: components and tokens. */
export function frameReuseNotes(canvas: ReviewedCanvas, frame: ReviewedFrame): string[] {
  if (frame.demo) return []
  const notes = componentSystemNotes(canvas, frame)
  const repeats = repeatsIn(frame).map(
    (repeat) =>
      `REUSE: ${repeat.occurrences} blocks in this frame share one structure (“${repeat.suggested_name}”${repeat.sample_text ? `, e.g. “${repeat.sample_text.slice(0, 40)}”` : ''}). Make it a component: create_component with frame_id "${frame.id}" and element "${repeat.example.element}", then replace each other copy with <doop-use component="${repeat.suggested_name}" …> in edit_frame_html, its own text and links as props.`,
  )
  return [...notes, ...repeats, ...tokenNotes(canvas, frame)]
}

/** What a component's main repeats by hand that should be a component nested in it. */
export function componentReuseNotes(canvas: Canvas, def: ComponentDef, autoProps?: boolean): string[] {
  const main = canvas.frames.find((frame) => frame.id === def.mainFrameId)
  if (!main || !def.template) return []
  const repeats = repeatsIn({ id: main.id, name: main.name, demo: main.demo, html: def.template })
  const notes = repeats.map(
    (repeat) =>
      `REUSE: ${repeat.occurrences} elements inside “${def.name}” share one structure (“${repeat.suggested_name}”${repeat.sample_text ? `, e.g. “${repeat.sample_text.slice(0, 40)}”` : ''}). Make one of them a component of its own (create_component with its html and css), then update_component “${def.name}” with a <doop-use> for each: components nest, and a change to the inner one reaches every main and instance using it.`,
  )
  if (repeats.length && autoProps === false)
    notes.push(
      `REUSE: auto_props=false, so none of the text in those repeated elements can change per instance of “${def.name}”. A list that changes belongs in nested components or a slot.`,
    )
  return notes
}
