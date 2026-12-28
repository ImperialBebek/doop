import { isTokenName } from '../../../shared/designTokens.ts'
import { DOOP_ATTR } from '../../../shared/doopAttrs.ts'
import { sharedDependencies } from '../../../shared/frameCompose.ts'
import type { Canvas } from '../../../shared/types.ts'
import { isFrameMidStream } from '../actions/playback.ts'
import { appliedRevision } from '../actor/actorWriters.ts'
import { backendNamed } from '../canvasBackend.ts'
import { resourcesOf } from '../frames/frameCompose.ts'
import { htmlLoaded } from '../frames/frameHtml.ts'
import { pendingFrames } from '../frames/propagation.ts'
import { store } from '../store.ts'

const batch = 32
function windowOf(canvas: Canvas, after?: string) {
  const ids = canvas.frames.map((f) => f.id).sort()
  const start = after ? ids.indexOf(after) + 1 : 0
  if (after && !start) return
  return { ids: ids.slice(start, start + batch), more: ids.length > start + batch, total: ids.length }
}

/** A preflight reports composition dependencies, not pixels. A stylesheet
 * can depend on a token even when the current variant hides the element.
 * Scan only a bounded page. Use the same resolved instances and theme
 * closure as composition, so a missing name and later creation count too. */
export async function tokenImpact(canvasId: string, name: string, after?: string) {
  const invalid = (error: string) => ({ ok: false as const, error })
  if (!isTokenName(name)) return invalid('Supply a CSS custom property name such as --color-ink.')
  // Reconcile the actor index before deciding which frame IDs to load.
  const index = await store.loadPages(canvasId, [], [])
  const page = index && windowOf(index, after)
  if (!page) return invalid('The canvas or cursor is no longer available. Restart the preview.')
  const canvas = await store.loadPages(canvasId, [], page.ids)
  const streams = canvas && (await backendNamed(canvas.frameStore).readStreams(canvasId, page.ids))
  if (streams && streams.revision !== appliedRevision(canvasId))
    return invalid('The canvas is still catching up. Retry the preview.')
  if (
    !canvas ||
    canvas !== store.getCanvas(canvasId) ||
    JSON.stringify(page) !== JSON.stringify(windowOf(canvas, after))
  )
    return invalid('The frame list changed. Restart the preview.')
  const resources = resourcesOf(canvas)
  const frames = []
  const unavailable = []
  for (const id of page.ids) {
    const frame = store.getFrame(id)
    if (
      !frame ||
      frame.canvasId !== canvasId ||
      !htmlLoaded(frame) ||
      isFrameMidStream(id) ||
      streams?.streaming.includes(id) ||
      frame.html.includes(DOOP_ATTR.lostUse)
    ) {
      unavailable.push(id)
      continue
    }
    if (sharedDependencies(frame.html, resources).tokens.includes(name))
      frames.push({ id, name: frame.name, updated_at: frame.updatedAt, rendered: frame.rendered ?? 0 })
  }
  const settling = pendingFrames(canvasId) !== 0
  return {
    ok: true as const,
    data: {
      impact: {
        token: name,
        defined: resources.tokens.some((t) => t.name === name),
        coverage: after || page.more || unavailable.length || settling ? 'partial' : 'complete',
        frames,
        total_frames: page.total,
        checked: page.ids.length - unavailable.length,
        ...(page.more ? { next_after: page.ids.at(-1) } : {}),
        ...(unavailable.length ? { unavailable } : {}),
        ...(settling ? { settling } : {}),
      },
    },
  }
}
