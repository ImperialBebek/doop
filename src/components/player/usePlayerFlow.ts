import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react'
import { isCanvasElementHtml } from '../../../shared/canvasPreview'
import {
  overlaySettings,
  sectionAction,
  sectionStartFrame,
  type SectionDestination,
  type Interaction,
  type ProtoTransition,
  type SideButtonStep,
} from '../../../shared/prototype'
import { postToFrame } from '../../lib/frameBridge'
import { t as translate } from '../../lib/i18n'
import { pageHtmlReady } from '../../lib/pages'
import { rememberSectionVisit } from '../../lib/prototypeSections'
import { loadPages } from '../../lib/ws'
import { prototypePath } from '../../lib/prototype'
import {
  historyStep,
  protoHistoryState,
  readProtoHistory,
  sideButtonMove,
  transitionFrames,
} from '../../lib/prototypePlayer'
import { isDesktopShell } from '../../lib/shell'
import { useStore } from '../../lib/store'
import { entryFor, type Entry, type Move, type OverlayAnchor, type Point } from './entries'
import { screenHasFocus } from './screenFocus'

const MAX_HISTORY = 50
const EASING = 'cubic-bezier(0.2, 0.7, 0.2, 1)'

function readState(): Record<string, unknown> {
  const state: unknown = history.state
  return state && typeof state === 'object' ? (state as Record<string, unknown>) : {}
}

/** What the prototype shows: the screens visited, the overlays over the last one, and the move between two screens.
 *  With `syncUrl` the browser's history follows along. */
