import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react'
import { useStore as useVanillaStore } from 'zustand'
import { rotateVector } from '../../../shared/frameRotation'
import type { Frame } from '../../../shared/types'
import { unpark } from '../../hooks/use-parked-frames'
import { useCamera } from '../../lib/camera'
import { withUsedFonts } from '../../lib/customFonts'
import { editorSession } from '../../lib/editorSession'
import { documentRect } from '../../lib/frameBleed'
import { frameComposer, frameSource } from '../../lib/frameCompose'
import { commitFrameEdit } from '../../lib/frameMutations'
import { createFrameSession, type FrameHost, type FrameSession, type RelayedMessage } from '../../lib/frameSession'
import { FRAME_DOCUMENTS_TAKE_ZOOM_AS_DENSITY } from '../../lib/layoutZoom'
import { useStore } from '../../lib/store'
import { beginTextEdit, nameText, noteShown, saveText, takesDocument } from '../../lib/textEdits'
import { isTemporaryFrame } from './frameDuplicate'

/** The store's side of a frame's session (`FrameHost`): its document there, where its edits go and what they pick.
 *  A temporary frame is replaced by the saved one: what is edited in it goes nowhere. */
function frameHost(frameId: string): FrameHost {
  const compose = frameComposer()
  const stored = () => useStore.getState().canvas?.frames.find((f) => f.id === frameId)
  const streaming = () => !!useStore.getState().streams[frameId]
  const documentOf = (source: string) => ({ source, ...compose(source, streaming()) })
  const isPicked = (selector: string) => {
    const { selectedElement } = useStore.getState()
    return selectedElement?.frameId === frameId && selectedElement.selector === selector
  }
  return {
    document() {
      const frame = stored()
      return frame ? documentOf(frame.html) : null
    },
    streaming,
    compose: documentOf,
    /* the runtime's document carries what was composed into it (component stylesheets,
       token values): the store, the undo history and the server get its source */
    read: frameSource,
    save(source, before, discrete) {
      const html = stored()?.html
      if (html === undefined || isTemporaryFrame(frameId) || !takesDocument(frameId, before)) return
      /* a newly used font brings its @font-face or its stylesheet link along: the frame then differs from the
         runtime's document, so it is posted back in and the face loads at once */
      commitFrameEdit(frameId, { html }, { html: withUsedFonts(source) }, discrete)
    },
    typing: () => beginTextEdit(frameId),
    nameText: (text, shown) => (isTemporaryFrame(frameId) ? shown : nameText(frameId, text, shown)),
    saveText: (text, discrete) => (isTemporaryFrame(frameId) ? undefined : saveText(frameId, text, discrete)),
    shows: (source) => noteShown(frameId, source),
    activated(selector, was) {
      if (was === null || isPicked(was)) useStore.getState().pickElement({ frameId, selector })
    },
    unpick(selector) {
      if (isPicked(selector)) useStore.getState().pickElement(null)
    },
    deselect() {
      const { selectedElement, selectedIds, select } = useStore.getState()
      if (!selectedElement && selectedIds.every((id) => id === frameId)) select(null)
    },
  }
}

/** A value of the frame's session, as `useStore` reads the canvas's store. */
export function useSessionState<T>(
  session: FrameSession,
  select: (state: ReturnType<FrameSession['state']['getState']>) => T,
): T {
  return useVanillaStore(session.state, select)
}

interface SessionOptions {
  frame: Frame
  layoutZoom: number
  iframeRef: React.RefObject<HTMLIFrameElement | null>
  surfaceRef: React.RefObject<HTMLDivElement | null>
}

/** The session of the mounted frame, held while its iframe is: connected to the runtime there and
 *  told when the canvas's document changes. */
