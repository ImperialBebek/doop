import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { isCanvasComment, type CanvasComment } from '../../../shared/comments'
import { elementIdSelector, isElementId } from '../../../shared/elementId'
import { canvasPages, framePageId } from '../../../shared/pages'
import type { Frame } from '../../../shared/types'
import { openExternal } from '../../lib/desktop'
import { resolveFrameLink } from '../../lib/elementLink'
import { currentPageCanvas } from '../../lib/pages'
import { linkedSection } from '../../lib/pageLink'
import { pageSections } from '../../lib/sectionEdits'
import { focusSection } from '../../lib/sections'
import { useStore } from '../../lib/store'
import type { PageCamera } from './usePageCamera'
import type { StageFit } from './useStageFit'

/** The canvas-pinned root comment a ?comment= link names, if it is loaded. */
function linkedCanvasComment(id: string | null): CanvasComment | null {
  if (!id) return null
  const c = useStore.getState().comments.find((x) => x.id === id)
  return c && isCanvasComment(c) && !c.parentId ? c : null
}

/** Places the camera on the page that opens: on what the address links to, else where the page was
 *  left, else on all of its frames. Answers what follows a link inside a frame. */
export function useStageLinks(
  ref: RefObject<HTMLDivElement | null>,
  {
    canvasId,
    pageLoading,
    fitFrame,
    fitFrames,
    cameraPageRef,
    savedCamera,
  }: { canvasId: string | undefined; pageLoading: boolean } & Pick<StageFit, 'fitFrame' | 'fitFrames'> & PageCamera,
) {
  const activePageId = useStore((s) => s.activePageId)
  const setViewport = useStore((s) => s.setViewport)
  const select = useStore((s) => s.select)
  const deepLinkHandled = useRef(false)
  const [linkSearch, setLinkSearch] = useState(location.search)

  useEffect(() => {
    function onPop() {
      deepLinkHandled.current = false
      setLinkSearch(location.search)
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  /* center one frame in the viewport and select it (shared frame links) */
  const focusFrame = useCallback(
    (f: Frame, selector: string | null) => {
      if (!ref.current) return
      select(f.id)
      cameraPageRef.current = useStore.getState().activePageId
      fitFrame(f)
      const s = useStore.getState()
      s.pickElement(null)
      if (selector) {
        /* FrameView resolves this in the ready iframe: scripts can add or
           remove elements that differ from the saved HTML. */
        s.setTool('select')
        s.setInspectorOpen(false)
        s.pickElement({ frameId: f.id, selector })
      } else {
        s.setInspectorOpen(true)
      }
    },
    [ref, select, fitFrame, cameraPageRef],
  )

  /* centre a canvas comment's pin at 100% on its page and open its thread
     (the link in a comment email) */
  const focusPoint = useCallback(
    (c: CanvasComment) => {
      const el = ref.current
      if (!el) return
      const s = useStore.getState()
      s.setActivePage(c.pageId)
      cameraPageRef.current = c.pageId
      setViewport({ x: el.clientWidth / 2 - c.x, y: el.clientHeight / 2 - c.y, zoom: 1 })
      s.setOpenCommentThread(c.id)
    },
    [ref, setViewport, cameraPageRef],
  )

  /* A deep link takes priority over a saved camera and first-visit fitting. */
  useLayoutEffect(() => {
    if (!canvasId || !activePageId || pageLoading) return
    if (deepLinkHandled.current && cameraPageRef.current === activePageId) return
    const state = useStore.getState()
    if (state.following) {
      cameraPageRef.current = activePageId
      return
    }
    const params = deepLinkHandled.current ? null : new URLSearchParams(linkSearch)
    deepLinkHandled.current = true
    /* a thread moved since its link was made is where it is now: the
       linked root's own frame wins over the one the link names */
    const linkedId = params?.get('comment')
    const linked = linkedId ? state.comments.find((c) => c.id === linkedId && !c.parentId) : undefined
    const focusId = linked ? linked.frameId : params?.get('frame')
    const target = focusId ? state.canvas?.frames.find((f) => f.id === focusId) : null
    if (target) {
      const element = params?.get('element')
      focusFrame(target, isElementId(element) ? elementIdSelector(element) : null)
      if (linked) useStore.getState().setOpenCommentThread(linked.id)
      return
    }
    const pinned = params ? linkedCanvasComment(params.get('comment')) : null
    if (pinned) {
      focusPoint(pinned)
      return
    }
    const page = params?.get('page')
    const whole = state.canvas
    if (page && whole && page !== activePageId && canvasPages(whole).some((p) => p.id === page)) {
      /* The page switch re-runs this effect on the requested page. */
      deepLinkHandled.current = false
      useStore.getState().setActivePage(page)
      return
    }
    const targetSection = whole && params && linkedSection(whole, params)
    if (targetSection) {
      cameraPageRef.current = activePageId
      state.selectSection(targetSection.section.id)
      fitFrame(targetSection.section)
      return
    }
    if (cameraPageRef.current === activePageId) return
    cameraPageRef.current = activePageId
    const saved = savedCamera(activePageId)
    if (saved) setViewport(saved)
    else fitFrames([...(currentPageCanvas()?.frames ?? []), ...(pageSections(state) ?? [])], true)
  }, [
    canvasId,
    activePageId,
    pageLoading,
    fitFrame,
    fitFrames,
    focusFrame,
    focusPoint,
    linkSearch,
    setViewport,
    cameraPageRef,
    savedCamera,
  ])

  return useCallback(
    (source: Frame, href: string) => {
      const { canvas, activePageId } = useStore.getState()
      if (!canvas || source.canvasId !== canvas.id || framePageId(canvas, source) !== activePageId) return
      const target = resolveFrameLink(canvas, href)
      if (!target) return
      if (target.kind === 'web') {
        /* the desktop shell hands it to the system browser (its webview drops
           popups); a browser opens a tab with no way back to this page */
        if (openExternal(target.url)) return
        /* mail and phone links go to the app the system has for them: a new
           tab would stay behind empty */
        if (/^(mailto|tel):/i.test(target.url)) window.location.href = target.url
        else window.open(target.url, '_blank', 'noopener,noreferrer')
        return
      }
      if (target.kind === 'anchor') return // the frame scrolls itself (FrameView)
      if (target.kind === 'section') return focusSection(target.pageId, target.sectionId)
      if (target.kind === 'page') {
        /* as a pick in the Pages panel: the Stage fits the page it opens */
        useStore.getState().setActivePage(target.pageId)
        return
      }
      focusFrame(target.frame, isElementId(target.element) ? elementIdSelector(target.element) : null)
    },
    [focusFrame],
  )
}
