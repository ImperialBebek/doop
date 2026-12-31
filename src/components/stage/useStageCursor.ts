import { useEffect, useState, type CSSProperties } from 'react'
import { commentCursorStyle } from '../../lib/commentCursor'
import { useStore } from '../../lib/store'
import { isCreationTool } from '../../lib/tools'

const COMMENT_CURSOR = 'cursor-comment! [&_:not([data-comment-ui]_*)]:cursor-comment!'
/* the Zoom tool's magnifier, forced over the frames the same way */
const ZOOM_CURSOR = {
  in: 'cursor-zoom-in! [&_:not([data-comment-ui]_*)]:cursor-zoom-in!',
  out: 'cursor-zoom-out! [&_:not([data-comment-ui]_*)]:cursor-zoom-out!',
} as const
/* The Path tool's pen, forced over the frames the same way; the badge follows
   what a press would do (src/styles.css draws them) */
const PEN_CURSOR = {
  pen: 'cursor-pen! [&_:not([data-comment-ui]_*)]:cursor-pen!',
  'pen-close': 'cursor-pen-close! [&_:not([data-comment-ui]_*)]:cursor-pen-close!',
  'pen-anchor': 'cursor-pen-anchor! [&_:not([data-comment-ui]_*)]:cursor-pen-anchor!',
} as const

type PenCursor = keyof typeof PEN_CURSOR

/** What the pointer looks like over the canvas: the pan under way, else the tool. */
export function useStageCursor(
  panning: boolean,
  penCursor: PenCursor,
): { className: string; style: CSSProperties | null } {
  const panMode = useStore((s) => s.panMode)
  const tool = useStore((s) => s.tool)
  const zoomingOut = useAltHeld(tool === 'zoom')
  const style = tool === 'comment' ? commentCursorStyle() : null

  function className() {
    if (panning) return 'cursor-grabbing! [&_*]:cursor-grabbing!'
    if (panMode || tool === 'hand') return 'cursor-grab! [&_*]:cursor-grab!'
    if (tool === 'zoom') return ZOOM_CURSOR[zoomingOut ? 'out' : 'in']
    if (tool === 'comment') return COMMENT_CURSOR
    if (tool === 'text') return 'cursor-text! [&_:not([data-comment-ui]_*)]:cursor-text!'
    if (tool === 'path') return PEN_CURSOR[penCursor]
    if (isCreationTool(tool)) return 'cursor-crosshair! [&_:not([data-comment-ui]_*)]:cursor-crosshair!'
    return 'cursor-default'
  }
  return { className: className(), style }
}

/* ⌥ turns the Zoom tool's cursor into zoom-out, the way a click would go */
function useAltHeld(active: boolean) {
  const [held, setHeld] = useState(false)
  useEffect(() => {
    if (!active) return
    const sync = (e: KeyboardEvent) => setHeld(e.altKey)
    const reset = () => setHeld(false)
    window.addEventListener('keydown', sync)
    window.addEventListener('keyup', sync)
    window.addEventListener('blur', reset)
    return () => {
      window.removeEventListener('keydown', sync)
      window.removeEventListener('keyup', sync)
      window.removeEventListener('blur', reset)
      reset()
    }
  }, [active])
  return held
}
