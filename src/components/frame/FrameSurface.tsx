import type { FrameLayerProps } from './frameLayerProps'
import { useEffect, useLayoutEffect } from 'react'
import { createPortal } from 'react-dom'
import { useCamera } from '../../lib/camera'
import { discardZoomPreview, setFrameDensity } from '../../lib/visibleFrameZoom'
import { isCanvasElement } from '../../lib/drawing'
import { FRAME_BOOTSTRAP } from '../../lib/frameRuntime'
import { FRAME_DOCUMENTS_TAKE_ZOOM_AS_DENSITY, counterZoom, layoutZoomFor, MAX_ZOOM } from '../../lib/layoutZoom'
import { imageBoxStyle } from '../../lib/imageCrop'
import { FrameLandings } from '../LandingDrawings'
import { PixelGrid } from '../PixelGrid'
import { cn } from '@/lib/utils'
import { DUP_CURSOR } from './frameDuplicate'
import { DOOP_ATTR } from '../../../shared/doopAttrs'
import { useSurfaceHover } from '../stage/useCameraHover'
import { designPoint } from './coordinates'
import type { useFrameEditing } from './useFrameEditing'
import type { useFrameLinks } from './useFrameLinks'
import type { useFrameHover } from './useFrameHover'
import { useSessionState, type useFrameSession } from './useFrameSession'

interface SurfaceProps extends FrameLayerProps {
  layoutZoom: number
  stack?: number
  surfaceRef: React.RefObject<HTMLDivElement | null>
  iframeRef: React.RefObject<HTMLIFrameElement | null>
  runtime: ReturnType<typeof useFrameSession>
  links: ReturnType<typeof useFrameLinks>
  inspection: ReturnType<typeof useFrameHover>
  enterElementEdit: ReturnType<typeof useFrameEditing>['enterElementEdit']
  panMode: boolean
  fileDragging: boolean
  moving: boolean
  remoteEditor: boolean
}

