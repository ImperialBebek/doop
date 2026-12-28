/* Both benches use this canvas to time changes that affect many component copies.

   Three components, made by an agent over MCP: `Icon`, an icon sprite (one <svg>
   holding 105 <g class="g-NAME"> glyphs of three paths each, about 85 KB, and a stylesheet that shows
   only the glyph its `name` prop picks, so every copy carries all 105); `Button`; and `Card`, which
   nests a Button and an Icon (copies inside copies). One page holds a frame with 84 Icons (about
   8 MB with its copies written out) and 20 screens of cards, buttons and icons.

   The server bench (scripts/bench/seed.ts) builds it once and copies it by SQL, as it does the model
   canvas. The browser bench (scripts/bench-canvas/) builds the same canvas from this module. */
import type { Server } from '../../tests/harness.ts'
import { mcpCall } from './server.ts'

const AGENT = 'Bench Agent'

/** the glyphs of the Icon sprite, the values of its `name` prop */
const ICON_NAMES = Array.from({ length: 105 }, (_, i) => `ic${String(i).padStart(3, '0')}`)
/** the frame with 84 Icons */
export const ICON_FRAME = 'Icons x84'
export const ICON_COPIES = 84
/** the screens beside it, each of cards, buttons and icons */
export const SCREENS = 20
export const screenName = (i: number) => `Screen ${i + 1}`
/** the text inside every Icon copy (its <title>): what an edit inside one copy changes */
export const ICON_TITLE = 'Icon'
/** a heading each screen holds once, outside any copy: what an agent's edit of a screen changes */
export const screenHeading = (i: number) => `Screen ${i + 1} overview`

/** A seeded random walk, so the sprite is the same on every build. */
function random(seed: number): () => number {
  let s = seed
  return () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff
}

function pathData(r: () => number): string {
  const at = () => (r() * 24).toFixed(2)
  let d = `M${at()} ${at()}`
  for (let k = 0; k < 7; k++) d += `C${at()} ${at()} ${at()} ${at()} ${at()} ${at()}`
  return `${d}Z`
}

const glyphs = (() => {
  const r = random(42)
  return ICON_NAMES.map(
    (name) => `<g class="g-${name}">${Array.from({ length: 3 }, () => `<path d="${pathData(r)}"/>`).join('')}</g>`,
  ).join('')
})()

/** The Icon sprite's template, about 85 KB. */
const ICON_HTML = `<svg class="icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.5"><title>${ICON_TITLE}</title>${glyphs}</svg>`

/** Its stylesheet: every glyph hidden but the one `name` picks (an enum sets data-name on the root). */
const ICON_CSS = [
  '.icon { display: inline-block; width: 24px; height: 24px; vertical-align: middle; color: inherit; }',
  '.icon g { display: none; }',
  ...ICON_NAMES.map((name) => `.icon[data-name="${name}"] .g-${name} { display: inline; }`),
].join('\n')

const BUTTON_HTML = '<button class="button"><span class="button-label">Continue</span></button>'
const BUTTON_CSS = [
  '.button { display: inline-flex; align-items: center; gap: 8px; padding: 10px 16px; border: 0; border-radius: 8px; font: 500 14px/1 Inter, sans-serif; cursor: pointer; }',
  '.button[data-tone="primary"] { background: #111; color: #fff; }',
  '.button[data-tone="ghost"] { background: transparent; color: #111; box-shadow: inset 0 0 0 1px #dcdcdc; }',
].join('\n')

const CARD_HTML =
  '<article class="card"><header class="card-head"><doop-use component="Icon" name="ic007"></doop-use><h3 class="card-title">Weekly report</h3></header><p class="card-copy">Every seat gets the canvas, the agents and the history; billing follows what the team uses.</p><doop-use component="Button" tone="ghost"></doop-use></article>'