export function useFrameSession({ frame, layoutZoom, iframeRef, surfaceRef }: SessionOptions) {
  const [session] = useState(() => createFrameSession(frame.id, frameHost(frame.id)))
  /* the iframe's place in the frame, which it leaves while parked (useParkedFrames) */
  const homeRef = useRef<HTMLDivElement | null>(null)
  useLayoutEffect(() => {
    const home = homeRef.current
    return () => unpark(home)
  }, [])

  const relay = useEffectEvent((message: RelayedMessage) => {
    const iframe = iframeRef.current
    if (!iframe) return
    if ('type' in message) relayContextMenu(surfaceRef.current, iframe, message)
    else if (message.event === 'edit-click') useStore.getState().setOpenCommentThread(null)
    else if (message.event === 'wheel') relayWheel(iframe, message, frame, layoutZoom)
    else if (message.event === 'keydown' || message.event === 'keyup') relayKey(iframe, message)
  })
  useEffect(
    () =>
      session.connect(
        () => iframeRef.current?.contentWindow,
        (message) => relay(message),
      ),
    [session, iframeRef],
  )

  /* the store holds the frame's source: the canvas's component stylesheets and token values are
     composed into what the iframe shows, so a change of theirs is a change of the document */
  const tokens = useStore((s) => s.canvas?.tokens)
  const themes = useStore((s) => s.canvas?.tokenThemes)
  const components = useStore((s) => s.canvas?.components)
  const streaming = useStore((s) => !!s.streams[frame.id])
  useEffect(() => session.update(), [session, frame.html, tokens, themes, components, streaming])
  /* another size lays the document out anew */
  useEffect(() => session.measure(), [session, frame.width, frame.height])

  // The next batch can arrive before Chrome has even started these iframes.
  // Count only first loads, and release the slot on a page switch too.
  const starting = useSessionState(session, (s) => s.shown === null)
  useLayoutEffect(() => {
    if (!starting) return
    const { startingFrames } = editorSession()
    startingFrames.set(frame.id, performance.now())
    return () => {
      startingFrames.delete(frame.id)
    }
  }, [frame.id, starting])

  /* the margin the iframe reaches past a standalone shape's box, so a stroke spills past it as in
     Figma (the runtime asks, see `bleed` there), which insets its body by it once the iframe has
     grown by it */
  const ready = useSessionState(session, (s) => s.ready)
  const bleed = useSessionState(session, (s) => s.bleed)
  useLayoutEffect(() => {
    if (ready) session.tell({ type: 'doop:bleed', px: bleed })
  }, [session, ready, bleed])

  const syncCursor = useCallback(() => {
    if (surfaceRef.current) session.setCursor(getComputedStyle(surfaceRef.current).cursor || 'default')
  }, [session, surfaceRef])

  return { session, homeRef, ready, bleed, syncCursor }
}

/* A right-click in the text being edited, on the surface instead: the frame's own menu opens for it. */
function relayContextMenu(
  surface: HTMLElement | null,
  iframe: HTMLIFrameElement,
  { x, y }: Extract<RelayedMessage, { type: 'doop:context-menu' }>,
) {
  if (!surface) return
  const rect = documentRect(iframe) ?? surface.getBoundingClientRect()
  const zoom = useCamera.getState().viewport.zoom
  surface.dispatchEvent(
    new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      button: 2,
      clientX: rect.left + x * zoom,
      clientY: rect.top + y * zoom,
    }),
  )
}

/* Replayed on the iframe, the wheel bubbles to the stage, which zooms or pans as it does over the shield. */
function relayWheel(
  iframe: HTMLIFrameElement,
  { x, y, deltaX, deltaY, ctrlKey, metaKey, shiftKey }: Extract<RelayedMessage, { event: 'wheel' }>,
  { width, height, rotation = 0 }: Frame,
  layoutZoom: number,
) {
  /* the iframe's box shares the frame's centre whatever its bleed or turn: the point is taken from
     the centre, turned with the frame */
  const box = iframe.getBoundingClientRect()
  // Wheel deltas arrive in the document's pixels, including its own settled zoom.
  const density = FRAME_DOCUMENTS_TAKE_ZOOM_AS_DENSITY ? layoutZoom * Number(iframe.style.zoom || 1) : 1
  const zoom = useCamera.getState().viewport.zoom
  const offset = rotateVector({ x: (x - width / 2) * zoom, y: (y - height / 2) * zoom }, rotation)
  iframe.dispatchEvent(
    new WheelEvent('wheel', {
      deltaX: deltaX * density,
      deltaY: deltaY * density,
      ctrlKey,
      metaKey,
      shiftKey,
      clientX: box.left + box.width / 2 + offset.x,
      clientY: box.top + box.height / 2 + offset.y,
      bubbles: true,
      cancelable: true,
    }),
  )
}

/* A key pressed while the focus sits in the frame's document, replayed on the iframe, where it bubbles
   to the canvas shortcuts as if the page had the focus. Keys arrive over the private port handed to the
   runtime before any design script runs, so a script in the frame cannot forge one; a frame without the
   focus is not heard anyway, and the keys that remove things (⌫, Delete) never travel. */
function relayKey(
  iframe: HTMLIFrameElement,
  { event, ...key }: Extract<RelayedMessage, { event: 'keydown' | 'keyup' }>,
) {
  if (document.activeElement !== iframe || !document.hasFocus()) return
  if (key.key === 'Backspace' || key.key === 'Delete') return
  iframe.dispatchEvent(new KeyboardEvent(event, { ...key, bubbles: true, cancelable: true }))
}