/** Keep the iframe and its parking slot mounted across selection, zoom and document changes. */
export function FrameSurface({
  frame,
  layoutZoom,
  stack,
  surfaceRef,
  iframeRef,
  runtime,
  drag,
  links,
  inspection,
  startDrag,
  enterElementEdit,
  tool,
  editing,
  selected,
  panMode,
  fileDragging,
  moving,
  streaming,
  remoteEditor,
}: SurfaceProps) {
  const standalone = isCanvasElement(frame.html)
  const { session, homeRef, ready, syncCursor, bleed } = runtime
  const shown = useSessionState(session, (s) => s.shown)
  // Drop excess density before the first document if the camera zoomed out
  // during startup. Zooming in after placement waits for the camera to settle.
  useLayoutEffect(() => {
    const iframe = iframeRef.current
    if (!ready || !FRAME_DOCUMENTS_TAKE_ZOOM_AS_DENSITY || !iframe || iframe.parentElement !== homeRef.current) return
    const density = layoutZoomFor(useCamera.getState().viewport.zoom, MAX_ZOOM)
    if (Number(iframe.style.zoom) > density) setFrameDensity(iframe, density)
  }, [homeRef, iframeRef, ready])

  // The backing layer is only valid for this exact document and size.
  useLayoutEffect(() => {
    const iframe = iframeRef.current
    return () => {
      if (iframe) discardZoomPreview(iframe)
    }
  }, [iframeRef, shown, frame.html, frame.width, frame.height, editing])
  const { dragging, imageDrag, dropTarget, duping, dupKeyHeld } = drag
  const { linkHovered, startLink, finishLink, cancelLink, isLinkClick } = links
  const { onPointerMove, leaveHover, onCameraMove } = inspection
  useSurfaceHover(surfaceRef, (point, moving) => {
    const surface = surfaceRef.current
    onCameraMove(point && surface ? designPoint(point, surface, frame.rotation) : null, moving)
  })
  /* the dragged image's stand-in: while dragging, then until the document
     shows the markup the release wrote; markup no release wrote (a refused
     save, a peer's edit) ends it */
  const imageShown =
    imageDrag && (!imageDrag.until || (frame.html === imageDrag.until && shown?.source !== imageDrag.until))
      ? imageDrag
      : null
  const surfaceCursor = duping || (dupKeyHeld && !editing) ? DUP_CURSOR : linkHovered ? 'pointer' : undefined
  /* The browser may show the frame document's cursor rather than the
     surface's (a link's hand under the shield), so the document wears the
     cursor the surface shows: its own (the hand over a followable link, the
     duplicate arrow) or the Stage's for the tool (grab, comment, zoom). Sent
     again whenever the document boots, which starts with no cursor. */
  useEffect(() => {
    if (ready) syncCursor()
  }, [ready, syncCursor, surfaceCursor, tool, panMode, editing])
  /* the Stage changes its cursor without this frame re-rendering (⌥ turning
     the Zoom tool's magnifier to zoom-out, the Path tool's pen badges, a pan
     grabbing), always through its own classes: follow those too */
  useEffect(() => {
    const stage = surfaceRef.current?.closest('.stage')
    if (!ready || !stage) return
    const watch = new MutationObserver(syncCursor)
    watch.observe(stage, { attributes: true, attributeFilter: ['class'] })
    return () => watch.disconnect()
  }, [ready, syncCursor, surfaceRef])

  return (
    <>
      {dropTarget &&
        createPortal(
          <div className="pointer-events-none absolute inset-0 z-40">
            <div
              data-drawing-drop-target={dropTarget.frame.id}
              className="absolute bg-brand/10 [box-shadow:0_0_0_calc(2px/var(--zoom,1))_var(--brand)]"
              style={{
                left: dropTarget.frame.x,
                top: dropTarget.frame.y,
                width: dropTarget.frame.width,
                height: dropTarget.frame.height,
              }}
            />
          </div>,
          dropTarget.world,
        )}
      <div
        data-frame-surface=""
        ref={surfaceRef}
        className={cn(
          /* a standalone shape's stroke spills past its box */
          'absolute inset-0',
          (!standalone || imageShown) && 'overflow-hidden',
          /* the white a design without a background sits on, one screen
                 pixel in from the edge: painted to the edge, it showed past the
                 scaled iframe's antialiased edge as a light seam */
          !standalone && "before:absolute before:inset-[calc(1px/var(--zoom,1))] before:bg-white before:content-['']",
          /* Select keeps the arrow, like Figma: the frame is a thing to
                 point at, not a handle. The Hand tool's grab and the Comment
                 tool's bubble come from the Stage, which overrides every
                 cursor under it. */
          moving ? 'cursor-move' : 'cursor-default',
          /* no edge at rest, as in Figma: the artwork meets the canvas
                 directly. A hovered frame wears a soft one-screen-pixel brand ring
                 (the selected one has its own); a dragged one wears nothing more
                 than its selection ring, as in Figma */
          !standalone &&
            !dragging &&
            !selected &&
            'hover:shadow-[0_0_0_calc(1px/var(--zoom,1))_color-mix(in_srgb,var(--brand)_55%,transparent)]',
          editing && 'cursor-text',
          !streaming &&
            remoteEditor &&
            'outline-2 outline-offset-1 outline-solid outline-[var(--editing-color,var(--brand))]',
          streaming && 'outline-none',
        )}
        /* a remote editor's ring has the selection ring's geometry: two
               screen pixels straddling the frame's edge at every zoom */
        style={{
          outlineWidth: 'calc(2px / var(--zoom, 1))',
          outlineOffset: 'calc(-1px / var(--zoom, 1))',
          cursor: surfaceCursor,
          /* only while selected, when the wrapper gives up its place: inside
                 an unselected frame's own stacking context a z-index here would
                 cover the frame's pins and hover outlines */
          zIndex: stack,
        }}
        onPointerDown={(e) => {
          if (!startLink(e)) startDrag(e, 'surface')
        }}
        onPointerCancel={cancelLink}
        onPointerUp={finishLink}
        onDoubleClick={(e) => {
          if (isLinkClick(e)) return
          void enterElementEdit(designPoint(e, e.currentTarget, frame.rotation))
        }}
        onPointerMove={onPointerMove}
        onPointerLeave={(event) => {
          cancelLink()
          /* Space and middle-button pans capture the pointer on the stage.
             That sends a leave even as the element travels with the mouse. */
          if (event.currentTarget.closest('.stage')?.hasPointerCapture(event.pointerId)) return
          leaveHover()
        }}
      >
        {imageShown && (
          /* a resized image drawn here while its own document waits: the same
                 picture in the same box, laid out by the surface at once */
          <img
            src={imageShown.src}
            alt=""
            draggable={false}
            className="pointer-events-none absolute block max-w-none"
            style={{
              ...imageShown.style,
              ...imageBoxStyle(imageShown.box),
              ...(imageShown.box.fit ? { objectFit: imageShown.box.fit as React.CSSProperties['objectFit'] } : null),
            }}
          />
        )}
        {/* always there, so React never moves the iframe in the DOM (that
                reloads it): it carries the iframe out by the bleed margin. Far
                off screen useParkedFrames moves the iframe out of it and back,
                without a reload */}
        <div
          ref={homeRef}
          data-frame-home={frame.id}
          className="relative"
          /* the margin is drawn, never pointed at: presses outside the box
                 belong to the canvas, so neither this box nor the iframe takes them */
          style={{ left: -bleed, top: -bleed, ...(bleed ? { pointerEvents: 'none' } : null) }}
        >
          <iframe
            ref={iframeRef}
            className="relative block border-none bg-transparent"
            data-bleed={bleed || undefined}
            data-standalone={standalone ? '' : undefined}
            title={frame.name}
            {...{ [DOOP_ATTR.frame]: '' }}
            sandbox="allow-scripts"
            srcDoc={FRAME_BOOTSTRAP}
            /* Chromium's zoom and inverse transform are set on visible
               iframes by visibleFrameZoom. WebKit needs the world's zoom
               undone here to keep viewport units and measurements exact. */
            style={{
              width: frame.width + 2 * bleed,
              height: frame.height + 2 * bleed,
              ...(imageShown ? { opacity: 0 } : null),
              /* while editing, the document takes the pointer back */
              ...(bleed ? { pointerEvents: editing ? 'auto' : 'none' } : null),
              ...(FRAME_DOCUMENTS_TAKE_ZOOM_AS_DENSITY
                ? null
                : { zoom: counterZoom(layoutZoom), transform: `scale(${layoutZoom})` }),
              transformOrigin: '0 0',
              /* Chromium paints an opaque backdrop behind an iframe whose
                   color scheme differs from its document's; the page's dark
                   scheme reaches this element by inheritance while a
                   standalone element's document is light, so a shape on the
                   dark canvas sat on a white square */
              ...(standalone ? { colorScheme: 'light' } : null),
            }}
          />
        </div>
        <FrameLandings frameId={frame.id} />
        {/* a standalone element is see-through: the paper's grid shows */}
        {!standalone && <PixelGrid />}
        {!frame.html && (
          <div className="absolute inset-0 grid place-items-center bg-[repeating-linear-gradient(45deg,transparent_0_10px,rgba(28,26,21,0.025)_10px_20px)] text-body text-ink-faint">
            empty frame — add HTML
          </div>
        )}
        {/* shield keeps pointer events on the canvas, not the iframe;
            lifted while editing so clicks land in the editable document,
            but not under a file drag, whose drop belongs to the canvas */}
        {(!editing || panMode || fileDragging || (tool !== 'select' && tool !== 'text')) && (
          <div className="absolute inset-0" />
        )}
      </div>
    </>
  )
}
