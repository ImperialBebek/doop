import { editorSession, type EditorSession } from './editorSession'
import { prepareCaptureStyles } from './captureStyleAssets'
import type { Frame } from '../../shared/types'
import { api } from './api'
import { commitVersionedFrame } from './frameMutations'
import { recordCreate, recordFrameAround, trackSave } from './history'
import { framedShapesDocument, saveWrappedShells, shapesInside } from './canvasGroups'
import { currentPageCanvas } from './pages'
import { useStore } from './store'
import { tellEditFailed } from './tellEditFailed'
import { bodyPlacementOrigin, showFrameDocument } from './frameBridge'
import { currentPaper } from './paper'
import type { ResolvedTheme } from './theme'
import type { DrawingTool } from './tools'
import { paddedBounds, subpathsData } from './svgPath'
import { isCanvasElementHtml } from '../../shared/canvasPreview'
import { DOOP_ATTR } from '../../shared/doopAttrs'

export interface Point {
  x: number
  y: number
}

/** A pen drag sets a tangent vector; the incoming handle mirrors it. */
export interface PathPoint extends Point {
  handle?: Point
  handleIn?: Point
  handleOut?: Point
}

/** A constant screen-space radius makes anchors equally easy to hit at any zoom. */
export function nearestPathAnchor(points: Point[], at: Point, zoom: number, exclude = -1): number | null {
  let nearest: number | null = null
  let distance = 8
  points.forEach((point, index) => {
    const next = Math.hypot(point.x - at.x, point.y - at.y) * zoom
    if (index !== exclude && (next < distance || (nearest === null && next <= distance))) {
      nearest = index
      distance = next
    }
  })
  return nearest
}

export interface Drawing {
  tool: DrawingTool
  x: number
  y: number
  width: number
  height: number
  points?: PathPoint[]
  closed?: boolean
  text?: string
}

export interface DrawingTarget {
  canvasId: string
  pageId: string | null
  frameId?: string
}

export const DRAWING_FILL = '#d9d9d9'
export const DRAWING_INK = '#202124'
/** The dark theme's `--ink`, so text on bare canvas reads against its paper. */
export const DRAWING_INK_ON_DARK = '#f2f2f2'

/** A standalone element sits on the canvas paper, so its ink inverts with the
 *  paper's tone (the theme, or the page's own color). Inside a frame the
 *  document's own background applies, and the frame cannot know the viewer's
 *  theme, so it keeps the dark ink. */
export function drawingInk(target: DrawingTarget, tone: ResolvedTheme): string {
  return !target.frameId && tone === 'dark' ? DRAWING_INK_ON_DARK : DRAWING_INK
}
const names: Record<DrawingTool, string> = {
  rectangle: 'Rectangle',
  circle: 'Circle',
  path: 'Vector path',
  text: 'Text',
  frame: 'Frame',
}

/** Standalone elements use the same persistence, layers and export as frames,
 *  with transparent chrome. The marker stays in HTML through undo and copying. */
export function isCanvasElement(html: string): boolean {
  return isCanvasElementHtml(html)
}

export function drawingTarget(point: Point, tool: DrawingTool): DrawingTarget | null {
  const canvas = currentPageCanvas()
  if (!canvas) return null
  const hit = [...canvas.frames]
    .reverse()
    .find((f) => !f.hidden && point.x >= f.x && point.y >= f.y && point.x <= f.x + f.width && point.y <= f.y + f.height)
  return {
    canvasId: canvas.id,
    pageId: useStore.getState().activePageId,
    frameId: tool !== 'frame' && hit && !hit.locked && !isCanvasElement(hit.html) ? hit.id : undefined,
  }
}

/** Normalize reverse drags; circles stay round and Shift constrains boxes. */
export function drawingBounds(tool: DrawingTool, start: Point, end: Point, square = false): Drawing {
  let dx = end.x - start.x
  let dy = end.y - start.y
  if (tool === 'circle' || square) {
    const size = Math.max(Math.abs(dx), Math.abs(dy))
    dx = (dx < 0 ? -1 : 1) * size
    dy = (dy < 0 ? -1 : 1) * size
  }
  return { tool, x: start.x + Math.min(0, dx), y: start.y + Math.min(0, dy), width: Math.abs(dx), height: Math.abs(dy) }
}

