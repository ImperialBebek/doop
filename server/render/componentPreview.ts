import { serializeOuter } from 'parse5'
import { z } from 'zod'
import { keyed } from '../../shared/schemaFields.ts'
import {
  MAX_PREVIEW_SIDE,
  PREVIEW_SIZE_MESSAGE,
  type ComponentDef,
  type InstanceOverrides,
} from '../../shared/components.ts'
import type { Frame } from '../../shared/types.ts'
import { withCanvasFaces } from '../canvas/frames/canvasFaces.ts'
import { wholeDocument } from '../canvas/frames/frameCompose.ts'
import { contextFor } from '../canvas/components/components.ts'
import { renderInstance } from '../canvas/components/componentEngine.ts'
import { DOOP_ATTR } from '../../shared/doopAttrs.ts'
import { renderedHeight } from '../lib/renderLimits.ts'
import { renderGrown, type RenderOptions } from './screenshot.ts'

const MAX_PREVIEWS = 12
const SHEET_WIDTH = 720
const CELL_HEIGHT = 170

export const previewDescription = `Check a component after creating or editing it. Omit props for its default appearance, pass a value to check one variant, or pass a list to compare values side by side (e.g. {"tone": ["solid", "ghost"]}). Unspecified props keep their defaults. Request up to ${MAX_PREVIEWS} combinations per image.`
export const previewProps = keyed(z.union([z.string(), z.array(z.string()).min(1)])).optional()

export class PreviewQueryError extends Error {
  override name = 'PreviewQueryError'
}

export function previewCombinations(def: ComponentDef, props: z.infer<typeof previewProps> = {}) {
  let combos: Record<string, string>[] = [{}]
  for (const [name, selection] of Object.entries(props)) {
    const prop = def.props.find((candidate) => candidate.name === name)
    if (!prop) {
      const known = def.props.map((candidate) => candidate.name)
      throw new PreviewQueryError(`“${def.name}” has no prop “${name}”; its props: ${known.join(', ') || 'none'}`)
    }
    const values = [...new Set(Array.isArray(selection) ? selection : [selection])]
    const allowed = prop.type === 'boolean' ? ['true', 'false'] : prop.options
    const wrong = allowed && values.find((value) => !allowed.includes(value))
    if (allowed && wrong !== undefined)
      throw new PreviewQueryError(`“${wrong}” is not a value of “${name}”; its values: ${allowed.join(', ')}`)
    if (combos.length * values.length > MAX_PREVIEWS)
      throw new PreviewQueryError(`Request at most ${MAX_PREVIEWS} combinations per image. Narrow the prop values.`)
    combos = combos.flatMap((combo) => values.map((value) => ({ ...combo, [name]: value })))
  }
  return combos
}

function stylesFor(canvasId: string, def: ComponentDef, seen = new Set<string>()): string {
  if (seen.has(def.id)) return ''
  seen.add(def.id)
  const nested = [...def.template.matchAll(/component="([^"]+)"/g)].map((match) => {
    const dependency = contextFor(canvasId).find(match[1]!)
    return dependency ? stylesFor(canvasId, dependency, seen) : ''
  })
  return `${nested.join('')}${def.head.join('\n')}<style ${DOOP_ATTR.componentCss}="${def.id}">\n${def.css}\n</style>\n`
}

const label = (combo: Record<string, string>) =>
  Object.entries(combo)
    .map(([name, value]) => `${name}=${value}`)
    .join(' · ')

const escapeHtml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;')

/* The sheet tells the page showing it the size it lays out at, and again whenever a
   cell changes size (an image or a font arriving): the panel's thumb shows it in an
   isolated iframe, which it cannot measure itself. A renderer ignores the message. */
const SIZE_REPORT = `<script>(() => {
  const report = () => parent.postMessage({ type: ${JSON.stringify(PREVIEW_SIZE_MESSAGE)}, width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight }, '*')
  const cells = new ResizeObserver(report)
  for (const cell of document.querySelectorAll('main, main > figure')) cells.observe(cell)
})()</script>`

