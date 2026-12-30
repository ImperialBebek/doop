import { useEffect } from 'react'
import { useCanvasDocumentTitle } from '../../lib/canvasDocumentTitle'
import { clearCaptureStyles } from '../../lib/captureStyleAssets'
import { loadCanvasFonts } from '../../lib/customFonts'
import { ensureTab } from '../../lib/desktop'
import { openEditorSession } from '../../lib/editorSession'
import { noteActiveDay } from '../../lib/githubStar'
import { libraryResumeWaits } from '../../lib/libraryResume'
import { useCanvasAppBanner } from '../../lib/nativeApp'
import { followPageInUrl } from '../../lib/pageUrl'
import { takeSideButtons } from '../../lib/sideButtons'
import { canEditOpenCanvas, useStore } from '../../lib/store'
import { connect, disconnect, sendWs } from '../../lib/ws'

/** A visit to a canvas, from the page opening to its closing: the editor session and the room, and
 *  what follows the open canvas around them (the tab's title, the address bar, the font library).
 *  Answers what the visitor can do there. */
export function useCanvasVisit({ canvasId, userId, guest }: { canvasId: string; userId?: string; guest: boolean }) {
  /* what the page reads of the canvas: never the whole object, which a drag
     replaces on every step (CODESTYLE, React and the store) */
  const loadedCanvasId = useStore((s) => (s.canvas?.id === canvasId ? canvasId : null))
  const canvasName = useStore((s) => s.canvas?.name)
  const fontScope = useStore((s) => s.canvas?.workspaceId ?? null)
  const selectedId = useStore((s) => s.selectedId)
  /* a view or comment share link: the canvas opens read-only, with no imports,
     no property panels, no edit shortcuts. The server refuses those writes
     regardless; this keeps the UI from offering them. A guest is read-only from
     the first paint; anyone else until their role arrives with the canvas
     (roleOf reads a missing canvas as edit) */
  const readOnly = useStore((s) => guest || !canEditOpenCanvas(s))
  const editorReady = useStore((s) => !guest && s.canvas?.id === canvasId && canEditOpenCanvas(s))

  useCanvasAppBanner(canvasId)
  /* a day spent editing a canvas counts toward Home's GitHub star ask (StarCard) */
  useEffect(() => {
    if (editorReady) noteActiveDay()
  }, [editorReady])

  useCanvasDocumentTitle(
    loadedCanvasId && canvasName !== undefined ? { id: loadedCanvasId, name: canvasName } : null,
    canvasId,
  )

  /* keep the desktop shell's tab label in step with the live canvas name.
     The store's canvas briefly lags a navigation (the previous page's data
     until this one's ws init lands), so only sync when it's really ours —
     otherwise closing a tab re-adds it from its own stale state. */
  useEffect(() => {
    if (loadedCanvasId && canvasName !== undefined) ensureTab(loadedCanvasId, canvasName)
  }, [loadedCanvasId, canvasName])

  /* back from checkout on the way to a component library: open the Components
     tab, whose panel holds the note and takes it from here */
  useEffect(() => {
    if (guest || !libraryResumeWaits(canvasId)) return
    useStore.getState().setLayersOpen(true)
    useStore.getState().setLayersTab('components')
  }, [canvasId, guest])

  /* the open page rides in the URL (?page=), so a reload or a shared link lands on it */
  useEffect(() => followPageInUrl(canvasId), [canvasId])
  /* a mouse's Back and Forward buttons do nothing on a canvas, as in Figma */
  useEffect(() => takeSideButtons(), [])

  useEffect(() => {
    const session = openEditorSession(canvasId, userId)
    connect(canvasId, guest)
    return () => {
      disconnect()
      clearCaptureStyles()
      const s = useStore.getState()
      s.setCanvas(null)
      s.setPresences([])
      s.setCanvasNotFound(false)
      s.select(null)
      s.setTool('select')
      session.dispose()
    }
  }, [canvasId, guest, userId])

  /* the font library, again when the canvas moves between workspaces (its
     library is the workspace's) and on return to the tab, so a font
     uploaded in Settings in another tab shows up without a reload */
  useEffect(() => {
    /* a guest's frames carry their faces already; the library is for the Design panel */
    if (!loadedCanvasId || guest) return
    loadCanvasFonts(loadedCanvasId)
    const refresh = () => {
      if (document.visibilityState === 'visible') loadCanvasFonts(loadedCanvasId)
    }
    document.addEventListener('visibilitychange', refresh)
    return () => document.removeEventListener('visibilitychange', refresh)
  }, [loadedCanvasId, fontScope, guest])

  /* broadcast which frame I'm focused on */
  useEffect(() => {
    sendWs({ type: 'editing', frameId: selectedId })
  }, [selectedId])

  return { loaded: loadedCanvasId !== null, readOnly, editorReady }
}
