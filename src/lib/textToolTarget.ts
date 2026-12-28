/* The Text tool over a text layer: the frame under the pointer outlines the
   text layer there (FrameView's hover), and a press on it edits that text
   instead of drawing a new one. The tool stays Text while the text is edited
   and goes back to Select when the edit ends. The press is the Stage's (it
   captures every press under a drawing tool, CanvasDrawing.tsx), so each
   frame that can open a text edit leaves word here, and the press asks the
   frame under it. */

import { useStore } from './store'
import { requestFrame } from './frameBridge'
import { clientToWorld, frameAtPoint } from './commentMove'
import { frameDesignPoint } from '../../shared/frameRotation'

type Point = { x: number; y: number }

/* every frame a text edit can open in, by id: a Text tool press asks the
   frame under it whether there is text there (the hover's outline may be
   from another spot, or there may be none yet, as on a first tap) */
const editors = new Map<string, (at: Point) => void>()

export function setTextEditor(frameId: string, edit: ((at: Point) => void) | null): void {
  if (edit) editors.set(frameId, edit)
  else editors.delete(frameId)
}

/* the text edit a frame has open, so a Text tool press outside it ends the
   edit rather than draw a new text beside it */
let openEdit: { frameId: string; end: () => void } | null = null

export function setOpenTextEdit(frameId: string, end: (() => void) | null): void {
  if (end) openEdit = { frameId, end }
  else if (openEdit?.frameId === frameId) openEdit = null
}

/** Ends the open text edit, if there is one: true when it did. */
export function endOpenTextEdit(): boolean {
  const current = openEdit
  if (!current) return false
  openEdit = null
  current.end()
  return true
}

/* how long a press waits on the frame before it draws after all */
const ASK_TIMEOUT_MS = 300

/** What a Text tool press at this screen point does instead of drawing: the
 *  edit of the text layer the frame under it finds there, or null where there
 *  is none, no frame that can edit, or no answer in time. */
export async function textEditUnder(clientX: number, clientY: number): Promise<(() => void) | null> {
  const s = useStore.getState()
  if (!s.canvas) return null
  const world = clientToWorld(clientX, clientY)
  const frame = frameAtPoint(s.canvas, s.activePageId ?? null, world)
  if (!frame || !editors.has(frame.id)) return null
  const at = frameDesignPoint(world, frame)
  const reply = await requestFrame(
    frame.id,
    'doop:hover',
    { ...at, selected: [], text: true },
    { timeout: ASK_TIMEOUT_MS },
  )
  /* the frame is looked up again when the edit runs: one locked, made
     read-only or gone since the press has taken its word back */
  return reply?.hit ? () => editors.get(frame.id)?.(at) : null
}