export function defaultDrawing(tool: DrawingTool, at: Point): Drawing {
  const size =
    tool === 'frame'
      ? { width: 640, height: 480 }
      : tool === 'text'
        ? { width: 240, height: 40 }
        : { width: 120, height: 120 }
  return { tool, ...at, ...size }
}

/** A little padding keeps horizontal/vertical paths and their stroke visible. */
export function pathDrawing(points: PathPoint[], closed = false): Drawing {
  return { tool: 'path', ...paddedBounds([{ points, closed }], 2), points, closed }
}

export function pathData(drawing: Drawing): string {
  const points = drawing.points ?? []
  if (!points.length) return ''
  return subpathsData([{ points, closed: !!drawing.closed }], drawing)
}

function round(value: number): number {
  return Math.round(value * 100) / 100
}

/** A layer lands on whole pixels, as in Figma: the pointer's world position at
 *  a fractional zoom is never what a person means. A box rounds its corner and
 *  its size apart, so a circle or a Shift-squared box stays square; a path's
 *  box grows out to the next whole pixel on every side, so the ink stays
 *  exactly where it was drawn. */
export function onPixelGrid(drawing: Drawing): Drawing {
  if (drawing.tool !== 'path') {
    const width = Math.max(1, Math.round(drawing.width))
    const height = Math.max(1, Math.round(drawing.height))
    return { ...drawing, x: Math.round(drawing.x), y: Math.round(drawing.y), width, height }
  }
  const x = Math.floor(drawing.x)
  const y = Math.floor(drawing.y)
  const width = Math.max(1, Math.ceil(drawing.x + drawing.width) - x)
  const height = Math.max(1, Math.ceil(drawing.y + drawing.height) - y)
  return { ...drawing, x, y, width, height }
}

/** DOM creation keeps typed text literal, including HTML-looking strings. */
export function drawingElement(doc: Document, drawing: Drawing, standalone: boolean, ink = DRAWING_INK): Element {
  const el =
    drawing.tool === 'path'
      ? doc.createElementNS('http://www.w3.org/2000/svg', 'svg')
      : doc.createElement(drawing.tool === 'text' ? 'p' : 'div')
  el.setAttribute(DOOP_ATTR.drawing, drawing.tool)
  el.setAttribute('data-name', names[drawing.tool])
  // Placed the way a design tool places a layer: absolute, by left and top
  // from the frame's corner, so moves rewrite those and groups can lay the
  // layers out as flex. Standalone elements fill, and scale with, their frame.
  el.setAttribute(
    'style',
    `position:absolute;left:${standalone ? 0 : round(drawing.x)}px;top:${standalone ? 0 : round(drawing.y)}px;width:${standalone ? '100%' : `${round(drawing.width)}px`};height:${standalone ? '100%' : `${round(drawing.height)}px`};margin:0;`,
  )
  if (drawing.tool === 'path') {
    el.setAttribute('viewBox', `0 0 ${round(drawing.width)} ${round(drawing.height)}`)
    el.setAttribute('preserveAspectRatio', 'none')
    const path = doc.createElementNS('http://www.w3.org/2000/svg', 'path')
    path.setAttribute('d', pathData(drawing))
    path.setAttribute('fill', 'none')
    path.setAttribute('stroke', ink)
    path.setAttribute('stroke-width', '2')
    path.setAttribute('stroke-linecap', 'round')
    path.setAttribute('stroke-linejoin', 'round')
    el.append(path)
  } else {
    const style = (el as HTMLElement).style
    if (drawing.tool === 'text') {
      style.cssText += `font:24px/1.4 Arial,sans-serif;color:${ink};white-space:pre-wrap;overflow-wrap:anywhere;`
      el.textContent = drawing.text ?? ''
    } else {
      style.backgroundColor = DRAWING_FILL
      if (drawing.tool === 'circle') style.borderRadius = '50%'
    }
  }
  return el
}

export function drawingDocument(drawing: Drawing, ink = DRAWING_INK): string {
  const doc = new DOMParser().parseFromString('<!doctype html><html><head></head><body></body></html>', 'text/html')
  doc.documentElement.style.cssText = 'width:100%;height:100%;margin:0;'
  doc.body.style.cssText = 'width:100%;height:100%;margin:0;'
  if (drawing.tool === 'frame') doc.body.style.background = '#ffffff'
  else {
    doc.body.setAttribute(DOOP_ATTR.canvasElement, 'true')
    doc.body.append(drawingElement(doc, drawing, true, ink))
  }
  return '<!doctype html>\n' + doc.documentElement.outerHTML
}

