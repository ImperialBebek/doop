import { memo, useEffect, useRef, useState } from 'react'
import type { Frame } from '../../shared/types'
import { canEditOpenCanvas, useStore } from '../lib/store'
import { isCanvasElement } from '../lib/drawing'
import { cn } from '../lib/utils'
import { useElementMove } from './frame/useElementMove'
import { useFrameEditors } from './frame/useFrameEditors'
import { useFrameSession } from './frame/useFrameSession'
import { DUP_CURSOR } from './frame/frameDuplicate'
import { useFrameDrag } from './frame/useFrameDrag'
import { framePress } from './frame/framePress'
import { FrameOverlays, SELECTION_CHROME_Z } from './frame/FrameOverlays'
import { FrameSurface } from './frame/FrameSurface'
import { FrameSizeBadge, FrameTitle } from './frame/FrameTitle'
import { FrameComments } from './frame/FrameComments'
import { useFrameHover } from './frame/useFrameHover'
import { useFrameSelection } from './frame/useFrameSelection'
import { useFrameEditing } from './frame/useFrameEditing'
import { useFrameMenu } from './frame/useFrameMenu'
import { useFrameLinks } from './frame/useFrameLinks'

export { FrameFailed, HiddenFrameView } from './frame/FrameFallbacks'

/* Counter-scaled overlays (labels, pins, popovers) get their scale from the
   `--zoom` CSS variable the Stage sets, so a viewport change never re-renders
   this component — memo holds as long as the frame and layout zoom are unchanged. */
