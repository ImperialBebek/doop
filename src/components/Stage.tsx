import { useRef, useState, type CSSProperties } from 'react'
import { roleAllows } from '../../shared/canvasRole'
import { DOOP_ATTR } from '../../shared/doopAttrs'
import { useHoldAnimationsWhileZooming } from '../hooks/use-hold-animations'
import { useCanvasLayout } from '../hooks/use-mobile'
import { clientIntegrations } from '../integrations'
import { MIN_ZOOM } from '../lib/layoutZoom'
import { usePageLoading } from '../lib/pages'
import { usePaper, type Paper } from '../lib/paper'
import { roleOf, useStore } from '../lib/store'
import { cn } from '../lib/utils'
import { NO_INSETS, type StageInsets } from '../lib/viewFit'
import { CanvasComments } from './CanvasComments'
import { useCanvasDrawing } from './CanvasDrawing'
import { Cursors } from './Cursors'
import { FlowOverlay } from './FlowOverlay'
import { FollowFrame } from './FollowFrame'
import { CommentThreadLayer, FrameLabelLayer, FramePopoverLayer } from './FrameLabelLayer'
import { GhostFrames } from './GhostFrames'
import { MeasureOverlay } from './MeasureOverlay'
import { pixelGridLines } from './PixelGrid'
import { PrototypeAnchorPreview } from './PrototypeAnchorPreview'
import { PrototypeOverlay } from './PrototypeOverlay'
import { GuideLines, Rulers } from './Rulers'
import { SnapGuides } from './SnapGuides'
import { CanvasSections } from './stage/CanvasSections'
import { FrameStack } from './stage/FrameStack'
import { StageLoading } from './stage/StageLoading'
import { StageToolRail } from './stage/StageToolRail'
import { useCameraHover } from './stage/useCameraHover'
import { useCameraPaint } from './stage/useCameraPaint'
import { useFlyTo } from './stage/useFlyTo'
import { useFollowCamera } from './stage/useFollowCamera'
import { usePageCamera } from './stage/usePageCamera'
import { usePageCover } from './stage/usePageCover'
import { sendCursor, useSharedCamera } from './stage/useSharedCamera'
import { useSpacePan } from './stage/useSpacePan'
import { useStageCursor } from './stage/useStageCursor'
import { useStageFit } from './stage/useStageFit'
import { useStageGestures } from './stage/useStageGestures'
import { useStageLinks } from './stage/useStageLinks'
import { useStageMenu } from './stage/useStageMenu'
import { useToolKeys } from './stage/useToolKeys'
import { useWheelCamera } from './stage/useWheelCamera'
import { useZoomCommands } from './stage/useZoomCommands'
import { ContextMenuArea } from './ui/context-menu'
import { ZoomControls } from './ZoomControls'

/* Cancelling pointerdown prevents native blur. Commit any focused field before changing the selection. */
function leaveOutsideField(e: React.PointerEvent<HTMLElement>) {
  const field = document.activeElement
  if (e.button !== 0 || !e.isPrimary || !(field instanceof HTMLElement)) return
  const leavingSection = field.closest('[data-section-controls]') && !field.contains(e.target as Node)
  if (!e.currentTarget.contains(field) || leavingSection) field.blur()
}

/** The stage's own paint when the page has a color. */
function paperStyle(paper: Paper): CSSProperties {
  return paper.background ? { background: paper.background } : {}
}