/** Read the current document when committing, so edits received during the
 *  gesture survive. Use the normal API for collaboration and tracked history.
 *  `wrap` (frames dragged out, not the click-placed one) takes in the
 *  standalone shapes the new frame encloses, where they showed. `onPlaced`
 *  is told the frame holding the drawing once the open canvas has it, with
 *  the drawing's id in a frame that was there before, and nothing when it
 *  was not saved or the person has left. */
export function saveDrawing(
  drawing: Drawing,
  target: DrawingTarget,
  options?: { wrap?: boolean; name?: string; onPlaced?: (frameId: string, elementId?: string) => void },
): Promise<void> {
  // Read now, not when the queue reaches this save: the ink matches the paper the person drew on.
  const ink = drawingInk(target, currentPaper(target.pageId).tone)
  // So is the frame's corner: a frame moved before the save takes the drawing along.
  const drawnIn = useStore.getState().canvas?.frames.find((f) => f.id === target.frameId)
  const save = async (session: EditorSession) => {
    // This gesture is complete. Navigation only cancels drafts; queued saves
    // still belong to their recorded canvas/page, not the current viewport.
    if (target.frameId) {
      /* absolute from the corner the body places its layers from, which a
         positioned body with a margin moves off the frame's own; asked
         before the frame is read, so no edit lands between the two */
      const asked = bodyPlacementOrigin(target.frameId)
      const at = asked instanceof Promise ? await asked : asked
      /* the store as it is after that wait: an edit made meanwhile is the
         document this drawing goes into */
      const live = useStore.getState().canvas
      const canvas = !session.disposed && live?.id === target.canvasId ? live : await api.getCanvas(target.canvasId)
      const frame = canvas.frames.find((f) => f.id === target.frameId)
      if (!frame || frame.locked || frame.hidden) {
        tellEditFailed('Couldn’t add the drawing: its frame was deleted, locked, or hidden.', {
          frameId: target.frameId,
          canvasId: target.canvasId,
          shown: !session.disposed,
        })
        return
      }
      const doc = new DOMParser().parseFromString(frame.html, 'text/html')
      const corner = drawnIn ?? frame
      const dx = corner.x + at.x
      const dy = corner.y + at.y
      // Path points and bounds must use the same coordinate system.
      const local = onPixelGrid({
        ...drawing,
        x: drawing.x - dx,
        y: drawing.y - dy,
        points: drawing.points?.map((p) => ({ ...p, x: p.x - dx, y: p.y - dy })),
      })
      const el = drawingElement(doc, local, false)
      el.id = `doop-drawing-${crypto.randomUUID()}`
      doc.body.append(el)
      const html = '<!doctype html>\n' + doc.documentElement.outerHTML
      /* An earlier visit or a peer may have saved a new document before
         its broadcast reached us. Never replace that document with this one. */
      await commitVersionedFrame(frame, { html }, session)
      if (session.disposed || useStore.getState().canvas?.id !== target.canvasId) return
      options?.onPlaced?.(frame.id, el.id)
      if (useStore.getState().activePageId === target.pageId) {
        useStore.getState().select(frame.id)
        useStore.getState().pickElement({ frameId: frame.id, selector: `#${el.id}` })
      }
    } else {
      const placed = onPixelGrid(drawing)
      const bounds = { x: placed.x, y: placed.y, width: placed.width, height: placed.height }
      /* a frame dragged out around standalone shapes takes them in where
         they showed — the store as the queue reaches this save, so shapes
         drawn or moved meanwhile are judged then */
      let wrapped: { shapes: Frame[]; scopes: Map<string, string> } | null = null
      let skipped: { frame: Frame; reason: string }[] = []
      let html = drawingDocument(placed, ink)
      if (drawing.tool === 'frame' && options?.wrap) {
        const live = useStore.getState().canvas
        const canvas = !session.disposed && live?.id === target.canvasId ? live : await api.getCanvas(target.canvasId)
        const found = shapesInside(canvas.frames, bounds, target.pageId)
        skipped = found.skipped
        const ready = prepareCaptureStyles(...found.shapes.map((f) => f.html))
        if (ready) await ready
        const built = found.shapes.length ? framedShapesDocument(html, bounds, found.shapes) : null
        if (built) {
          html = built.html
          wrapped = { shapes: found.shapes, scopes: built.scopes }
        }
      }
      const frame: Frame = await api.createFrame(target.canvasId, {
        name: options?.name ?? names[drawing.tool],
        pageId: target.pageId ?? undefined,
        ...bounds,
        html,
      })
      if (wrapped) {
        /* the transfer finishes on the server wherever the person went:
           the shells' deletes run either way, but only a canvas still open
           gets the guarded step, the local move and the notices */
        const entry =
          !session.disposed && useStore.getState().canvas?.id === target.canvasId
            ? recordFrameAround(frame, wrapped.shapes)
            : null
        if (entry) {
          const store = useStore.getState()
          store.upsertFrame(frame)
          for (const f of wrapped.shapes) store.removeFrame(f.id)
          options?.onPlaced?.(frame.id)
          if (store.activePageId === target.pageId) store.select(frame.id)
          for (const skip of skipped) tellEditFailed(skip.reason, { frameId: skip.frame.id })
        }
        /* awaited inside the queue, not tracked beside it: the next
           queued drawing must read the frame after a kept shell's copy
           was stripped from it, not before */
        await saveWrappedShells(frame, wrapped.shapes, wrapped.scopes, entry, session)
        return
      }
      if (session.disposed || useStore.getState().canvas?.id !== target.canvasId) return
      const store = useStore.getState()
      recordCreate(frame)
      store.upsertFrame(frame)
      options?.onPlaced?.(frame.id)
      for (const skip of skipped) tellEditFailed(skip.reason, { frameId: skip.frame.id })
      if (store.activePageId === target.pageId) store.select(frame.id)
    }
  }
  return queueDrawingSave(target.canvasId, save, 'Couldn’t save the drawing. Please try again.')
}

