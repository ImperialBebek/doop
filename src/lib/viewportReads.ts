import { sourceOf } from '../../shared/frameCompose'
import { framePageId } from '../../shared/pages'
import type { WireFrame } from '../../shared/types'
import { ActorViews } from './actorViews'
import { useCamera } from './camera'
import { editorSession } from './editorSession'
import { FrameRenderer } from './frameRenderer'
import { useFrameSaves } from './frameSaves'
import { readWindow, viewportOrder } from './frameWindow'
import { getIdentity } from './identity'
import { hasLocalEdit, isSaving, onLocalEditSettled, onSaveAnswered } from './localEdits'
import { pickAfter, useStore } from './store'

type Demand = {
  pages: ReadonlyMap<string, number>
  shown: ReadonlyMap<number, readonly string[]>
  /** the canvas is kept in an actor, which answers this browser's reads itself */
  fromActor: boolean
}
const empty = [] as const
function protectedIds() {
  const ids = new Set(Object.keys(useFrameSaves.getState().pending))
  const session = editorSession()
  // Inspector commands have their own draft store and do not replace
  // HTML optimistically. They can be waiting for newer metadata to settle.
  for (const id of session.instanceEdits.keys()) ids.delete(id)
  return ids
}

type Request = { ids: string[]; controller: AbortController; direct?: ActorViews }

const BATCH_SIZE = 12
// How long a frame read at a later version than the room has told of waits for the room, and how often in a row.
const ROOM_WAIT_MS = 500
const MAX_ROOM_WAITS = 10
// Hundreds of unfinished iframe loads can block even the next page's documents.
// Allow two batches to start together. A missing acknowledgement must never
// hold up the rest of the page indefinitely.
function busyStartingFrames(starts: ReadonlyMap<string, number>) {
  const cutoff = performance.now() - 3000
  let count = 0
  for (const time of starts.values()) if (time > cutoff && ++count >= 2 * BATCH_SIZE) return true
  return false
}

