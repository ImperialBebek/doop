import { partSelection } from '../../lib/partStyles'
import { linkedLayers } from '../../lib/layerTargets'
import type { FrameLayerProps } from './frameLayerProps'
import type { ReactNode } from 'react'
import type { Frame } from '../../../shared/types'
import { ImageCropEditor } from '../ImageCropEditor'
import { PathEditor } from '../PathEditor'
import { cn } from '@/lib/utils'
import type { HoverHit } from '../../frame-runtime/hit'
import { ElementResizeHandles } from '../ElementResizeHandles'
import { selectionBox } from '../../lib/elementRotate'
import type { FrameSession } from '../../lib/frameSession'
import { FrameResizeHandles } from '../FrameResizeHandles'
import { FrameLandingOutlines } from '../LandingDrawings'
import { PrintGuides } from './PrintGuides'
import type { useFrameEditing } from './useFrameEditing'
import type { useFrameSelection } from './useFrameSelection'
import { useSessionState } from './useFrameSession'
import type { useElementMove } from './useElementMove'

/* a selected frame's outline, grips and popovers paint above every frame on
   the page (whose z-indexes are their ranks in the paint order), so a layer
   in front never covers the selection being worked on */
export const SELECTION_CHROME_Z = 1_000_000

/* a one-pixel hairline, the way Paper outlines a selection */
const OUTLINE = 'pointer-events-none absolute z-[3] shadow-[inset_0_0_0_calc(1px/var(--zoom,1))_#3c82f6]'

interface OverlayProps extends FrameLayerProps {
  session: FrameSession
  selection: ReturnType<typeof useFrameSelection>
  edit: ReturnType<typeof useFrameEditing>
  elementMove: Pick<ReturnType<typeof useElementMove>, 'moving' | 'preview'>
  lifted: boolean
  readOnly: boolean
  flash?: { color: string }
  frameCommentHover: boolean
  hover: HoverHit | null
  linkHovered: boolean
  resizing: boolean
  onResizing: (value: boolean) => void
  children: ReactNode
}

