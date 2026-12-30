import { create } from 'zustand'
import { shapesInside } from './canvasGroups'
import { drawingShown, onPixelGrid, saveDrawing, type Drawing, type DrawingTarget } from './drawing'
import { currentPageCanvas } from './pages'

/* The drawings let go but not in their frames yet. Saving one and loading its frame's document take a moment, and
   nothing else would show it meanwhile. One drawn into a frame is shown by that frame's own view, so it is cut off,
   stacked, moved, turned and hidden with the frame; the others are shown on the canvas (`LandingDrawings.tsx`). */

export interface Landing {
  id: number
  drawing: Drawing
  target: DrawingTarget
  /** where it is drawn: from the corner of its frame, or on the canvas */
  box: { left: number; top: number; width: number; height: number }
  /** a frame drawn around shapes stays see-through, or its white would hide them */
  around: boolean
}

const NONE: Landing[] = []
const ON_CANVAS = 'canvas'
/* by the frame they were drawn into, so a view hears only of its own */
const useLandingStore = create<Record<string, Landing[]>>(() => ({}))
let count = 0

/** The drawings on their way into a frame, or those drawn on the canvas itself. */
export function useLandings(frameId = ON_CANVAS): Landing[] {
  return useLandingStore((s) => s[frameId] ?? NONE)
}

/** Save a finished drawing and keep it in sight until its frame shows it, or until there is nothing to show. */
export function landDrawing(drawing: Drawing, target: DrawingTarget, wrap?: boolean) {
  const frames = currentPageCanvas()?.frames ?? []
  const into = frames.find((f) => f.id === target.frameId)
  const placed = onPixelGrid(drawing)
  const { width, height } = placed
  const key = target.frameId ?? ON_CANVAS
  const id = ++count
  const landing: Landing = {
    id,
    drawing: placed,
    target,
    box: { left: placed.x - (into?.x ?? 0), top: placed.y - (into?.y ?? 0), width, height },
    around: !!wrap && drawing.tool === 'frame' && shapesInside(frames, drawing, target.pageId).shapes.length > 0,
  }
  useLandingStore.setState((s) => ({ [key]: [...(s[key] ?? NONE), landing] }))
  const lift = () =>
    useLandingStore.setState(({ [key]: all = NONE, ...others }) => {
      const left = all.filter((other) => other.id !== id)
      return left.length ? { ...others, [key]: left } : others
    }, true)
  let saved = false
  void saveDrawing(drawing, target, {
    wrap,
    onPlaced: (frameId, elementId) => {
      saved = true
      void drawingShown(frameId, elementId).then(lift)
    },
  }).then(() => {
    if (!saved) lift()
  })
}
