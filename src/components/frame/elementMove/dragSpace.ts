import { frameDesignPoint, frameWorldPoint } from '../../../../shared/frameRotation'
import type { Frame } from '../../../../shared/types'
import { useCamera } from '../../../lib/camera'
import type { Point } from '../../../lib/drawing'
import type { DrawingRect } from '../../../lib/drawingMove'
import { iframeBleed } from '../../../lib/frameBleed'

export type DragSpace = ReturnType<typeof dragSpace>

/** Where things are during a drag: on the window, on the canvas (world px) and in the frame's document. */
export function dragSpace(surface: HTMLElement, stage: Element, frame: Frame) {
  function toWorld(clientX: number, clientY: number): Point {
    const box = stage.getBoundingClientRect()
    const vp = useCamera.getState().viewport
    return { x: (clientX - box.left - vp.x) / vp.zoom, y: (clientY - box.top - vp.y) / vp.zoom }
  }

  /* where the document sits inside the frame, in design px: the frame's
     border. Read off the iframe's centre, which a turned frame's bounds
     still share, rather than its top-left, which a turn moves */
  function documentOffset(): Point {
    const iframe = surface.querySelector('iframe')
    if (!iframe) return { x: 0, y: 0 }
    const b = iframe.getBoundingClientRect()
    const centre = frameDesignPoint(toWorld(b.left + b.width / 2, b.top + b.height / 2), frame)
    /* the iframe reaches its bleed margin past the document on every side */
    const margin = iframeBleed(iframe)
    return { x: centre.x - iframe.offsetWidth / 2 + margin, y: centre.y - iframe.offsetHeight / 2 + margin }
  }
  const offset = documentOffset()

  /** a box of the document in world px, as if the frame were not turned: drags inside it are reckoned there */
  const onFrame = (rect: DrawingRect): DrawingRect => ({ ...rect, x: frame.x + rect.x, y: frame.y + rect.y })

  return {
    toWorld,
    onFrame,
    /** the document's top-left corner on the canvas */
    corner: frameWorldPoint(offset, frame),
    toDocument(point: Point): Point {
      const inFrame = frameDesignPoint(point, frame)
      return { x: inFrame.x - offset.x, y: inFrame.y - offset.y }
    },
    /** A layer's box on the canvas, around the spot its centre has in its (maybe turned) frame and
     *  unturned: what leaves the frame leaves the frame's turn behind. */
    toCanvas({ x, y, width, height }: DrawingRect): DrawingRect {
      const centre = frameWorldPoint({ x: offset.x + x + width / 2, y: offset.y + y + height / 2 }, frame)
      return { x: centre.x - width / 2, y: centre.y - height / 2, width, height }
    },
    /** what a drag inside the frame snaps to: the frame, and the element's parent and siblings */
    snapTargets: (rects: DrawingRect[] = []): DrawingRect[] => [frame, ...rects.map(onFrame)],
  }
}