export function previewDocument(canvasId: string, def: ComponentDef, combos: Record<string, string>[] = [{}]) {
  const ctx = contextFor(canvasId)
  const cells = combos.map((combo) => {
    const overrides: InstanceOverrides = Object.keys(combo).length ? { props: combo } : {}
    const root = renderInstance(def, def, overrides, '', { ctx, stack: [] })
    return `<figure>${root ? serializeOuter(root) : ''}${
      Object.keys(combo).length ? `<figcaption>${escapeHtml(label(combo))}</figcaption>` : ''
    }</figure>`
  })
  const columns = Math.min(combos.length, 3)
  const rows = Math.ceil(combos.length / columns)
  /* the canvas's tokens and fonts, as on every frame: a component styled through
     var(--…) would otherwise preview with none of its values.
     A cell is at least CELL_HEIGHT tall and grows to the component it holds, so a
     slide-sized card shows whole. Its column shares SHEET_WIDTH, where a fluid
     component lays out and its text wraps, but is never narrower than the cell's
     min-content width (the figure's automatic minimum, which `overflow:clip`
     keeps where `hidden` would drop it), so a component of a fixed 4000px widens
     the sheet rather than losing both sides. The sheet never scrolls: whoever
     shows it reads its laid-out size */
  const html = withCanvasFaces(
    canvasId,
    `<!doctype html><html><head>${stylesFor(canvasId, def)}<style>
html,body{margin:0;background:#fff}
html{overflow:hidden}
main{display:grid;grid-template-columns:repeat(${columns},1fr);gap:1px;background:#eee}
figure{margin:0;background:#fff;padding:20px;min-height:${CELL_HEIGHT}px;box-sizing:border-box;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;overflow:clip}
figcaption{font:11px/1.3 ui-monospace,monospace;color:#777}
</style></head><body><main>${cells.join('')}</main>${SIZE_REPORT}</body></html>`,
  )
  /* `width` and `height` are the sheet's floor: a bigger component grows it, so whoever
     shows it takes the size it lays out at (`renderPreview`, the panel's thumb) */
  return { html, width: SHEET_WIDTH, height: rows * CELL_HEIGHT, variants: combos.length }
}

/** The sheet as a frame-shaped value for the screenshot renderer. */
export function previewFrame(canvasId: string, def: ComponentDef, sheet: ReturnType<typeof previewDocument>): Frame {
  const { html, width, height } = sheet
  const now = Date.now()
  /* the sheet brings its own stylesheets, in its own order */
  return wholeDocument({
    id: `component-preview-${def.id}`,
    canvasId,
    name: def.name,
    x: 0,
    y: 0,
    width,
    height,
    html,
    createdAt: now,
    updatedAt: now,
    updatedBy: def.updatedBy,
  })
}

/** The sheet rendered at the size it lays out at, each side at most MAX_PREVIEW_SIDE, with
 *  the scale and options `choose` picks for that size, and a note for the agent reading it
 *  when the image leaves part of the sheet out (empty when it shows all of it). */
export async function renderPreview<T extends { scale: number; opts?: RenderOptions }>(
  canvasId: string,
  def: ComponentDef,
  combos: Record<string, string>[],
  choose: (size: Frame) => T,
) {
  const { image, frame, laidOut, choice } = await renderGrown(
    previewFrame(canvasId, def, previewDocument(canvasId, def, combos)),
    MAX_PREVIEW_SIDE,
    choose,
  )
  const shown = { width: frame.width, height: renderedHeight(frame, choice.scale, choice.opts?.maxHeight) }
  const cut = laidOut.width > shown.width || laidOut.height > shown.height
  const note = cut
    ? `This preview is ${laidOut.width}×${laidOut.height}px; the image shows only its top-left ${shown.width}×${shown.height}px.`
    : ''
  return { image, choice, note }
}
