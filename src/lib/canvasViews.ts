import { isRecord } from '../../shared/isRecord'
import type { Viewport } from './camera'
import { MAX_ZOOM, MIN_ZOOM } from './layoutZoom'

const MAX_PAGE_CAMERAS = 64
type StageSize = { width: number; height: number }
type PageCamera = Viewport & StageSize & { pageId: string }

function valid(camera: unknown): camera is PageCamera {
  return (
    isRecord(camera) &&
    typeof camera.pageId === 'string' &&
    !!camera.pageId &&
    [camera.x, camera.y, camera.zoom, camera.width, camera.height].every(Number.isFinite) &&
    typeof camera.width === 'number' &&
    typeof camera.height === 'number' &&
    typeof camera.zoom === 'number' &&
    camera.width > 0 &&
    camera.height > 0 &&
    camera.zoom >= MIN_ZOOM &&
    camera.zoom <= MAX_ZOOM
  )
}

/** Most recently viewed page first. Guests and standalone stages keep their cameras in memory. */
export class CanvasViews {
  private readonly key?: string
  private cameras: PageCamera[] = []

  constructor(canvasId?: string, userId?: string) {
    if (!canvasId || !userId) return
    this.key = 'doop:canvas-views:' + JSON.stringify([userId, canvasId])
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(this.key) ?? '[]')
      if (Array.isArray(saved)) this.cameras = saved.slice(0, MAX_PAGE_CAMERAS).filter(valid)
    } catch {
      /* Storage may be blocked or contain an older format. */
    }
  }

  get lastPageId() {
    return this.cameras[0]?.pageId
  }

  get(pageId: string, size: StageSize): Viewport | undefined {
    const saved = this.cameras.find((view) => view.pageId === pageId)
    if (!saved) return
    /* Keep the same world point at the centre after a window resize. */
    return {
      x: saved.x + (size.width - saved.width) / 2,
      y: saved.y + (size.height - saved.height) / 2,
      zoom: saved.zoom,
    }
  }

  save(pageId: string, viewport: Viewport, size: StageSize) {
    const camera = { pageId, ...viewport, ...size }
    if (!valid(camera)) return
    this.cameras = [camera, ...this.cameras.filter((view) => view.pageId !== pageId)].slice(0, MAX_PAGE_CAMERAS)
    if (!this.key) return
    try {
      localStorage.setItem(this.key, JSON.stringify(this.cameras))
    } catch {
      /* Still restore page switches in this visit if storage is full. */
    }
  }
}
