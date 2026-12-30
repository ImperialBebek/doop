import { useCallback, useEffect, useEffectEvent, useState } from 'react'
import type { Frame } from '../../../shared/types'
import type { FrameSession } from '../../lib/frameSession'
import { linkedLayers } from '../../lib/layerTargets'
import { loadPathEdit, type PathEditSource } from '../../lib/pathEditing'
import { canEditOpenCanvas, pickedIn, useStore } from '../../lib/store'
import { noteEditFailed } from '../../lib/tellEditFailed'
import { setOpenTextEdit, setTextEditor } from '../../lib/textToolTarget'
import type { Tool } from '../../lib/tools'
import type { useElementMove } from './useElementMove'
import { loadImageCrop, type ImageCropSource } from '../ImageCropEditor'
import type { useFrameSelection } from './useFrameSelection'
import { useSessionState } from './useFrameSession'

type Point = { x: number; y: number }

/** A vector or a picture open in its own editor. */
type ShapeEdit = { path: PathEditSource; crop?: undefined } | { crop: ImageCropSource; path?: undefined }

interface EditOptions {
  frame: Frame
  session: FrameSession
  iframeRef: React.RefObject<HTMLIFrameElement | null>
  selected: boolean
  /** the canvas is not this person's to edit */
  viewOnly: boolean
  /** nor is the frame while its HTML is read again: no edit begins then, and the open one goes on */
  readOnly: boolean
  tool: Tool
  streaming: boolean
  selection: ReturnType<typeof useFrameSelection>
  elementMove: Pick<ReturnType<typeof useElementMove>, 'press'>
  clearHover: () => void
}

