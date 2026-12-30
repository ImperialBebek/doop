import { memo, useLayoutEffect, useRef } from 'react'
import { drawingElement, drawingInk } from '../lib/drawing'
import { useLandings, type Landing } from '../lib/landings'
import { usePaper } from '../lib/paper'
import { useStore } from '../lib/store'
import { cn } from '../lib/utils'

/* A drawing as its frame will show it, made by what makes the frame's own markup: the frame takes over without a change
   on screen. */
const Artwork = memo(function Artwork({ landing: { drawing, target, around } }: { landing: Landing }) {
  const ink = drawingInk(target, usePaper().tone)
  const layer = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (drawing.tool !== 'frame') layer.current?.replaceChildren(drawingElement(document, drawing, true, ink))
  }, [drawing, ink])
  return (
    <div
      ref={layer}
      data-drawing-landing=""
      className={cn('absolute inset-0 [&_svg]:overflow-visible', drawing.tool === 'frame' && !around && 'bg-white')}
    />
  )
})

/** The drawings on their way into frames of their own, each in the ring its frame's selection will wear. */
export function CanvasLandings() {
  const landings = useLandings()
  const canvasId = useStore((s) => s.canvas?.id)
  const pageId = useStore((s) => s.activePageId)
  return landings
    .filter(({ target }) => target.canvasId === canvasId && target.pageId === pageId)
    .map((landing) => (
      <div key={landing.id} className="pointer-events-none absolute z-20" style={landing.box}>
        <Artwork landing={landing} />
        <div className="absolute inset-0 outline-solid outline-brand [outline-width:calc(2px/var(--zoom,1))] [outline-offset:calc(-1px/var(--zoom,1))]" />
      </div>
    ))
}

/** The drawings on their way into this frame, over its document. */
export function FrameLandings({ frameId }: { frameId: string }) {
  return useLandings(frameId).map((landing) => (
    <div key={landing.id} className="pointer-events-none absolute" style={landing.box}>
      <Artwork landing={landing} />
    </div>
  ))
}

/** Their outlines, which the frame's edges do not cut off, as those of picked layers (`className`). */
export function FrameLandingOutlines({ frameId, className }: { frameId: string; className: string }) {
  return useLandings(frameId).map(({ id, box }) => <div key={id} className={className} style={box} />)
}