export function Stage({
  onAddFrame,
  insets = NO_INSETS,
  bounds,
  docked = false,
  panelShortcuts,
  hideTools = false,
}: {
  onAddFrame: () => void
  insets?: StageInsets
  /** where the stage sits inside the page when it is not the whole of it:
   *  docked panels leave it the gap between their columns */
  bounds?: StageInsets
  /** the panels are docked, so the tool rail is a full-height column too */
  docked?: boolean
  /** The collapsed panel's three shortcuts share the desktop tool column. */
  panelShortcuts?: React.ReactNode
  hideTools?: boolean
}) {
  const ref = useRef<HTMLDivElement>(null)
  /* the page's frames are read by FrameStack, which draws them: a drag
     redraws the frames, not the Stage */
  const canvasId = useStore((s) => s.canvas?.id)
  /* the page's frames are on their way from the room: it is fitted once they are here */
  const pageLoading = usePageLoading()
  const activePageId = useStore((s) => s.activePageId)
  /* a page with a color of its own paints the stage */
  const paper = usePaper()
  const showCursors = useStore((s) => s.viewOptions.cursors)
  /* ⌘. — the tool pill and the zoom pill go with the rest of the chrome */
  const uiHidden = useStore((s) => s.uiHidden)
  /* ⇧R — phones have no room for rulers (nor a keyboard to ask for them) */
  const isPhone = useCanvasLayout() === 'phone'
  const showRulers = useStore((s) => s.rulers) && !uiHidden && !isPhone
  const readOnly = !roleAllows(useStore(roleOf), 'edit')
  const [threadLayer, setThreadLayer] = useState<HTMLDivElement | null>(null)
  const [popoverLayer, setPopoverLayer] = useState<HTMLDivElement | null>(null)

  const { insetsRef, fitView, fitFrame, fitFrames, fit, fitSelection } = useStageFit(ref, insets)
  const drawing = useCanvasDrawing(ref)
  const { panning, marquee, composeAt, dismissCompose, onPointerDown, toWorld } = useStageGestures(
    ref,
    insetsRef,
    MIN_ZOOM,
  )
  const { worldRef, parkRef, pixelGridRef, zoomLabelRef, labelLayer, bindLabelLayer, layoutZoom, framesDrawn } =
    useCameraPaint(ref, canvasId)
  useSharedCamera(ref)
  const { cameraPageRef, savedCamera } = usePageCamera(ref, canvasId)
  useCameraHover(ref)
  useHoldAnimationsWhileZooming()
  useFollowCamera(ref, fitView)
  useFlyTo(ref, fitView, cameraPageRef, insetsRef)
  const followFrameLink = useStageLinks(ref, {
    canvasId,
    pageLoading,
    fitFrame,
    fitFrames,
    cameraPageRef,
    savedCamera,
  })
  const covered = usePageCover(ref, pageLoading)
  useWheelCamera(ref)
  const { zoomIn, zoomOut, zoomTo } = useZoomCommands(ref, { fit, fitSelection })
  useSpacePan()
  useToolKeys(pageLoading)
  const cursor = useStageCursor(panning, drawing.penCursor)
  const onContextMenu = useStageMenu({ canvasId, readOnly, onAddFrame })

  function onPointerMove(e: React.PointerEvent) {
    drawing.onPointerMove(e)
    const { x, y } = toWorld(e.clientX, e.clientY)
    sendCursor(Math.round(x), Math.round(y))
  }

  return (
    <>
      {/* Keep parked documents outside the visible stage's zoom snapshot.
          One transparent pixel inside the viewport keeps their paint available. */}
      <div
        ref={parkRef}
        {...{ [DOOP_ATTR.park]: '' }}
        className="pointer-events-none absolute left-0 top-0 size-px overflow-clip opacity-0"
        style={{ zoom: layoutZoom }}
      />
      <ContextMenuArea>
        <div
          ref={ref}
          inert={covered}
          /* Clipboard handling uses this class to find the stage. */
          className={cn('stage zoom-settle absolute inset-0 touch-none overflow-clip', cursor.className)}
          style={{ ...bounds, ...paperStyle(paper), ...cursor.style }}
          onPointerDownCapture={(e) => {
            leaveOutsideField(e)
            drawing.onPointerDown(e)
          }}
          onDoubleClickCapture={drawing.onDoubleClick}
          onTouchStartCapture={drawing.onTouchStart}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onContextMenu={onContextMenu}
        >
          {/* the pixel grid over the bare paper. Each frame draws its own over
                its document (FrameView's PixelGrid), under its pins, threads and
                grips, so nothing the canvas puts over the frames is gridded;
                it never takes the pointer */}
          <div
            hidden
            data-pixel-grid="paper"
            className="pointer-events-none absolute left-0 top-0 h-[calc(100%+16px)] w-[calc(100%+16px)] origin-top-left will-change-transform"
            style={pixelGridLines(1)}
            ref={pixelGridRef}
          />
          {/* `world` is likewise a behaviour hook: pan hit-testing checks
            classList.contains('world') to tell background from frame */}
          <div className="world absolute left-0 top-0 origin-top-left data-rezoom:**:transition-none!" ref={worldRef}>
            <CommentThreadLayer.Provider value={threadLayer}>
              <FrameLabelLayer.Provider value={labelLayer}>
                <FramePopoverLayer.Provider value={popoverLayer}>
                  {!pageLoading && <CanvasSections key={activePageId} stage={ref} insets={insets} />}
                  <FrameStack layoutZoom={layoutZoom} onFollowLink={followFrameLink} onDrawn={framesDrawn} />
                </FramePopoverLayer.Provider>
              </FrameLabelLayer.Provider>
              <GhostFrames />
              <FlowOverlay />
              <GuideLines stage={ref} />
              <PrototypeOverlay />
              <PrototypeAnchorPreview />
              {clientIntegrations.map(({ id, StageOverlay }) => StageOverlay && <StageOverlay key={id} />)}
              <SnapGuides />
              <MeasureOverlay />
              <CanvasComments composeAt={composeAt} onComposeDone={dismissCompose} />
              {/* a frame's comment composer and text formatting bar, in world
                    coords (FramePopoverLayer): above the overlays before it, so a
                    prototype connector never runs across the field being typed in */}
              <div data-comment-ui className="pointer-events-none absolute top-0 left-0 z-[9]" ref={setPopoverLayer} />
              {showCursors && <Cursors />}
              {drawing.preview}
              {marquee && (
                <div
                  className="pointer-events-none absolute bg-brand/10 [box-shadow:inset_0_0_0_calc(1px/var(--zoom,1))_var(--brand)]"
                  style={{ left: marquee.x, top: marquee.y, width: marquee.width, height: marquee.height }}
                />
              )}
            </CommentThreadLayer.Provider>
          </div>
          {/* the selected frame's size badge, in screen px (FrameLabelLayer); after
                the world so no frame, however it stacks, covers it */}
          <div className="pointer-events-none absolute inset-0" ref={bindLabelLayer} />
          {/* an open comment thread, in screen px above the badges, so no
                badge covers it; CommentPin keeps it on its pin */}
          <div data-comment-ui className="pointer-events-none absolute inset-0" ref={setThreadLayer} />
          {covered && (
            <div data-page-cover className="pointer-events-none absolute inset-0 bg-canvas" style={paperStyle(paper)} />
          )}
          {showRulers && <Rulers stage={ref} />}
        </div>
      </ContextMenuArea>
      <FollowFrame />

      {covered && <StageLoading opening={!canvasId} area={bounds ?? insets} />}
      <StageToolRail
        drawing={drawing}
        pageLoading={pageLoading}
        docked={docked}
        hidden={uiHidden || hideTools}
        panelShortcuts={panelShortcuts}
      />
      <ZoomControls
        labelRef={zoomLabelRef}
        hidden={uiHidden || hideTools}
        onZoomIn={zoomIn}
        onZoomOut={zoomOut}
        onZoomTo={zoomTo}
        onFit={fit}
        onFitSelection={fitSelection}
      />
    </>
  )
}