const CARD_CSS = [
  '.card { display: flex; flex-direction: column; gap: 12px; padding: 20px; border-radius: 12px; background: #fff; box-shadow: 0 1px 2px rgb(0 0 0 / 8%); }',
  '.card-head { display: flex; align-items: center; gap: 8px; }',
  '.card-title { margin: 0; font: 600 16px/1.3 Inter, sans-serif; }',
  '.card-copy { margin: 0; font: 400 14px/1.5 Inter, sans-serif; color: #5f5e5b; }',
].join('\n')

/** The three components, in the order they are made (a later one nests the earlier). */
function components() {
  return [
    {
      name: 'Icon',
      description: 'An icon from the sprite, picked by name',
      html: ICON_HTML,
      css: ICON_CSS,
      width: 24,
      height: 24,
      props: [{ name: 'name', type: 'enum', options: ICON_NAMES, default: ICON_NAMES[0] }],
      auto_props: false,
    },
    {
      name: 'Button',
      description: 'The one button, primary or ghost',
      html: BUTTON_HTML,
      css: BUTTON_CSS,
      width: 160,
      height: 48,
      props: [{ name: 'tone', type: 'enum', options: ['primary', 'ghost'], default: 'primary' }],
      auto_props: false,
    },
    {
      name: 'Card',
      description: 'A card with an icon, a title, copy and a button',
      html: CARD_HTML,
      css: CARD_CSS,
      width: 320,
      height: 200,
      auto_props: false,
    },
  ]
}

const frameDocument = (body: string) =>
  `<!doctype html><html><head><meta charset="utf-8"><style>body { margin: 0; font-family: Inter, sans-serif; } .grid { display: grid; gap: 16px; padding: 24px; }</style></head><body>${body}</body></html>`

const icon = (k: number) => `<doop-use component="Icon" name="${ICON_NAMES[(k * 37) % ICON_NAMES.length]}"></doop-use>`

/** The frame with 84 Icons, each beside a label, as a screen of icon rows is. */
function iconFrameHtml(): string {
  const cells = Array.from(
    { length: ICON_COPIES },
    (_, k) => `<div class="cell">${icon(k)}<span>Item ${k + 1}</span></div>`,
  )
  return frameDocument(`<main class="grid" style="grid-template-columns: repeat(12, 1fr)">${cells.join('')}</main>`)
}

/** A screen: a header with two Buttons and four Icons, then six Cards (each nests an Icon and a
 *  Button): ten Icons in all. */
function screenHtml(i: number): string {
  const header = `<header class="grid" style="grid-auto-flow: column; align-items: center"><h1>${screenHeading(i)}</h1>${[0, 1, 2, 3].map((k) => icon(i * 10 + k)).join('')}<doop-use component="Button"></doop-use><doop-use component="Button" tone="ghost"></doop-use></header>`
  const cards = Array.from({ length: 6 }, () => '<doop-use component="Card"></doop-use>').join('')
  return frameDocument(`${header}<main class="grid" style="grid-template-columns: repeat(3, 1fr)">${cards}</main>`)
}

/** Build the canvas on `canvasId` as an agent does: the components in one call, then the frames
 *  one at a time on the canvas's first page. */
export async function buildComponentCanvas(server: Server, key: string, canvasId: string): Promise<void> {
  const made = await mcpCall(server, key, 'create_components', {
    canvas_id: canvasId,
    components: components(),
    agent_name: AGENT,
  })
  if (!/"failed":\s*0\b/.test(made)) throw new Error(`create_components refused an entry: ${made.slice(0, 500)}`)
  const frames = [
    { name: ICON_FRAME, html: iconFrameHtml() },
    ...Array.from({ length: SCREENS }, (_, i) => ({ name: screenName(i), html: screenHtml(i) })),
  ]
  for (const [i, frame] of frames.entries())
    await mcpCall(server, key, 'create_frame', {
      canvas_id: canvasId,
      name: frame.name,
      html: frame.html,
      x: (i % 7) * 1500,
      y: Math.floor(i / 7) * 1100,
      width: 1440,
      height: 1024,
      agent_name: AGENT,
    })
}
