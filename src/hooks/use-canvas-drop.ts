import { useEffect } from 'react'
import { canEditOpenCanvas, useStore } from '../lib/store'
import { noteEditFailed } from '../lib/tellEditFailed'
import { trackComponentInteraction } from '../lib/componentEvents'
import {
  COMPONENT_DRAG_TYPE,
  LIBRARY_COMPONENT_DRAG_TYPE,
  dropComponent,
  dropLibraryComponent,
  parseLibraryDrag,
} from '../lib/components'
import { dropFiles, fileImportError, hasIncoming, splitIncoming } from '../lib/frameClipboard'
import { t as translate } from '../lib/i18n'

export function useCanvasDrop(canvasId: string, setToast: (message: string | null) => void) {
  /* Image, SVG and PDF files dragged in from the desktop land as frames
     centered on the drop point. Every file drag is claimed, so a drop the
     canvas cannot take (a viewer, a spreadsheet) is refused instead of the browser opening the file in
     place of the canvas; a drop the composer already took is left to it.
     While a file is over the page every frame keeps its shield up, or a
     frame being edited would swallow the drop in its iframe. Enter and leave
     fire for every element crossed, so a count tells when the drag is gone. */
  useEffect(() => {
    /* files from outside, or a component card from the Components panel; both
       need the frames' shields up so the drop reaches the window */
    const carriesComponent = (e: DragEvent) =>
      [COMPONENT_DRAG_TYPE, LIBRARY_COMPONENT_DRAG_TYPE].some((type) => e.dataTransfer?.types.includes(type))
    const carriesFiles = (e: DragEvent) => (e.dataTransfer?.types.includes('Files') ?? false) || carriesComponent(e)
    let depth = 0
    const setDragging = useStore.getState().setFileDragging
    function onDragEnter(e: DragEvent) {
      if (!carriesFiles(e)) return
      depth += 1
      setDragging(true)
    }
    function onDragLeave(e: DragEvent) {
      if (!carriesFiles(e)) return
      depth = Math.max(0, depth - 1)
      if (!depth) setDragging(false)
    }
    function endDrag() {
      depth = 0
      setDragging(false)
    }
    function onDragOver(e: DragEvent) {
      if (!carriesFiles(e) || e.defaultPrevented) return
      e.preventDefault()
      if (e.dataTransfer) e.dataTransfer.dropEffect = canEditOpenCanvas(useStore.getState()) ? 'copy' : 'none'
    }
    function onDrop(e: DragEvent) {
      endDrag()
      if (!carriesFiles(e) || e.defaultPrevented) return
      e.preventDefault()
      if (!canEditOpenCanvas(useStore.getState())) return
      const componentId = e.dataTransfer?.getData(COMPONENT_DRAG_TYPE)
      if (componentId) {
        trackComponentInteraction('insert_instance')
        void dropComponent(componentId, { x: e.clientX, y: e.clientY })
        return
      }
      /* a library's card: this canvas takes the component up on the drop, then places it */
      const libraryData = e.dataTransfer?.getData(LIBRARY_COMPONENT_DRAG_TYPE)
      if (libraryData) {
        const drag = parseLibraryDrag(libraryData)
        if (!drag) return
        trackComponentInteraction('insert_instance')
        void dropLibraryComponent(drag, { x: e.clientX, y: e.clientY })
        return
      }
      const incoming = splitIncoming([...(e.dataTransfer?.files ?? [])])
      if (!hasIncoming(incoming)) return
      dropFiles(canvasId, incoming, { x: e.clientX, y: e.clientY }).catch((err: unknown) => {
        setToast(translate('canvas.dropImageFailed', { error: fileImportError(err) }))
        noteEditFailed('Couldn’t add the dropped files', { error: err, canvasId, shown: true })
        window.setTimeout(() => setToast(null), 4000)
      })
    }
    window.addEventListener('dragenter', onDragEnter)
    window.addEventListener('dragleave', onDragLeave)
    window.addEventListener('dragover', onDragOver)
    window.addEventListener('drop', onDrop)
    window.addEventListener('dragend', endDrag)
    return () => {
      window.removeEventListener('dragenter', onDragEnter)
      window.removeEventListener('dragleave', onDragLeave)
      window.removeEventListener('dragover', onDragOver)
      window.removeEventListener('drop', onDrop)
      window.removeEventListener('dragend', endDrag)
      endDrag()
    }
  }, [canvasId, setToast])
}