export function usePlayerFlow({
  startFrameId,
  startSection,
  syncUrl,
  flash,
}: {
  startFrameId: string
  startSection?: SectionDestination
  syncUrl: boolean
  flash: (message: string) => void
}) {
  const frames = useStore((s) => s.canvas?.frames)
  const canvasId = useStore((s) => s.canvas?.id)
  const frameById = useCallback((id: string) => frames?.find((f) => f.id === id), [frames])

  const visits = useRef(new Map<string, string>())
  const pendingSection = useRef<{ press: boolean } | null>(null)
  const pressRevert = useRef<{ action: 'overlay' | 'navigate'; key: number } | null>(null)
  useEffect(
    () => () => {
      pendingSection.current = null
    },
    [],
  )

  const seq = useRef(0)
  const nextKey = () => ++seq.current
  const [stack, setStackState] = useState<Entry[]>(() => {
    /* a reload of the full page opens on an entry the player wrote: it keeps
       its depth, which says how many screens the history holds behind it */
    const opened = syncUrl ? readProtoHistory(history.state) : null
    const depth = opened?.frameId === startFrameId ? opened.depth : 0
    return [entryFor(startFrameId, 0, 'instant', 0, depth)]
  })
  const [overlays, setOverlaysState] = useState<Entry[]>([])
  const [move, setMoveState] = useState<Move | null>(null)
  const [readyOverlays, setReadyOverlays] = useState<ReadonlySet<number>>(() => new Set())
  /* the functions below run from message listeners: they read the latest
     state through these refs, written together with the state */
  const stackRef = useRef(stack)
  const overlaysRef = useRef(overlays)
  const moveRef = useRef(move)
  const running = useRef<Animation[]>([])
  /* the mounted screens and overlays, by entry key */
  const wrappers = useRef(new Map<number, HTMLDivElement>())
  const windows = useRef(new Map<number, Window>())
  /* where the trigger of each anchored overlay is now, by the overlay's key */
  const anchorPoints = useRef(new Map<number, Point>())
  /* closing an overlay that holds the focus drops it on the page: the
     screen it uncovers takes it back (see ProtoScreen) */
  const focusHandoff = useRef(false)

  function setStack(next: Entry[]) {
    pendingSection.current = null
    stackRef.current = next
    setStackState(next)
  }
  function setOverlays(next: Entry[]) {
    if (next.length < overlaysRef.current.length && screenHasFocus()) focusHandoff.current = true
    for (const entry of overlaysRef.current) {
      if (!entry.anchor || !anchorPoints.current.has(entry.key) || next.some(({ key }) => key === entry.key)) continue
      anchorPoints.current.delete(entry.key)
      postToFrame(windows.current.get(entry.anchor.senderKey), { type: 'doop:proto-track-anchor', anchorId: null })
    }
    pendingSection.current = null
    overlaysRef.current = next
    setOverlaysState(next)
  }
  function setMove(next: Move | null) {
    moveRef.current = next
    setMoveState(next)
  }

  /* a navigation that starts while another animates snaps that one to its end */
  function settle() {
    const anims = running.current
    running.current = []
    for (const a of anims) a.cancel()
    if (moveRef.current) setMove(null)
  }

  function navigate(frameId: string, transition: ProtoTransition, duration: number) {
    if (!useStore.getState().canvas?.frames.some((frame) => frame.id === frameId))
      return flash(translate('panels.protoScreenGone'))
    settle()
    const current = stackRef.current
    const from = withScroll(current.at(-1)!)
    const to = entryFor(frameId, nextKey(), transition, duration, from.depth + 1)
    setOverlays([])
    setStack([...current.slice(0, -1), from, to].slice(-MAX_HISTORY))
    setMove({ from, to, transition, duration, back: false, ready: false })
    if (syncUrl) history.pushState(protoHistoryState(frameId, to.depth), '', prototypeUrl(frameId))
  }

  /* the browser's history moved somewhere other than one screen back: show
     that screen at that depth, keeping the screens before it */
  function jumpTo(frameId: string, depth: number) {
    if (!frameById(frameId)) return flash(translate('panels.protoScreenGone'))
    settle()
    const kept = stackRef.current.filter((e) => e.depth < depth)
    setOverlays([])
    setStack([...kept, entryFor(frameId, nextKey(), 'instant', 0, depth)].slice(-MAX_HISTORY))
  }

  /* the entry as its screen was left: same key, so its screen stays mounted */
  function withScroll(entry: Entry): Entry {
    const scroller = wrappers.current.get(entry.key)
    return scroller ? { ...entry, scroll: { left: scroller.scrollLeft, top: scroller.scrollTop } } : entry
  }

  function prototypeUrl(frameId: string) {
    return canvasId ? prototypePath(canvasId, frameId) : location.pathname
  }

  /* Back pops one screen; with the browser's history in play the popstate
     handler does it, so both stay in step */
  function back(fromHistory = false) {
    /* overlays are not history entries: the browser's Back leaves the screen */
    if (!fromHistory && overlaysRef.current.length) return closeOverlay()
    const current = stackRef.current
    if (current.length < 2) return
    if (syncUrl && !fromHistory) return history.back()
    settle()
    const from = current.at(-1)!
    const prev = current.at(-2)!
    if (!frameById(prev.frameId)) return flash(translate('panels.protoScreenGone'))
    const to = { ...prev, key: nextKey() }
    setOverlays([])
    setStack([...current.slice(0, -2), to])
    setMove({ from, to, transition: from.transition, duration: from.duration, back: true, ready: false })
  }

  /* At the root of a desktop prototype, native Back could switch tabs. */
  function sideStep(direction: SideButtonStep) {
    const step = sideButtonMove(direction, {
      depth: stackRef.current.at(-1)?.depth ?? 0,
      overlay: overlaysRef.current.length > 0,
      history: syncUrl,
      shell: isDesktopShell(),
    })
    if (step === 'back') back()
    else if (step === 'history-back') history.back()
    else if (step === 'history-forward') history.forward()
  }

  /* swap: the new overlay takes the top one's place (or opens, with none
     up), and the focus the replaced one held moves into it */
  function openOverlay(i: Interaction, anchor: OverlayAnchor | undefined, swap = false) {
    if (!frameById(i.target!)) return flash(translate('panels.protoOverlayGone'))
    const entry: Entry = {
      ...entryFor(i.target!, nextKey(), i.transition, i.duration),
      overlay: overlaySettings(i),
      ...(anchor ? { anchor } : {}),
    }
    const replacing = swap && overlaysRef.current.length > 0
    const below = replacing ? overlaysRef.current.slice(0, -1) : overlaysRef.current
    if (replacing && screenHasFocus()) focusHandoff.current = true
    setOverlays([...below, entry])
    if (!replacing && anchor?.id !== undefined) {
      anchorPoints.current.set(entry.key, anchor.trigger)
      postToFrame(windows.current.get(anchor.senderKey), {
        type: 'doop:proto-track-anchor',
        anchorId: anchor.id,
        overlayKey: entry.key,
      })
    }
  }

  function closeOverlay() {
    setOverlays(overlaysRef.current.slice(0, -1))
  }

  /* the start again, in place of the current browser entry (at its depth, so
     the entries behind it still read as earlier screens) */
  function restart() {
    if (startSection) return openSection(startSection, 'instant', 0, false, true)
    resetTo(startFrameId)
  }

  function resetTo(frameId: string, section?: SectionDestination) {
    settle()
    const depth = syncUrl ? (stackRef.current.at(-1)?.depth ?? 0) : 0
    visits.current.clear()
    pressRevert.current = null
    setOverlays([])
    setStack([entryFor(frameId, nextKey(), 'instant', 0, depth)])
    if (syncUrl && canvasId)
      history.replaceState(protoHistoryState(frameId, depth), '', prototypePath(canvasId, section ?? frameId))
  }

  function openSection(
    section: SectionDestination,
    transition: ProtoTransition,
    duration: number,
    press = false,
    restarting = false,
  ) {
    const pending = { press }
    pendingSection.current = pending
    function unavailable() {
      if (pendingSection.current !== pending) return
      pendingSection.current = null
      if (restarting) visits.current.clear()
      flash(translate('panels.protoSectionUnavailable'))
    }
    function follow() {
      if (pendingSection.current !== pending) return
      const canvas = useStore.getState().canvas
      if (!canvas || canvas.id !== canvasId) return unavailable()
      const remembered = restarting ? undefined : visits.current.get(sectionAction(section))
      const frame = sectionStartFrame(canvas, section, remembered)
      if (!frame && restarting) {
        // Ungrouping a section leaves its original screen playable.
        const start = canvas.frames.find((f) => f.id === startFrameId)
        if (start && !start.hidden && !isCanvasElementHtml(start.html)) return resetTo(start.id)
      }
      if (!frame) return unavailable()
      pendingSection.current = null
      if (restarting) return resetTo(frame.id, section)
      if (frame.id === stackRef.current.at(-1)?.frameId) {
        if (overlaysRef.current.length) setOverlays([])
        return
      }
      navigate(frame.id, transition, duration)
      if (press) pressRevert.current = { action: 'navigate', key: stackRef.current.at(-1)!.key }
    }
    // Standalone shapes are identified by their HTML and cannot be played as screens.
    if (pageHtmlReady(useStore.getState(), section.pageId)) follow()
    else void loadPages([section.pageId]).then(follow, unavailable)
  }

  /* the one screen that takes input: the top overlay, else the screen shown */
  function topEntry(): Entry | undefined {
    return overlaysRef.current.at(-1) ?? moveRef.current?.to ?? stackRef.current.at(-1)
  }

  function topWindow(): Window | undefined {
    const top = topEntry()
    return top ? windows.current.get(top.key) : undefined
  }

  function onScreenReady(key: number) {
    const canvas = useStore.getState().canvas
    const shown = stackRef.current.at(-1)
    if (canvas && shown?.key === key && pressRevert.current?.key !== key)
      rememberSectionVisit(visits.current, canvas, shown.frameId)
    const m = moveRef.current
    if (!m || m.to.key !== key) return
    if (m.transition === 'instant' || m.duration === 0) return setMove(null)
    const next = { ...m, ready: true }
    setMove(next)
    const { incoming, outgoing } = transitionFrames(m.transition, m.back)
    const options: KeyframeAnimationOptions = { duration: m.duration, easing: EASING, fill: 'both' }
    const anims = [
      incoming.length ? wrappers.current.get(m.to.key)?.animate(incoming, options) : undefined,
      outgoing.length ? wrappers.current.get(m.from.key)?.animate(outgoing, options) : undefined,
    ].filter((a): a is Animation => !!a)
    running.current = anims
    Promise.all(anims.map((a) => a.finished))
      .then(() => {
        if (moveRef.current !== next) return
        running.current = []
        setMove(null)
      })
      .catch(() => {
        /* cancelled by a newer navigation, which owns the screens now */
      })
  }

  function onOverlayReady(entry: Entry) {
    setReadyOverlays((ready) => new Set(ready).add(entry.key))
    const { incoming } = transitionFrames(entry.transition, false)
    if (incoming.length)
      wrappers.current.get(entry.key)?.animate(incoming, { duration: entry.duration, easing: EASING, fill: 'both' })
  }

  /* a screen arriving by Back opens where it was left; any other starts at its top */
  const arriving = move?.back ? move.to : null
  useLayoutEffect(() => {
    const at = arriving?.scroll
    if (at) wrappers.current.get(arriving.key)?.scrollTo(at.left, at.top)
  }, [arriving])

  const onHistoryMove = useEffectEvent((state: unknown) => {
    const target = readProtoHistory(state)
    if (!target) return
    const step = historyStep(stackRef.current, target)
    if (step === 'back') back(true)
    else if (step === 'jump') jumpTo(target.frameId, target.depth)
  })
  useEffect(() => {
    if (!syncUrl) return
    /* the entry the player opened on records its start screen, so Back to it
       restores the start even when its URL names no frame (?page=, or none) */
    const start = stackRef.current[0]!
    history.replaceState({ ...readState(), ...protoHistoryState(start.frameId, start.depth) }, '', location.href)
    const onPop = (e: PopStateEvent) => onHistoryMove(e.state)
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [syncUrl])

  return {
    frameById,
    stack,
    overlays,
    move,
    readyOverlays,
    stackRef,
    overlaysRef,
    anchorPoints,
    wrappers,
    windows,
    navigate,
    openSection,
    pressRevert,
    cancelSectionPress: () => {
      if (pendingSection.current?.press) pendingSection.current = null
    },
    back,
    sideStep,
    restart,
    openOverlay,
    closeOverlay,
    closeAllOverlays: () => setOverlays([]),
    topEntry,
    topWindow,
    onScreenReady,
    onOverlayReady,
    /** the next screen on top takes the keyboard focus */
    handFocusOn: () => {
      focusHandoff.current = true
    },
    /** true once for the screen on top when the focus is to go to it. An outgoing screen can finish
     *  mounting after the active screen changes. Only the active one may take focus. */
    takeFocus: (key: number) => {
      if (!focusHandoff.current || topEntry()?.key !== key) return false
      focusHandoff.current = false
      return true
    },
  }
}

export type PlayerFlow = ReturnType<typeof usePlayerFlow>
