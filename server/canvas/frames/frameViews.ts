import { z } from 'zod'
import {
  maxFrameViewBytes as maxSingleBytes,
  frameViewLimit,
  type FrameView,
  type FrameViewPage,
  type ViewMode,
} from '../../../shared/frameViews.ts'
import type { Frame } from '../../../shared/types.ts'
import { composeFrameHtml } from '../../../shared/frameCompose.ts'
import { browserSourceAtHand, mappedBrowserSource } from './browserSource.ts'
import type { CanvasResources } from './frameCompose.ts'
import { htmlLoaded, loadedHtmlLength, residentSource, residentDigest } from './frameHtml.ts'

const id = z.string().min(1).max(128)
export const viewQuery = z.strictObject({
  frameId: z
    .union([id.transform((value) => [value]), z.array(id).min(1).max(frameViewLimit)])
    .refine((ids) => new Set(ids).size === ids.length),
  mode: z.enum(['composed', 'source']).default('composed'),
  renderer: z.enum(['worker', 'server']).optional(),
  version: z
    .string()
    .regex(/^[1-9]\d{0,8}$/)
    .default('1')
    .transform(Number),
})

const maxPageBytes = 2 * 1024 * 1024

type Renderer = 'worker' | 'server'

/** Is the frame's view made from its HTML? The others go as their source, which is in memory. */
export function sentWhole(
  frame: Frame,
  { components }: CanvasResources,
  mode: ViewMode,
  streaming: boolean,
  renderer?: Renderer,
): boolean {
  return htmlLoaded(frame) && !(mode === 'source' && !streaming && sourceReady(frame, components, renderer))
}

/** The first of the frames sent whole, as many as fill a page: what a worker writes out before `viewPage` reads them
 *  (`writtenFrames`, server/canvas/frames/writeOut.ts). `full`: a page ends with the last of them. */
export function firstPage(whole: readonly Frame[]): { frames: Frame[]; full: boolean } {
  const frames: Frame[] = []
  let chars = 0
  for (const frame of whole) {
    frames.push(frame)
    chars += loadedHtmlLength(frame)
    if (chars >= maxPageBytes) return { frames, full: true }
  }
  return { frames, full: false }
}

function sourceReady(frame: Frame, components: CanvasResources['components'], renderer?: Renderer): boolean {
  if (renderer === 'server') return false
  if (residentSource(frame) !== undefined) return !renderer || residentDigest(frame) !== undefined
  return renderer === 'worker' && browserSourceAtHand(frame, components)
}

/** `written` answers the frame's HTML, which a worker may have written out ahead (`firstPage`). */
export function frameView(
  frame: Frame,
  resources: CanvasResources,
  mode: ViewMode,
  streaming: boolean,
  renderer?: Renderer,
  written: () => string = () => frame.html,
): FrameView {
  const { id: frameId, updatedAt, rendered = 0 } = frame
  if (!htmlLoaded(frame)) return { frameId, kind: 'unavailable' }
  const stamp = { frameId, updatedAt, rendered }
  const editable = mode === 'source' && !streaming
  const source = editable && renderer !== 'server' ? residentSource(frame) : undefined
  if (source !== undefined) {
    if (!renderer) return { ...stamp, kind: 'source', source }
    const digest = residentDigest(frame)
    if (digest) return { ...stamp, kind: 'source', source, digest }
  }
  const mapped =
    editable && renderer === 'worker' ? mappedBrowserSource(frame, resources.components, written) : undefined
  if (mapped) return { ...stamp, kind: 'source', ...mapped }
  const expanded = written()
  if (expanded.length > maxSingleBytes) return { frameId, kind: 'too-large' }
  // Explicit browser readers can also edit ordinary or mixed documents.
  // A worker mismatch requests this exact server expansion, never a new source.
  if (editable && renderer) return { ...stamp, kind: 'expanded', html: expanded }
  const html = composeFrameHtml(expanded, resources, { partial: streaming })
  return mode === 'composed' && !streaming
    ? { ...stamp, kind: 'composed', html }
    : { ...stamp, kind: 'fallback', html, readOnly: true, ...(streaming ? { streaming: true as const } : {}) }
}

/** Results always form a prefix of the caller's priority order. Continue
 * with the unreturned IDs. One larger frame can travel on its own, up to
 * a hard limit. An over-limit item still advances the cursor. `read` answers
 * nothing for a frame that is not ready to be read: the page ends before it. */
export function viewPage(ids: readonly string[], read: (id: string) => FrameView | undefined): FrameViewPage {
  const views: FrameView[] = []
  let bytes = Buffer.byteLength(JSON.stringify({ version: 1, views }))
  for (const frameId of ids) {
    let item = read(frameId)
    if (!item) break
    let size = Buffer.byteLength(JSON.stringify(item))
    if (size + 32 > maxSingleBytes) {
      item = { frameId, kind: 'too-large' }
      size = Buffer.byteLength(JSON.stringify(item))
    }
    bytes += size + (views.length ? 1 : 0)
    if (views.length && bytes > maxPageBytes) break
    views.push(item)
    if (bytes >= maxPageBytes) break
  }
  return { version: 1, views }
}
