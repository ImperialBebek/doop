import { isWebCapture, pasteWebCapture } from '../lib/webCapture'
import { useEffect } from 'react'
import { canEditOpenCanvas, pickedSelectors, useStore } from '../lib/store'
import { noteEditFailed } from '../lib/tellEditFailed'
import { isMenuTarget, isTypingTarget } from '../lib/keys'
import {
  copyFrames,
  fileImportError,
  hasFrameClip,
  hasIncoming,
  pasteFilesCentered,
  splitIncoming,
  svgMarkupOf,
} from '../lib/frameClipboard'
import { deleteSelection } from '../lib/layerEdits'
import { linkedLayers } from '../lib/layerTargets'
import {
  writePickedClipboard,
  hasElementClip,
  pasteFrameClip,
  pasteLayer,
  pasteLayersOnCanvas,
} from '../lib/elementClipboard'
import { isCanvasClipboard, pendingCanvasCopy, writeCanvasClipboard } from '../lib/canvasClipboard'
import { t as translate } from '../lib/i18n'

export function useCanvasClipboard(canvasId: string, setToast: (message: string | null) => void) {
  /* Native copy/cut/paste events let us write the selection's token and read
     clipboard images without asking for clipboard-read permission. */
  useEffect(() => {
    let active = true
    // Only the paste waiting on a cut may follow that cut's own edit to its frame.
    const cutEdits = new WeakMap<Promise<boolean>, { frameId: string; before: string; after: string }>()
    /* the picked elements, else the selected frames, onto the clipboard;
       false when there is nothing of the canvas's to take (text selected on
       the page, a field focused, nothing selected) */
    function writeSelection(e: ClipboardEvent, onWritten?: () => void): boolean {
      if (isTypingTarget(e.target) || isMenuTarget(e.target) || window.getSelection()?.toString() || !e.clipboardData)
        return false
      const state = useStore.getState()
      const picked = state.selectedElement
      const frame = state.canvas?.frames.find((f) => f.id === picked?.frameId)
      if (picked && frame) {
        const selectors = pickedSelectors(state)
        return writePickedClipboard(
          frame,
          selectors,
          e.clipboardData,
          onWritten &&
            ((token) => {
              const live = useStore.getState()
              if (
                active &&
                live.canvas?.frames.find((f) => f.id === frame.id)?.html === frame.html &&
                live.selectedElement?.frameId === frame.id &&
                JSON.stringify(pickedSelectors(live)) === JSON.stringify(selectors)
              ) {
                onWritten()
                const after = useStore.getState().canvas?.frames.find((f) => f.id === frame.id)?.html
                const pending = pendingCanvasCopy(token)
                if (pending && after !== undefined && after !== frame.html)
                  cutEdits.set(pending, { frameId: frame.id, before: frame.html, after })
              }
            }),
        )
      }
      if (picked) return false
      const frames = state.canvas?.frames.filter((f) => state.selectedIds.includes(f.id)) ?? []
      return !!frames.length && writeCanvasClipboard(() => copyFrames(frames), e.clipboardData, onWritten)
    }
    function onCopy(e: ClipboardEvent) {
      if (writeSelection(e)) e.preventDefault()
    }
    /* ⌘X: copy, then remove what ⌫ would. Locked frames and layers stay put,
       as they do on ⌫, so cutting one only copies it; a reader's cut copies. */
    function onCut(e: ClipboardEvent) {
      const remove = canEditOpenCanvas(useStore.getState()) ? () => void deleteSelection() : undefined
      if (writeSelection(e, remove)) e.preventDefault()
    }
    function onPaste(e: ClipboardEvent) {
      if (isTypingTarget(e.target) || isMenuTarget(e.target)) return
      /* every paste lands a frame or a layer */
      if (!canEditOpenCanvas(useStore.getState())) return
      const captureText = e.clipboardData?.getData('text/plain') ?? ''
      if (isWebCapture(captureText)) {
        e.preventDefault()
        void pasteWebCapture(canvasId, captureText).catch((error: unknown) => {
          setToast(error instanceof Error && error.message ? error.message : translate('canvas.errWebsiteImportFailed'))
          noteEditFailed('Couldn’t paste the web capture', { error, canvasId, shown: true })
          window.setTimeout(() => setToast(null), 4000)
        })
        return
      }
      /* bitmaps land as pictures, SVGs as editable shapes and PDFs as pages, in one row */
      const incoming = splitIncoming([...(e.clipboardData?.files ?? [])], svgMarkupOf(e.clipboardData))
      if (hasIncoming(incoming)) {
        e.preventDefault()
        pasteFilesCentered(canvasId, incoming).catch((err: unknown) => {
          setToast(translate('canvas.pasteImageFailed', { error: fileImportError(err) }))
          noteEditFailed('Couldn’t paste the files', { error: err, canvasId, shown: true })
          window.setTimeout(() => setToast(null), 4000)
        })
      } else {
        const pending = pendingCanvasCopy(captureText)
        if (!pending && !isCanvasClipboard(e.clipboardData)) return
        e.preventDefault()
        const state = useStore.getState()
        const picked = state.selectedElement
        const frame = state.canvas?.frames.find((f) => f.id === (picked?.frameId ?? state.selectedId))
        const paste = () => {
          const live = useStore.getState()
          if (!active || live.canvas?.id !== canvasId || !canEditOpenCanvas(live)) return
          if (live.activePageId !== state.activePageId) return
          if (frame && picked && linkedLayers(frame, pickedSelectors(state)) === 'internal') return
          if (hasElementClip()) {
            if (!frame) {
              pasteLayersOnCanvas(canvasId)
              return
            }
            const dest = live.canvas.frames.find((f) => f.id === frame.id)
            const cutEdit = pending && cutEdits.get(pending)
            if (dest?.html === frame.html) pasteLayer(dest, picked?.selector ?? null)
            else if (
              dest &&
              cutEdit?.frameId === dest.id &&
              cutEdit.before === frame.html &&
              cutEdit.after === dest.html
            )
              pasteLayer(dest, null)
          } else if (hasFrameClip()) pasteFrameClip(canvasId, state.selectedIds.length === 1 ? frame : undefined)
        }
        if (pending)
          void pending.then((ok) => {
            if (ok) paste()
          })
        else paste()
      }
    }
    window.addEventListener('copy', onCopy)
    window.addEventListener('cut', onCut)
    window.addEventListener('paste', onPaste)
    return () => {
      active = false
      window.removeEventListener('copy', onCopy)
      window.removeEventListener('cut', onCut)
      window.removeEventListener('paste', onPaste)
    }
  }, [canvasId, setToast])
}
