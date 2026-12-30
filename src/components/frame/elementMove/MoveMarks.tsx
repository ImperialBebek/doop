import { useMemo, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useCamera } from '../../../lib/camera'
import type { DrawingRect } from '../../../lib/drawingMove'
import { composeFrame } from '../../../lib/frameCompose'
import { useT } from '../../../lib/i18n'
import { counterZoom, FRAME_DOCUMENTS_TAKE_ZOOM_AS_DENSITY, layoutZoomFor, MAX_ZOOM } from '../../../lib/layoutZoom'
import type { MoveMarksShown } from './useMoveMarks'

/** What a drag of an element shows over the canvas: where it would land, its floating copy, and the originals ⌥ keeps. */
export function MoveMarks({ shown, layoutZoom }: { shown: MoveMarksShown; layoutZoom: number }) {
  const t = useT()
  const { preview, copies, drop } = shown
  /* a document of its own: the canvas's token values and component styles go in */
  const previewHtml = preview?.html
  const previewDocument = useMemo(() => (previewHtml ? composeFrame(previewHtml) : ''), [previewHtml])

  return (
    <>
      {drop &&
        createPortal(
          <div
            className="pointer-events-none absolute inset-0 z-40"
            style={{ left: drop.corner.x, top: drop.corner.y }}
          >
            {drop.at.reparent && (
              <div
                data-element-drop-target
                className="absolute bg-brand/10 [box-shadow:0_0_0_calc(1px/var(--zoom,1))_var(--brand)]"
                style={boxStyle(drop.at.container)}
              />
            )}
            {drop.at.line && (
              <div
                data-element-drop-indicator
                className="absolute bg-brand"
                style={{
                  left: drop.at.line.x,
                  top: drop.at.line.y,
                  width: drop.at.line.width || 'calc(2px / var(--zoom, 1))',
                  height: drop.at.line.height || 'calc(2px / var(--zoom, 1))',
                }}
              />
            )}
          </div>,
          drop.world,
        )}
      {preview &&
        createPortal(
          <div className="pointer-events-none absolute inset-0 z-40">
            {preview.target && (
              <div
                data-drawing-drop-target={preview.target.id}
                className="absolute bg-brand/10 [box-shadow:0_0_0_calc(2px/var(--zoom,1))_var(--brand)]"
                style={boxStyle(preview.target)}
              />
            )}
            <Box rect={preview.rect}>
              <CopyDocument
                title={t('stage.movingDrawing')}
                document={previewDocument}
                size={preview.rect}
                layoutZoom={layoutZoom}
                onLoad={() => preview.by.hideOriginal(preview.selector)}
              />
            </Box>
          </div>,
          preview.world,
        )}
      {copies &&
        createPortal(
          <div className="pointer-events-none absolute inset-0 z-30">
            {copies.items.map((item, i) => (
              <Box key={i} rect={item.rect}>
                <CopyDocument
                  title={t('stage.copyOrigin')}
                  document={item.document}
                  size={item.rect}
                  layoutZoom={layoutZoom}
                />
              </Box>
            ))}
          </div>,
          copies.world,
        )}
    </>
  )
}

const boxStyle = ({ x, y, width, height }: DrawingRect) => ({ left: x, top: y, width, height })

function Box({ rect, children }: { rect: DrawingRect; children: ReactNode }) {
  return (
    <div className="absolute" style={boxStyle(rect)}>
      {children}
    </div>
  )
}

/* Drag copies are short-lived iframes outside the frame's surface.
   Match the visible frames' density from their first paint. */
function copyZoom(layoutZoom: number) {
  if (!FRAME_DOCUMENTS_TAKE_ZOOM_AS_DENSITY) return { zoom: counterZoom(layoutZoom), transform: `scale(${layoutZoom})` }
  const zoom = layoutZoomFor(useCamera.getState().viewport.zoom, MAX_ZOOM)
  return { zoom, transform: `scale(${1 / zoom})` }
}

function CopyDocument({
  title,
  document,
  size,
  layoutZoom,
  onLoad,
}: {
  title: string
  document: string
  size: { width: number; height: number }
  layoutZoom: number
  onLoad?: () => void
}) {
  return (
    <iframe
      title={title}
      sandbox=""
      srcDoc={document}
      onLoad={onLoad}
      className="block border-0 bg-transparent"
      style={{ width: size.width, height: size.height, ...copyZoom(layoutZoom), transformOrigin: '0 0' }}
    />
  )
}
