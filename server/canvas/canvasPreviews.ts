import { pickPreviewFrame, preferredPreview } from '../../shared/canvasPreview.ts'
import type { Canvas, Frame } from '../../shared/types.ts'
import { backendFor } from './canvasBackend.ts'
import { htmlLoaded, isCanvasElement } from './frames/frameHtml.ts'

interface PreviewHost {
  canvas(id: string): Canvas | undefined
  open(id: string): Promise<Canvas | undefined>
  loadFrames(canvasId: string, frameIds: readonly string[]): Promise<unknown>
  /** Store the canvas's row in an operation of its own: a preview can outlive the request that loaded its frames. */
  save(canvas: Canvas): void
}

const pickFor = (canvas: Canvas) =>
  pickPreviewFrame(canvas, (frame) => (htmlLoaded(frame) ? isCanvasElement(frame) : undefined))

/** Which frame a canvas is shown by on dashboards. */
export class CanvasPreviews {
  private readonly host: PreviewHost
  /** Canvases whose preview is worth reading more frames for. */
  private wanted = new WeakSet<Canvas>()
  private reviewed = new WeakSet<Canvas>()
  private queued = new Set<string>()
  private reviews = Promise.resolve()

  constructor(host: PreviewHost) {
    this.host = host
  }

  want(c: Canvas) {
    this.wanted.add(c)
  }

  /** `read`: some HTML came into memory with this load. */
  framesLoaded(c: Canvas, read: boolean) {
    if (read || this.wanted.has(c)) this.update(c)
  }

  private update(c: Canvas) {
    if (this.refresh(c)) this.host.save(c)
  }

  /** Queue IDs only so waiting reviews cannot keep evicted canvases alive. */
  review(id: string) {
    if (this.queued.has(id)) return
    this.queued.add(id)
    this.reviews = this.reviews.then(async () => {
      try {
        const c = this.host.canvas(id) ?? (await this.host.open(id))
        if (!c || c.thumbnailFrameId || !c.previewFrameId) return
        this.reviewed.add(c)
        const current = c.frames.find((f) => f.id === c.previewFrameId)
        if (!current || preferredPreview(current)) return
        const pick = pickFor(c)
        // The lifecycle refreshes the preview when the requested frames arrive.
        if ('unknown' in pick)
          await this.host.loadFrames(
            id,
            pick.unknown.map((f) => f.id),
          )
        else this.update(c)
      } catch (err) {
        console.error('[store] could not review legacy preview', id, err)
      } finally {
        this.queued.delete(id)
      }
    })
  }

  /** An empty string means no suitable preview. Only an unset preview falls back to the last edited frame. */
  frameOf(c: Canvas): string | undefined {
    const current = c.previewFrameId ? c.frames.find((f) => f.id === c.previewFrameId) : undefined
    // Revisit legacy automatic previews once per loaded canvas, on dashboard access.
    if (c.previewFrameId && !c.thumbnailFrameId && !this.reviewed.has(c)) {
      this.reviewed.add(c)
      if (
        current &&
        !preferredPreview(current) &&
        c.frames.some((f) => f.pageId === current.pageId && !f.hidden && !f.demo && preferredPreview(f))
      )
        this.review(c.id)
    }
    if (c.previewFrameId !== undefined) return current?.id
    return c.frames.length ? c.frames.reduce((a, b) => (b.updatedAt > a.updatedAt ? b : a)).id : undefined
  }

  /**
   * Identifying standalone shapes requires HTML. Defer extra reads unless the thumbnail changed or the saved
   * preview became invalid. True when the canvas's row has a new preview to store.
   */
  refresh(c: Canvas): boolean {
    if (!backendFor(c).rowsCurrent(c.id)) return false
    const pick = pickFor(c)
    if ('unknown' in pick) {
      const stored = c.previewFrameId ? c.frames.find((frame) => frame.id === c.previewFrameId) : undefined
      const stale = !!c.previewFrameId && (!stored || !!stored.hidden)
      if (stale || this.wanted.has(c)) this.readFrames(c.id, pick.unknown)
      return false
    }
    this.wanted.delete(c)
    const next = pick.frameId ?? ''
    if (next === c.previewFrameId) return false
    c.previewFrameId = next
    return true
  }

  private readFrames(canvasId: string, frames: readonly Frame[]) {
    this.host
      .loadFrames(
        canvasId,
        frames.map((frame) => frame.id),
      )
      .catch((error: unknown) => console.error('[store] could not read frames for a preview', canvasId, error))
  }
}