export function FrameOverlays({
  frame,
  session,
  selection,
  edit,
  drag,
  elementMove,
  startDrag,
  tool,
  lifted,
  selected,
  readOnly,
  editing,
  streaming,
  flash,
  frameCommentHover,
  hover,
  linkHovered,
  resizing,
  onResizing,
  children,
}: OverlayProps) {
  const { shellSel, picked, primary, shellPicked, shellLocked } = selection
  const { shape, closeShape } = edit
  const { dragging, shapeMoving, startRotate } = drag
  const showElements = !editing && !shape && !dragging && !elementMove.moving
  /* the hover outline is for what the pointer could pick: an element already
     picked wears its selection hairline, and the hover's blue wash on top of
     it would tint a picked root wrapper's whole frame. A standalone element's
     shape is its shell's selection, so a selected shell hides it too. */
  const hoverOnSelected = !!hover && selected && (picked.includes(hover.selector) || hover.selector === shellSel)
  /* a standalone element's shape is hovered as its shell: a cropped image's
     picture reaches past the shell, and its own box would outline what is
     cut away instead of what shows */
  const hoverRect =
    hover && hover.selector === shellSel ? { x: 0, y: 0, width: frame.width, height: frame.height } : hover?.rect

  return (
    <div
      data-frame-chrome=""
      className="pointer-events-none absolute inset-0"
      style={{ zIndex: lifted ? SELECTION_CHROME_Z : undefined }}
    >
      <PrintGuides width={frame.width} height={frame.height} />
      {/* the frame's selection ring (not over an agent's stream, which has
              its own): two screen pixels straddling its edge, so on the pixel
              grid it runs down the middle of the edge's line */}
      {/* a picked element inside the frame is the selection: the frame
              keeps no ring of its own then, as its grips go too */}
      {selected && (!primary || shellPicked) && !shape && !streaming && !shapeMoving && (
        <div
          data-frame-selection=""
          className="pointer-events-none absolute inset-0 outline-solid outline-brand"
          style={{ outlineWidth: 'calc(2px / var(--zoom, 1))', outlineOffset: 'calc(-1px / var(--zoom, 1))' }}
        />
      )}
      {/* the element's hover and selection furniture: outlines, grips and
              the size badge sit outside the surface, whose overflow clips the
              document to the frame, so a layer wider or taller than its frame
              is outlined in full while its content stays clipped. The layer
              covers the surface, where the document starts, so a rect in
              design px lands on the element it measures */}
      <div data-element-furniture="" className="pointer-events-none absolute inset-0">
        {frameCommentHover && (
          <div
            data-frame-comment-hover=""
            className="pointer-events-none absolute inset-0 z-[4] bg-[rgba(60,130,246,0.06)] shadow-[inset_0_0_0_calc(1px/var(--zoom,1))_#3c82f6]"
          />
        )}
        {/* above the selection outline (z-[3]), or that outline covers the
              hovered element's tag */}
        {/* a followable link under the held chord: the link's own box in
                brand, in place of the layer hover, so it reads as a link */}
        {linkHovered && hover?.linkRect && (
          <div
            data-link-outline=""
            className="pointer-events-none absolute z-[4] rounded-mark bg-[color-mix(in_srgb,var(--brand)_8%,transparent)] shadow-[0_0_0_calc(1.5px/var(--zoom,1))_var(--brand)]"
            style={{
              left: hover.linkRect.x,
              top: hover.linkRect.y,
              width: hover.linkRect.width,
              height: hover.linkRect.height,
            }}
          />
        )}
        {/* Isolate the hover from the floating controls, then keep the solid
            tint separate from the outline and tag that change with zoom. */}
        {hover && hoverRect && !linkHovered && !hoverOnSelected && showElements && !resizing && (
          <div className="absolute inset-0 z-[4] will-change-transform">
            {/* the wash stays inside the frame: a root element taller or
                    wider than its frame (a page whose content runs past the
                    artboard) would otherwise tint the canvas around it, which
                    reads as the whole canvas being selected. The hairline and
                    tag below stay unclipped like the selection outline */}
            <div className="absolute inset-0 overflow-hidden">
              <div
                data-hover-wash=""
                className="absolute bg-[rgba(60,130,246,0.06)] will-change-transform"
                style={{
                  left: hoverRect.x,
                  top: hoverRect.y,
                  width: hoverRect.width,
                  height: hoverRect.height,
                }}
              />
            </div>
            <div
              data-hover-outline=""
              className="absolute shadow-[inset_0_0_0_calc(1px/var(--zoom,1))_#3c82f6]"
              style={{
                left: hoverRect.x,
                top: hoverRect.y,
                width: hoverRect.width,
                height: hoverRect.height,
              }}
            >
              <span
                className={cn(
                  'absolute top-0 left-0 whitespace-nowrap px-1.5 py-[3px] text-micro/none font-semibold text-white [font-family:ui-monospace,monospace]',
                  hoverRect.y < 18
                    ? 'origin-top-left rounded-br-tag [transform:translateY(0)_scale(min(calc(1/var(--zoom,1)),2.4))]'
                    : 'origin-bottom-left rounded-tag rounded-bl-none [transform:translateY(-100%)_scale(min(calc(1/var(--zoom,1)),2.4))]',
                )}
                /* the element selection's blue, which no token carries */
                style={{ backgroundColor: '#3c82f6' }}
              >
                {hover.tag}
              </span>
            </div>
          </div>
        )}
        <FrameLandingOutlines frameId={frame.id} className={OUTLINE} />
        <PickedElements
          frame={frame}
          session={session}
          picked={selected && showElements ? picked : NONE}
          shellSel={shellSel}
          editing={editing}
          resizable={tool === 'select' && !frame.locked && !readOnly}
          onResizing={onResizing}
        />
      </div>
      {/* someone else just changed this frame: their highlight, the remote
              editor's outline in their color, fading out. Outside the body,
              whose overflow would clip an outline. */}
      {flash && (
        <div
          /* the selection ring's own geometry, in the editor's color */
          className="pointer-events-none absolute inset-0 outline-solid outline-[var(--editing-color)] animate-[fade-out_1.2s_ease-out_forwards]"
          style={
            {
              '--editing-color': flash.color,
              outlineWidth: 'calc(2px / var(--zoom, 1))',
              outlineOffset: 'calc(-1px / var(--zoom, 1))',
            } as React.CSSProperties
          }
        />
      )}

      {children}
      {/* the frame's grips: only with Select, and never over a picked
              element's own grips, which sit under this layer */}
      {selected &&
        tool === 'select' &&
        (!primary || shellPicked) &&
        !elementMove.moving &&
        !shapeMoving &&
        !frame.locked &&
        !shellLocked &&
        !readOnly &&
        !shape &&
        !editing && (
          <FrameResizeHandles
            rotation={frame.rotation ?? 0}
            onStart={(e, handle) => startDrag(e, handle)}
            onRotateStart={startRotate}
          />
        )}
      {elementMove.preview}
      {shape?.path && <PathEditor frame={frame} session={session} initial={shape.path} onClose={closeShape} />}
      {shape?.crop && <ImageCropEditor frame={frame} initial={shape.crop} onClose={closeShape} />}
    </div>
  )
}

const NONE: string[] = []

interface PickedElementsProps {
  frame: Frame
  session: FrameSession
  picked: string[]
  shellSel: string | null
  editing: boolean
  resizable: boolean
  onResizing: (value: boolean) => void
}

/** The outlines of the picked elements, where the session measured them last, and the grips of one picked alone. Its
 *  own component, as a resize measures its element on every move. */
function PickedElements({ frame, session, picked, shellSel, editing, resizable, onResizing }: PickedElementsProps) {
  const boxes = useSessionState(session, (s) => s.boxes)
  /* the text being edited wears the same hairline, grips aside: one look for a selected element, in or out of a text
     edit */
  const active = useSessionState(session, (s) => s.active)
  const edited = editing && active !== null ? boxes[active] : null
  const primary = picked.at(-1)
  const box = primary === undefined || primary === shellSel ? null : boxes[primary]
  /* where a drag can change the box, and never on a locked layer; nor on a multi-element pick, where a drag would size
     only one */
  const grips =
    resizable &&
    picked.length === 1 &&
    !!box?.sizable &&
    !box.locked &&
    (!linkedLayers(frame, picked) || !!partSelection(frame, picked))
  return (
    <>
      {/* on the element's own box, turned with it */}
      {box && <div data-element-outline="" className={OUTLINE} style={selectionBox(box.rect, box.rotation, box.box)} />}
      {edited && <div data-editing-outline="" className={OUTLINE} style={selectionBox(edited.rect)} />}
      {picked.slice(0, -1).map((selector) => {
        const other = boxes[selector]
        return (
          other && <div key={selector} data-picked-element="" className={OUTLINE} style={selectionBox(other.rect)} />
        )
      })}
      {grips && primary !== undefined && (
        <ElementResizeHandles
          key={primary}
          frame={frame}
          selector={primary}
          geometry={box}
          onGeometry={(geometry) => session.note({ ...box, ...geometry, selector: primary })}
          onResizing={onResizing}
        />
      )}
    </>
  )
}