export function startViewportReads(canvasId: string, demand: Demand, failed: () => void) {
  const renderer = new FrameRenderer()
  const actor = demand.fromActor ? new ActorViews(canvasId) : undefined
  const snapshots = new Set<string>()
  /** Frames to read again though their HTML here is current: the server may have written it another way. */
  const refreshes = new Set<string>()
  /* The HTML of a version this tab's own save made is held here, so the frame stays open for edits. Which versions those
     are, only the answers say: the other tabs of a browser share its client id, and the server changes frames in its
     name too. The room often tells first, so what may be such a save waits for the answer. */
  const written = new Map<string, Set<number>>()
  const echoes = new Map<string, WireFrame[]>()
  const ahead = new Set<string>()
  let flight: Request | undefined
  let stopped = false
  let misses = 0
  let roomWaits = 0
  let roomTimer: ReturnType<typeof setTimeout> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  function schedule() {
    if (stopped || timer !== undefined) return
    timer = setTimeout(tick, 32)
  }
  function cancel() {
    const pending = flight
    flight = undefined
    pending?.controller.abort()
  }
  function waitForRoom() {
    roomTimer ??= setTimeout(() => {
      roomTimer = undefined
      ahead.clear()
      schedule()
    }, ROOM_WAIT_MS)
  }
  function invalidate(ids: readonly string[]) {
    if (!ids.length) return
    const pendingFrames = { ...useStore.getState().pendingFrames }
    for (const id of ids) {
      snapshots.delete(id)
      ahead.delete(id)
      pendingFrames[id] = true
      if (flight?.ids.includes(id)) cancel()
    }
    useStore.setState({ pendingFrames })
    schedule()
  }
  function refresh(id: string) {
    snapshots.delete(id)
    ahead.delete(id)
    refreshes.add(id)
    if (flight?.ids.includes(id)) cancel()
    schedule()
  }
  function forget(id: string) {
    snapshots.delete(id)
    ahead.delete(id)
    refreshes.delete(id)
    session.references.delete(id)
  }

  function answered(id: string, versions: readonly number[]) {
    if (versions.length) written.set(id, new Set([...(written.get(id) ?? empty), ...versions]))
    const waiting = echoes.get(id)
    if (!waiting) return
    while (waiting[0] && (!isSaving(id) || written.get(id)?.has(waiting[0].updatedAt))) adopt(waiting.shift()!)
    if (!waiting.length) echoes.delete(id)
  }

  /** Take the frame's fields from the room, and read its HTML where it is not here. */
  function adopt(frame: WireFrame, placement = false) {
    const { id, updatedAt } = frame
    const state = useStore.getState()
    const prior = state.canvas?.frames.find((f) => f.id === id)
    if (
      prior &&
      (prior.updatedAt > updatedAt || (prior.updatedAt === updatedAt && (prior.rendered ?? 0) > (frame.rendered ?? 0)))
    )
      return
    const current = !!prior && !state.pendingFrames[id] && (prior.rendered ?? 0) === (frame.rendered ?? 0)
    if (current && !state.streams[id] && prior.updatedAt === updatedAt) return
    const versions = written.get(id) ?? new Set()
    const own = versions.has(updatedAt)
    for (const version of versions) if (version <= updatedAt) versions.delete(version)
    state.upsertFrameMeta(frame)
    if (current && placement && !state.streams[id]) return
    if (current && own) refresh(id)
    else invalidate([id])
  }

  function tick() {
    timer = undefined
    const state = useStore.getState()
    const { canvas } = state
    if (stopped || canvas?.id !== canvasId) return
    const protectedFrames = protectedIds()
    const keep = new Set<string>(session.instanceEdits.keys())
    if (state.selectedId) keep.add(state.selectedId)
    for (const ids of demand.shown.values()) for (const id of ids) keep.add(id)
    // Source text lives separately from the canonical document. Pin it,
    // but let the document recover after a refused or failed save.
    for (const [id, draft] of Object.entries(session.htmlDrafts.getState())) if (draft.state === 'dirty') keep.add(id)
    for (const draft of Object.values(session.propertyDrafts.getState())) keep.add(draft.command.frameId)
    for (const id of state.selectedIds) keep.add(id)
    // Keep every document on the active page. Sample the camera between
    // batches to prioritize new reads without evicting or cancelling on pan.
    const waiting = []
    for (const f of canvas.frames) {
      const page = framePageId(canvas, f)
      if (demand.pages.has(page) || hasLocalEdit(f.id) || protectedFrames.has(f.id)) keep.add(f.id)
      else if (page === state.activePageId) {
        if (state.pendingFrames[f.id]) waiting.push(f)
        else keep.add(f.id)
      }
    }
    // Only defer automatic reads. Selections and explicit requests still get
    // their documents, and a pending stream keeps its current snapshot.
    const paused = waiting.length > 0 && busyStartingFrames(session.startingFrames)
    const priority = paused ? [...keep] : undefined
    if (paused) {
      for (const f of waiting) if (!f.hidden) keep.add(f.id)
      schedule()
    } else {
      const order = viewportOrder(waiting, useCamera.getState().viewport, window.innerWidth, window.innerHeight)
      for (const id of order) keep.add(id)
    }
    if (waiting.length && canvas.pages?.find((p) => p.id === state.activePageId)?.sections?.length) {
      for (const f of waiting) if (f.hidden) keep.add(f.id)
    }
    const drop = canvas.frames.filter((f) => !keep.has(f.id) && (!state.pendingFrames[f.id] || f.html !== ''))
    if (drop.length) {
      const pendingFrames = { ...state.pendingFrames }
      for (const frame of drop) {
        pendingFrames[frame.id] = true
        forget(frame.id)
      }
      const frames = canvas.frames.map((frame) => (keep.has(frame.id) || !frame.html ? frame : { ...frame, html: '' }))
      useStore.setState({ canvas: { ...canvas, frames }, pendingFrames })
    }
    if (flight) {
      if (flight.ids.some((id) => keep.has(id))) return
      cancel()
    }
    const wanted = (priority ?? [...keep]).filter(
      (id) =>
        (state.pendingFrames[id] || refreshes.has(id)) &&
        !snapshots.has(id) &&
        !ahead.has(id) &&
        !hasLocalEdit(id) &&
        !protectedFrames.has(id),
    )
    const [first] = wanted
    if (first === undefined) return
    // What is streaming or being revealed is only the server's to show, so those frames are read apart.
    const live = (id: string) => !!state.streams[id]
    const direct = live(first) ? undefined : actor
    const ids = (actor ? wanted.filter((id) => live(id) === live(first)) : wanted).slice(0, BATCH_SIZE)
    const request = { ids, controller: new AbortController(), direct }
    flight = request
    void load(request)
  }

  async function load(request: Request) {
    const { controller, ids, direct } = request
    const deadline = setTimeout(() => controller.abort(), 15_000)
    try {
      const defs = useStore.getState().canvas?.components ?? empty
      const views = await readWindow(canvasId, ids, defs, renderer, controller.signal, direct)
      if (flight !== request) return
      controller.signal.throwIfAborted()
      const { canvas, pendingFrames: waiting, streams } = useStore.getState()
      if (!canvas || canvas.id !== canvasId) return
      const byId = new Map(views.map((v) => [v.frameId, v]))
      const protectedFrames = protectedIds()
      const pendingFrames = { ...waiting }
      let accepted = false
      let overtaken = false
      const frames = canvas.frames.map((frame) => {
        const { id } = frame
        const view = byId.get(id)
        if (!view || !(pendingFrames[id] || refreshes.has(id))) return frame
        if (protectedFrames.has(id) || hasLocalEdit(id)) {
          overtaken = true
          return frame
        }
        if (view.updatedAt > frame.updatedAt) {
          // The actor is ahead of the room, whose message for this version reads the frame again.
          ahead.add(id)
          return frame
        }
        if (frame.updatedAt !== view.updatedAt) return frame
        if (view.rendered !== undefined && (frame.rendered ?? 0) !== view.rendered) return frame
        if (view.kind === 'fallback') {
          // A restarted server can know about an unfinished actor stream
          // before the room does. Show the snapshot once, keeping the
          // frame pending (read-only) until the next invalidation.
          if (!streams[id] && view.streaming !== true) return frame
          snapshots.add(id)
          pendingFrames[id] = true
        } else delete pendingFrames[id]
        refreshes.delete(id)
        accepted = true
        if (view.references) session.references.set(id, view.references)
        else session.references.delete(id)
        return { ...frame, html: sourceOf(view.html, canvas.components ?? empty) }
      })
      if (accepted) {
        misses = roomWaits = 0
        /* a frame that waited may be somebody else's version; one read again after a save made here is not */
        const theirs = frames.filter(({ id }) => waiting[id])
        useStore.setState((s) => ({ ...pickAfter(s, theirs), canvas: { ...canvas, frames }, pendingFrames }))
      } else if (ahead.size ? ++roomWaits >= MAX_ROOM_WAITS : !overtaken && ++misses >= 3) return failed()
      if (ahead.size) waitForRoom()
    } catch {
      // The room can still supply ordinary page documents on a fresh join.
      if (flight === request) failed()
    } finally {
      clearTimeout(deadline)
      if (flight === request) {
        flight = undefined
        void actor?.open()
        schedule()
      }
    }
  }

  const session = editorSession()
  const unsubscribe = [
    useFrameSaves.subscribe(schedule),
    session.htmlDrafts.subscribe(schedule),
    session.propertyDrafts.subscribe(schedule),
    onLocalEditSettled(schedule),
    onSaveAnswered(answered),
    useStore.subscribe((s, prev) => {
      if (
        s.activePageId !== prev.activePageId ||
        s.canvas?.pages !== prev.canvas?.pages ||
        s.canvas?.frames !== prev.canvas?.frames ||
        s.selectedIds !== prev.selectedIds ||
        s.pendingFrames !== prev.pendingFrames
      )
        schedule()
    }),
  ]
  schedule()
  return {
    schedule,
    invalidate,
    componentChanged(componentId: string) {
      // An actor can serve a cold frame without retaining it. There may
      // be no later frame event, and no prior HTML to search on first read.
      const ids = new Set(flight?.ids)
      for (const frame of useStore.getState().canvas?.frames ?? []) {
        if (frame.html.includes(componentId)) ids.add(frame.id)
      }
      invalidate([...ids])
    },
    forget(id: string) {
      forget(id)
      written.delete(id)
      echoes.delete(id)
    },
    /** A frame the room says has changed, by the client id of whoever changed it. */
    roomFrame(frame: WireFrame, clientId?: string) {
      // The receipt carries the full frame. Keep the pre-command version
      // usable for idempotent retry while its room echo is ahead of HTTP.
      const saving = clientId === session.instanceEditClientId && session.instanceEdits.get(frame.id)
      if (saving) {
        const reconcile = () => {
          if (!stopped && useStore.getState().canvas?.frames.some((f) => f.id === frame.id)) adopt(frame)
        }
        void saving.then(reconcile, reconcile)
        return
      }
      if (clientId === getIdentity().clientId && isSaving(frame.id)) {
        const waiting = echoes.get(frame.id) ?? []
        echoes.set(frame.id, waiting)
        waiting.push(frame)
        return
      }
      adopt(frame, clientId === session.sectionEditClientId)
    },
    stop() {
      stopped = true
      clearTimeout(timer)
      clearTimeout(roomTimer)
      actor?.stop()
      cancel()
      renderer.stop()
      for (const off of unsubscribe) off()
    },
  }
}