/** What a double-click, the Text tool or a command opens in the frame: its text, or a vector's or picture's editor. */
export function useFrameEditing({
  frame,
  session,
  iframeRef,
  selected,
  viewOnly,
  readOnly,
  tool,
  streaming,
  selection,
  elementMove,
  clearHover,
}: EditOptions) {
  const { clickAt, dismiss, dropPick } = selection
  const editing = useSessionState(session, (s) => s.editing)
  /* a script in the document it shows, a component's framework script included */
  const scripted = useSessionState(session, (s) => s.shown?.scripted ?? true)
  const editable = !!frame.html && !streaming && !frame.locked && !readOnly
  const canEdit = editable && !scripted
  const [shape, setShape] = useState<ShapeEdit | null>(null)
  const closeShape = useCallback(() => setShape(null), [])

  /* The frame gives several answers before one of these editors opens. They count while this is the last one asked for,
     in the document it was asked for in (a turn to open something ends with the next document), and the frame stays
     selected. */
  function standing(turn: AbortSignal) {
    const { tool, selectedIds } = useStore.getState()
    return !turn.aborted && tool === 'select' && selectedIds.includes(frame.id)
  }
  /** The frame's HTML now, if it is still open to edits. */
  function editableHtml() {
    const s = useStore.getState()
    const live = s.canvas?.frames.find((f) => f.id === frame.id)
    const isOpen = canEditOpenCanvas(s) && !s.pendingFrames[frame.id] && !live?.locked && !live?.hidden
    return isOpen ? live?.html : undefined
  }

  function openShape(next: ShapeEdit) {
    /* its editor goes on from the HTML it was read from */
    if (editableHtml() !== frame.html || linkedLayers(frame, [(next.path ?? next.crop).selector])) return
    dropPick()
    clearHover()
    setShape(next)
  }

  /** Go one level into the picked group under a point: the layers picked as the double-click found them. */
  async function enterGroup(at: Point, picked: string[]): Promise<boolean> {
    if (!picked.length) return false
    const hit = (await session.ask('doop:enter-group', { ...at, selected: picked }))?.hit
    if (!hit) return false
    session.note(hit)
    useStore.getState().pickElement({ frameId: frame.id, selector: hit.selector })
    return true
  }

  async function enterElementEdit(where: Point | { selector: string }) {
    if (!editable || editing || shape || useStore.getState().tool !== 'select') return
    const press = elementMove.press()
    const picked = pickedIn(frame.id)
    /* a frame just made may still be loading */
    if (!(await session.show())) return
    const turn = session.turn('open')
    /* a double-click on a picked group goes into it, as in a design tool */
    if ('x' in where && (await enterGroup(where, picked))) return
    /* The frame can answer before the second press has selected it, and selecting it later on its own must not revive a
       double-click that was cancelled. */
    if (!selected && press && !(await press.selectionHandled)) return
    const path = await loadPathEdit(frame, where)
    if (!standing(turn)) return
    if (path) return openShape({ path })
    const crop = await loadImageCrop(frame, where)
    if (!standing(turn)) return
    if (crop) openShape({ crop })
    else if (canEdit) await enterEdit(turn, 'x' in where ? where : undefined)
    /* nothing opens and nothing says why, whatever is under the pointer */
    else if (session.state.getState().shown?.scripted)
      noteEditFailed('Text not opened: its frame has a script', { frameId: frame.id })
  }

  const cropRequest = useStore((s) => (s.cropRequest?.frameId === frame.id ? s.cropRequest : null))
  const openImageCrop = useEffectEvent(async (selector: string) => {
    if (!editable || shape) return
    session.endEdit()
    const turn = session.turn('open')
    useStore.getState().select(frame.id)
    const crop = await loadImageCrop(frame, { selector })
    if (crop && standing(turn)) openShape({ crop })
  })
  useEffect(() => {
    if (!cropRequest) return
    const s = useStore.getState()
    s.clearCropRequest()
    if (s.tool !== 'select') s.setTool('select')
    // oxlint-disable-next-line react/set-state-in-effect -- the crop opens once the frame has answered
    void openImageCrop(cropRequest.selector)
  }, [cropRequest])

  /* ---- inline text editing ---- */

  /** Edit the frame's text: at a point, the text under it, all of it selected or (`caret`) from where it was clicked. */
  async function enterEdit(turn: AbortSignal, at?: Point, caret = false) {
    /* A text without an id is known by where it stands, so the document shown has to be the frame as it is now. A newer
       one is posted here and ends the turn. */
    if (!(await session.show()) || turn.aborted) return
    if (editableHtml() === undefined)
      return noteEditFailed('Text not opened: its frame is loading, locked or hidden', { frameId: frame.id })
    useStore.getState().select(frame.id)
    clearHover()
    /* A fast double-click can precede the single click's answer. Ask for its element now, so the properties panel opens
       in that case too. */
    if (at) void clickAt(at, 'pick', 0)
    else dismiss()
    /* The keyboard goes to the frame's document, so the next keys type into the text rather than reach the canvas's
       shortcuts (T, R, …). The double-click landed on the shield, out here: the sandboxed document had no click of its
       own, and without one the browser does not reliably let its own focus() on the text take the page's keyboard. The
       page can hand it over. */
    iframeRef.current?.focus({ preventScroll: true })
    session.startEdit(at, { caret, protectInstances: !!useStore.getState().canvas?.propertyWriter })
  }

  useEffect(() => {
    if (tool !== 'text' || !canEdit) return
    setTextEditor(frame.id, (at) => void enterEdit(session.turn('open'), at, true))
    return () => setTextEditor(frame.id, null)
  })

  /* Hand and Comment put the shield back over the document, and a comment click has to ask the frame, which an open edit
     blocks. A frame let go of, or locked by someone meanwhile, takes no more typing either: what was typed is saved. */
  const mayType = selected && (tool === 'select' || tool === 'text') && !frame.locked && !viewOnly
  useEffect(() => {
    if (editing && !mayType) session.endEdit()
  }, [session, editing, mayType])

  useEffect(() => {
    if (!editing) return
    const iframe = iframeRef.current
    setOpenTextEdit(frame.id, session.endEdit)
    return () => {
      setOpenTextEdit(frame.id, null)
      /* However the edit ended, the keyboard comes back from the frame's document: the canvas's own shortcuts (⌫ on the
         still picked element, a tool letter) listen on this window. */
      if (iframe && document.activeElement === iframe) iframe.blur()
      if (useStore.getState().tool === 'text') useStore.getState().setTool('select')
    }
  }, [editing, session, frame.id, iframeRef])

  return {
    editing,
    canEdit,
    shape,
    closeShape,
    enterGroup,
    enterElementEdit,
  }
}