/* how long a drawing waits for its frame: one that fails to open must not keep it for good */
const SHOWN_WITHIN_MS = 30_000

/** Until the frame a drawing went into shows it, however slowly it loads, or there is nothing to wait for: the frame is
 *  gone or left behind with its canvas, one made for the drawing was hidden, moved or resized meanwhile, or
 *  `elementId`, the drawing in a frame that was there before, was taken out again. */
export function drawingShown(frameId: string, elementId?: string): Promise<void> {
  const find = () => useStore.getState().canvas?.frames.find((f) => f.id === frameId)
  const drawn = find()
  if (!drawn) return Promise.resolve()
  return new Promise((resolve) => {
    let over = false
    let { html } = drawn
    const unsubscribe = useStore.subscribe(() => {
      const now = find()
      if (!now) return done()
      if (!elementId) {
        if (now.hidden || (['x', 'y', 'width', 'height'] as const).some((key) => now[key] !== drawn[key])) done()
        return
      }
      /* the text is searched only when it is another one: the store tells of every pointer move */
      if (now.html === html) return
      html = now.html
      if (!html.includes(elementId)) done()
    })
    function done() {
      over = true
      unsubscribe()
      resolve()
    }
    async function shows() {
      const until = Date.now() + SHOWN_WITHIN_MS
      /* false when the frame has not answered in time, not when it never will */
      while (!over && Date.now() < until && !(await showFrameDocument(frameId)));
      /* the runtime answers as the document changes; its paint is up to two frames behind that */
      requestAnimationFrame(() => requestAnimationFrame(done))
    }
    void shows()
  })
}

/* Only server ordering crosses visits. A fresh session waits on an old
   drawing only when submitting another drawing to the same canvas. */
const drawingTails = new Map<string, Promise<void>>()

/** Creation and reparenting share a queue so consecutive gestures compose
 *  on the last saved document, even while the network is slow. */
export function queueDrawingSave(
  canvasId: string,
  save: (session: EditorSession) => Promise<void>,
  fallback: string,
): Promise<void> {
  const session = editorSession()
  const prior = drawingTails.get(canvasId) ?? Promise.resolve()
  const pending = prior
    .then(() => save(session))
    .catch((err: unknown) => {
      const shown = !session.disposed && useStore.getState().canvas?.id === canvasId
      tellEditFailed(fallback, { error: err, canvasId, shown })
    })
    .finally(() => {
      if (drawingTails.get(canvasId) === pending) drawingTails.delete(canvasId)
    })
  drawingTails.set(canvasId, pending)
  trackSave(pending)
  return pending
}
