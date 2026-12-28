import type { RouteAnswer } from '../../shared/api'
import { unpackSpans } from '../../shared/compactSave'
import type { WireComponentDef } from '../../shared/components'
import type { MappedText } from '../../shared/frameMap'
import type { FrameView, WorkerFallback } from '../../shared/frameViews'
import type { Frame } from '../../shared/types'
import { urlOf } from './apiUrl'
import type { Viewport } from './camera'
import type { FrameRenderer } from './frameRenderer'

/** Load the closest documents first. Distance determines order only, so even a
 * zoomed-out page with many visible frames can finish loading. */
export function viewportOrder(frames: readonly Frame[], viewport: Viewport, width: number, height: number) {
  const { x, y, zoom } = viewport
  const cx = width / 2,
    cy = height / 2
  const ranked: { id: string; distance: number }[] = []
  for (const frame of frames) {
    if (frame.hidden) continue
    const dx = Math.abs(x + (frame.x + frame.width / 2) * zoom - cx)
    const dy = Math.abs(y + (frame.y + frame.height / 2) * zoom - cy)
    const w = frame.width * zoom,
      h = frame.height * zoom
    const radius = frame.rotation ? Math.hypot(w, h) / 2 : 0
    const distance = Math.max(
      (dx - (radius || w / 2)) / Math.max(1, width),
      (dy - (radius || h / 2)) / Math.max(1, height),
    )
    ranked.push({ id: frame.id, distance })
  }
  return ranked.sort((a, b) => a.distance - b.distance).map((f) => f.id)
}

async function fetchBatch(canvasId: string, ids: readonly string[], signal: AbortSignal, fallback?: WorkerFallback) {
  const query = { mode: 'source', version: '1', renderer: fallback ? 'server' : 'worker', frameId: ids } as const
  const res = await fetch(urlOf('GET /api/canvases/:id/frame-views', { id: canvasId, query }), {
    signal,
    cache: 'no-store',
    // Attach diagnostics to the existing retry. Older servers ignore the header.
    headers: fallback ? { 'X-Doop-Render-Fallback': fallback } : undefined,
  })
  if (!res.ok) throw new Error('Frame views unavailable')
  const page = (await res.json()) as RouteAnswer<'GET /api/canvases/:id/frame-views'>
  if (
    page.version !== 1 ||
    !Array.isArray(page.views) ||
    !page.views.length ||
    page.views.length > ids.length ||
    page.views.some((v, i) => v.frameId !== ids[i])
  )
    throw new Error('Unexpected frame view order')
  return page.views
}

export async function readWindow(
  canvasId: string,
  ids: readonly string[],
  definitions: readonly WireComponentDef[],
  renderer: FrameRenderer,
  signal: AbortSignal,
) {
  const views = await fetchBatch(canvasId, ids, signal)
  signal.throwIfAborted()
  const inputs = views.flatMap((v) =>
    v.kind === 'source' && v.digest ? [{ frameId: v.frameId, source: v.source, digest: v.digest }] : [],
  )
  let reason: WorkerFallback = 'worker-unverified'
  const results = await renderer.render(inputs, definitions, signal, (why) => {
    reason = why
  })
  signal.throwIfAborted()
  const rendered = new Map(inputs.map((v, i) => [v.frameId, results[i]]))
  const missed = views.filter((v) => v.kind === 'source' && rendered.get(v.frameId) == null).map((v) => v.frameId)
  // An expanded answer can be shorter than a page of sources. Only retry
  // unverified entries, and only advance as far as the matching prefix.
  const fallback = missed.length ? await fetchBatch(canvasId, missed, signal, reason) : []
  const canonical = new Map(fallback.map((view) => [view.frameId, view]))
  const read: (Extract<FrameView, { kind: 'expanded' | 'fallback' }> & { references?: MappedText })[] = []
  for (const view of views) {
    if (view.kind === 'source') {
      const html = rendered.get(view.frameId)
      if (html != null) {
        read.push({
          frameId: view.frameId,
          updatedAt: view.updatedAt,
          rendered: view.rendered,
          kind: 'expanded' as const,
          html,
          ...(view.spans ? { references: { source: view.source, view: html, spans: unpackSpans(view.spans) } } : {}),
        })
      } else {
        const server = canonical.get(view.frameId)
        if (!server) break
        if (server.kind !== 'expanded' && server.kind !== 'fallback') throw new Error('No server expansion')
        read.push(server)
      }
    } else if (view.kind === 'expanded' || view.kind === 'fallback') read.push(view)
    else throw new Error('Frame view not available')
  }
  return read
}