export const FrameView = memo(function FrameView({
  frame,
  stack,
  layoutZoom,
  onFollowLink,
}: {
  frame: Frame
  /** its place in the page's paint order (the Stage's z-index), front highest */
  stack?: number
  layoutZoom: number
  onFollowLink?: (source: Frame, href: string) => void
}) {
  const surfaceRef = useRef<HTMLDivElement>(null)
  const selected = useStore((s) => s.selectedIds.includes(frame.id))
  const contextMenuOpen = useStore((s) => s.ctxMenu?.frameId === frame.id)
  /* space held: the shield stays up even in edit mode, so the press reaches
     the Stage and pans instead of vanishing into the editable iframe */
  const panMode = useStore((s) => s.panMode)
  const fileDragging = useStore((s) => s.fileDragging)
  /* the canvas tool: Hand lets presses fall through to the Stage, Comment
     turns a click on the surface into a comment on the element under it */
  const tool = useStore((s) => s.tool)
  /* a view or comment link: the frame can be selected and looked at, never
     moved, resized or edited — the server refuses those writes anyway */
  const viewOnly = useStore((s) => !canEditOpenCanvas(s))
  /* nor is anything begun on a frame whose HTML is on its way */
  const readOnly = useStore((s) => viewOnly || !!s.pendingFrames[frame.id])
  const flash = useStore((s) => s.flashes[frame.id])
  const stream = useStore((s) => s.streams[frame.id])
  const editors = useFrameEditors(frame.id)
  /* a grip on the selected element is being dragged: no hover outlines
     meanwhile, and the selection outline follows the element */
  const [resizing, setResizing] = useState(false)
  const remoteEditor = editors[0]

  /* The iframe loads a bootstrap once; HTML is posted in and DOM-morphed in
     place, so updates never white-flash the frame with a full reload. */
  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const runtime = useFrameSession({ frame, layoutZoom, iframeRef, surfaceRef })
  const { session } = runtime
  const elementMove = useElementMove(frame, session, layoutZoom)
  const openThread = useStore((s) => {
    const thread = s.openCommentThreadId && s.comments.find((c) => c.id === s.openCommentThreadId)
    return thread && thread.frameId === frame.id && !thread.parentId && !thread.resolvedAt ? thread.id : null
  })

  const selection = useFrameSelection({ frame, session, selected, openThread })
  const { primary, shellPicked, composer } = selection
  const drag = useFrameDrag({ frame, surfaceRef, selection, clearHover: () => clearHover() })
  const { dragging, shapeMoving, duping, dupKeyHeld } = drag
  const edit = useFrameEditing({
    frame,
    session,
    iframeRef,
    selected,
    viewOnly,
    readOnly,
    tool,
    streaming: !!stream,
    selection,
    elementMove,
    clearHover: () => clearHover(),
  })
  const { editing, shape } = edit
  const isWriting = editing || !!composer
  useEffect(() => {
    if (!isWriting) return
    useStore.setState({ writingIn: frame.id })
    return () => useStore.setState((s) => (s.writingIn === frame.id ? { writingIn: null } : s))
  }, [isWriting, frame.id])
  const inspection = useFrameHover({
    frame,
    session,
    text: tool === 'text',
    blocked:
      (tool === 'text' && !edit.canEdit) ||
      editing ||
      !!shape ||
      dragging ||
      elementMove.moving ||
      resizing ||
      !!frame.locked ||
      tool === 'hand' ||
      tool === 'zoom',
  })

  const { clearHover, hover, hitAt } = inspection
  const startDrag = framePress({
    frame,
    session,
    selection,
    edit,
    elementMove,
    clearHover,
    beginDrag: drag.beginDrag,
  })
  /* the Comment tool over the frame's name: the whole frame is outlined,
     as an element under the pointer is */
  const [nameHovered, setNameHovered] = useState(false)
  const frameCommentHover = nameHovered && tool === 'comment'
  /* a selected frame, or one with a comment thread open, takes its parts out
     of its own stacking context so its chrome (selection, an open thread) can
     paint above every frame on the page; a frame in front never covers it */
  const onTop = openThread !== null || !!shape?.crop
  const lifted = selected || onTop
  /* lifted, the frame's parts take its place in the stack one by one, so its
     chrome can rise above the whole page. A turned frame cannot do that: its
     wrapper's transform is a stacking context of its own whatever its
     z-index, so it keeps its place, and the whole frame rises while a thread
     or crop editor is open, since nothing in front may cover it */
  const wrapperZ = !lifted ? stack : !frame.rotation ? undefined : onTop ? SELECTION_CHROME_Z : stack

  const onContextMenu = useFrameMenu({
    frame,
    session,
    iframeRef,
    selected,
    editing,
    editingShape: !!shape,
    readOnly,
    selection,
  })
  const links = useFrameLinks({
    frame,
    session,
    onFollowLink,
    hover,
    hitAt,
    enabled: tool === 'select' && !editing && !panMode && !shape,
    moving: dragging || elementMove.moving || resizing,
  })

  const layerProps = { frame, drag, startDrag, tool, selected, editing, streaming: !!stream }
  const showPopover = selected && !contextMenuOpen && !elementMove.moving

  return (
    <div
      /* the Stage reads this: a press on a locked frame is a press on the canvas */
      data-frame-locked={frame.locked ? '' : undefined}
      /* switched off when more than a stage away (useParkedFrames) */
      data-frame-box=""
      data-frame-read-only={readOnly ? '' : undefined}
      className={cn(
        'group absolute',
        stream &&
          "before:pointer-events-none before:absolute before:-inset-[3px] before:border-2 before:border-dashed before:border-[var(--editing-color,var(--brand))] before:content-[''] before:animate-[stream-pulse_1.1s_ease-in-out_infinite]",
      )}
      style={
        {
          left: frame.x,
          top: frame.y,
          width: frame.width,
          height: frame.height,
          /* the whole frame turns about its centre: surface, name, grips */
          transform: frame.rotation ? `rotate(${frame.rotation}deg)` : undefined,
          zIndex: wrapperZ,
          '--editing-color': stream?.color ?? remoteEditor?.color ?? flash?.color,
        } as React.CSSProperties
      }
      onContextMenu={onContextMenu}
    >
      {selected &&
        !shapeMoving &&
        !editing &&
        !shape &&
        /* the badge's layer paints above the whole world, so it would sit
               on top of this frame's composer (an open thread is in a layer
               above the badges) */
        !composer &&
        (!primary || shellPicked) && <FrameSizeBadge frame={frame} />}
      {/* a standalone element wears no name on the canvas, as a shape in
              Figma does not; the Layers rail names it */}
      {!isCanvasElement(frame.html) && (
        <FrameTitle
          frame={frame}
          editors={editors}
          stream={stream}
          stack={lifted ? stack : undefined}
          cursor={duping || dupKeyHeld ? DUP_CURSOR : undefined}
          onPointerDown={(e) => startDrag(e, 'title')}
          onHover={setNameHovered}
        />
      )}

      <FrameSurface
        {...layerProps}
        layoutZoom={layoutZoom}
        stack={lifted ? stack : undefined}
        surfaceRef={surfaceRef}
        iframeRef={iframeRef}
        runtime={runtime}
        links={links}
        inspection={inspection}
        enterElementEdit={edit.enterElementEdit}
        panMode={panMode}
        fileDragging={fileDragging}
        moving={elementMove.moving}
        remoteEditor={!!remoteEditor}
      />
      {/* everything drawn over the frame rather than in it: selection ring,
              element outlines, grips, comments and the text formatting bar. While
              the frame is selected the layer stacks above every frame, so a
              layer in front of this one never hides what is being worked on */}
      <FrameOverlays
        {...layerProps}
        session={session}
        selection={selection}
        edit={edit}
        elementMove={elementMove}
        lifted={lifted}
        readOnly={readOnly}
        flash={flash}
        frameCommentHover={frameCommentHover}
        hover={hover}
        linkHovered={!!links.linkHovered}
        resizing={resizing}
        onResizing={(on) => {
          if (on) clearHover()
          setResizing(on)
        }}
      >
        <FrameComments
          frame={frame}
          session={session}
          openThread={openThread}
          composer={showPopover ? composer : null}
          editing={showPopover && editing}
          onComposed={selection.dropPick}
        />
      </FrameOverlays>
    </div>
  )
})
