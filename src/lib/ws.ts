import { isRecord } from '../../shared/isRecord'
import { rejoinWithSections, withPendingSections } from './sectionEdits'
import type { ClientMessage, Frame, ServerMessage, WireFrame } from '../../shared/types'
import { isPeerViewport } from '../../shared/viewport'
import { roleAllows } from '../../shared/canvasRole'
import { SIGN_IN_PATH } from '../../shared/signInPath'
import { canvasPages, framePageId } from '../../shared/pages'
import { waitForRoom } from './connectionWait'
import { getIdentity } from './identity'
import { editorOpeningSearch, editorSession } from './editorSession'
import { frameHtmlReady, pageHtmlReady } from './pages'
import { startViewportReads } from './viewportReads'
import {
  actorReadsActive,
  noteRoomHtml,
  onActorReadsFailed,
  onRoomPage,
  readPage,
  rereadFrames,
  rereadUsing,
  startActorReads,
  stopActorReads,
} from './actorReads'
import { hasLocalEdit, isSavedHere, lastSavedHere, onLocalEditSettled } from './localEdits'
import { useStore } from './store'
import { noteTheirSave } from './theirSaves'

let views: ReturnType<typeof startViewportReads> | undefined
const viewReadsOff = new Set<string>()
function stopViews() {
  views?.stop()
  views = undefined
}
let socket: WebSocket | null = null
let currentCanvasId: string | null = null
/* joined without a session, as a guest on a link-shared canvas */
let joinedAsGuest = false
let retryTimer: number | null = null
const FIRST_RETRY_MS = 1200
let retryWindow = FIRST_RETRY_MS
/* the wait for the room's `init`, over every try: none once it came */
let wait: ReturnType<typeof waitForRoom> | undefined
function endWait(answered = false) {
  wait?.over(answered)
  wait = undefined
}
/* the server build this page first connected under; survives reconnects */
let loadedBuild: string | null = null
/* the socket has had its `init`: pages may be asked for on it */
let joined = false
/* pages asked for with `page:load` on this socket and not answered yet */
const requested = new Set<string>()
/* pages something waits on (`loadPages`), counted: asked for again on a new socket */
const awaited = new Map<string, number>()
/* frames on screen besides the editor's page (a prototype's screens), per `showFrames` */
const shownFrames = new Map<number, readonly string[]>()
let showCount = 0
/* the shown pages last told to the room (`pages:shown`) on this socket */
let announcedShown: string | null = null
/* After actor reads fail, rejoin with room-supplied HTML for the rest of this visit. */
const actorReadsOff = new Set<string>()
/* the actor cannot be read: join again, and the room sends the HTML */
onActorReadsFailed((canvasId) => {
  actorReadsOff.add(canvasId)
  if (currentCanvasId === canvasId) socket?.close()
})
/* a frame the actor could not give (placeholders, or gone there): the room sends its page whole */
onRoomPage((pageId) => {
  if (!joined || requested.has(pageId)) return
  requested.add(pageId)
  sendWs({ type: 'page:load', pageId })
})
/* how long a page that could not be read waits before it is asked for again */
const PAGE_RETRY_MS = 2000
/* how long `loadPages` waits for the room before it gives up */
const PAGE_WAIT_MS = 30_000

export function connect(canvasId: string, guest = false) {
  cancelRetry()
  retryWindow = FIRST_RETRY_MS
  currentCanvasId = canvasId
  joinedAsGuest = guest
  endWait()
  wait = waitForRoom({ canvas_id: canvasId, guest, reconnect: false })
  useStore.getState().setCanvasNotFound(false)
  open()
}

function cancelRetry() {
  if (retryTimer !== null) window.clearTimeout(retryTimer)
  retryTimer = null
}

export function disconnect() {
  currentCanvasId = null
  stopViews()
  stopActorReads()
  cancelRetry()
  endWait()
  socket?.close()
  socket = null
}

export function sendWs(msg: ClientMessage) {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(msg))
}

function open() {
  if (!currentCanvasId) return
  const proto = location.protocol === 'https:' ? 'wss' : 'ws'
  const s = new WebSocket(`${proto}://${location.host}/ws`)
  socket = s
  wait?.trying()
  const canvasId = currentCanvasId

  s.onopen = () => {
    if (socket !== s) return
    wait?.opened()
    const { clientId, name } = getIdentity()
    joined = false
    announcedShown = null
    requested.clear()
    /* join first: flipping `connected` makes the Stage announce its camera,
       and the server drops anything sent before the socket has a canvas */
    sendWs({
      type: 'join',
      canvasId,
      clientId,
      name,
      kind: 'user',
      signedIn: !joinedAsGuest,
      pagesOnDemand: true,
      composesFrames: true,
      ...(viewReadsOff.has(canvasId) ? {} : { frameViews: { mode: 'source' as const, version: 1, ifEnabled: true } }),
      /* on a canvas its actor writes, frames' HTML is read there (src/lib/actorReads.ts) */
      ...(actorReadsOff.has(canvasId) ? {} : { actorReads: true }),
      ...openingPage(canvasId),
    })
    useStore.getState().setConnected(true)
  }

  s.onmessage = (ev) => {
    if (socket !== s) return
    let msg: ServerMessage
    try {
      if (typeof ev.data !== 'string') return
      const data: unknown = JSON.parse(ev.data)
      if (!isRecord(data) || typeof data.type !== 'string') return
      msg = data as ServerMessage
    } catch {
      return
    }
    handle(msg)
  }

  s.onclose = (ev) => {
    /* a superseded socket must not trigger reconnects */
    if (socket !== s) return
    stopViews()
    useStore.getState().setConnected(false)
    /* a refusal (4401, 4403, 4404) is an answer too */
    if (ev.code >= 4400) endWait()
    if (joinedAsGuest && (ev.code === 4401 || ev.code === 4403)) {
      currentCanvasId = null
      useStore.getState().setSignInRequired(true)
      return
    }
    if (ev.code === 4401) {
      /* a reload would open a link-shared canvas again, as a guest's */
      currentCanvasId = null
      const back = location.pathname + location.search + location.hash
      location.replace(`${SIGN_IN_PATH}?redirect_to=${encodeURIComponent(back)}`)
      return
    }
    if (ev.code === 4403) {
      /* the owner locked this canvas — retrying would loop forever */
      currentCanvasId = null
      location.href = '/'
      return
    }
    if (ev.code === 4404) {
      /* A missing canvas is terminal. Retrying would leave the editor stuck. */
      currentCanvasId = null
      useStore.getState().setCanvasNotFound(true)
      return
    }
    if (currentCanvasId) {
      wait ??= waitForRoom({ canvas_id: currentCanvasId, guest: joinedAsGuest, reconnect: true })
      wait.closed(ev.code)
      /* A restart disconnects all editors at once. Spread out their joins,
         even on the first retry, and back off until a room actually answers. */
      const delay = retryWindow * (0.5 + Math.random() / 2)
      retryWindow = Math.min(20_000, retryWindow * 2)
      retryTimer = window.setTimeout(() => {
        retryTimer = null
        open()
      }, delay)
    }
  }
}

function openingPage(canvasId: string): { pageId?: string; frameId?: string } {
  const s = useStore.getState()
  if (s.canvas?.id === canvasId && s.activePageId) return { pageId: s.activePageId }
  const params = new URLSearchParams(editorOpeningSearch(canvasId, location.search))
  const pageId = params.get('page')
  const frameId = params.get('frame')
  return { ...(pageId ? { pageId } : {}), ...(frameId ? { frameId } : {}) }
}

/** Ask the room for a page whose frames' HTML is not here (or is stale). */
function requestPage(pageId: string) {
  const s = useStore.getState()
  if (!joined || !s.canvas || !s.stalePages[pageId] || requested.has(pageId)) return
  /* read from the canvas's actor, which says when the page is read (`markPageRead`) */
  if (actorReadsActive(s.canvas.id)) return readPage(pageId)
  requested.add(pageId)
  sendWs({ type: 'page:load', pageId })
}

function shownPageIds(): string[] {
  const { canvas, activePageId } = useStore.getState()
  if (!canvas) return []
  const pages = new Set<string>(activePageId ? [activePageId] : [])
  for (const frameIds of shownFrames.values()) {
    for (const frameId of frameIds) {
      const frame = canvas.frames.find((candidate) => candidate.id === frameId)
      if (frame) pages.add(framePageId(canvas, frame))
    }
  }
  return [...pages].sort()
}

/** Tell the room which pages are on screen, when that changed. */
function announceShown(pageIds: readonly string[]) {
  const key = pageIds.join('\n')
  if (!joined || key === announcedShown) return
  announcedShown = key
  sendWs({ type: 'pages:shown', pageIds: [...pageIds] })
}

/** The pages on screen, and the ones something waits on. */
function requestWantedPages() {
  const shown = shownPageIds()
  announceShown(shown)
  if (views) return views.schedule()
  for (const pageId of shown) requestPage(pageId)
  for (const pageId of awaited.keys()) requestPage(pageId)
}

useStore.subscribe((state, previous) => {
  /* a shown frame may move to another page */
  const moved = shownFrames.size > 0 && state.canvas !== previous.canvas
  if (moved || state.activePageId !== previous.activePageId || state.stalePages !== previous.stalePages)
    requestWantedPages()
})

/** Keep off-page frames such as prototype screens loaded until the caller releases them. */
export function showFrames(frameIds: readonly string[]): () => void {
  const id = ++showCount
  shownFrames.set(id, frameIds)
  requestWantedPages()
  return () => {
    shownFrames.delete(id)
    requestWantedPages()
  }
}

/** Page metadata alone is insufficient for operations such as export. */
export function loadPages(pageIds: readonly string[]): Promise<void> {
  return waitForPages(() => pageIds)
}

/** Follow frames across page moves while waiting. Reject if a tracked frame disappears or the canvas changes. */
export function loadFramePages(frameIds: readonly string[]): Promise<void> {
  const { canvas } = useStore.getState()
  if (!canvas) return Promise.resolve()
  const ids = frameIds.filter((id) => canvas.frames.some((frame) => frame.id === id))
  const release = views ? showFrames(ids) : undefined
  return waitForPages(
    () => {
      const current = useStore.getState().canvas
      if (current?.id !== canvas.id) return new Error('The canvas changed.')
      const pages = new Set<string>()
      for (const id of ids) {
        const frame = current.frames.find((candidate) => candidate.id === id)
        if (!frame) return new Error('The frame was deleted.')
        pages.add(framePageId(current, frame))
      }
      return [...pages]
    },
    release ? ids : undefined,
  ).finally(() => release?.())
}

/** Read a frame's HTML again: the copy here is not what the server has. */
export function rereadFrame(frameId: string) {
  if (views) return views.invalidate([frameId])
  const { canvas, setPageStale } = useStore.getState()
  if (!canvas) return
  if (actorReadsActive(canvas.id)) return rereadFrames([frameId])
  const frame = canvas.frames.find(({ id }) => id === frameId)
  if (frame) setPageStale(framePageId(canvas, frame))
}

function waitForPages(wanted: () => readonly string[] | Error, only?: readonly string[]): Promise<void> {
  let held: readonly string[] = []
  const hold = (pageIds: readonly string[]) => {
    for (const pageId of pageIds) awaited.set(pageId, (awaited.get(pageId) ?? 0) + 1)
    for (const pageId of held) {
      const left = (awaited.get(pageId) ?? 1) - 1
      if (left > 0) awaited.set(pageId, left)
      else awaited.delete(pageId)
    }
    held = pageIds
  }
  /* 'ready', the reason waiting stopped, or the pages still waited on */
  const check = (): 'ready' | Error | readonly string[] => {
    const pageIds = wanted()
    if (pageIds instanceof Error) return pageIds
    if (only && views) return only.every((id) => frameHtmlReady(useStore.getState(), id)) ? 'ready' : []
    return pageIds.every((pageId) => pageHtmlReady(useStore.getState(), pageId)) ? 'ready' : pageIds
  }
  const first = check()
  if (first === 'ready') return Promise.resolve()
  if (first instanceof Error) return Promise.reject(first)
  hold(first)
  requestWantedPages()
  return new Promise<void>((resolve, reject) => {
    const done = () => {
      window.clearTimeout(timer)
      unsubscribe()
      hold([])
      views?.schedule()
    }
    const timer = window.setTimeout(() => {
      done()
      reject(new Error('The page did not load.'))
    }, PAGE_WAIT_MS)
    const unsubscribe = useStore.subscribe(() => {
      const state = check()
      if (state === 'ready') {
        done()
        resolve()
      } else if (state instanceof Error) {
        done()
        reject(state)
      } else if (state.join('\n') !== held.join('\n')) {
        hold(state)
        requestWantedPages()
      }
    })
  })
}

/** The revision a component's instances are rendered from (`renderRev`, absent meaning `rev`). */
function renderRevOf(def: { rev: number; renderRev?: number }): number {
  return def.renderRev ?? def.rev
}

/* The other tabs of a browser share its client id, so only the answers say which versions this one has made. Until they
   are in, what the room tells of them waits: laid over the frame, it would take a newer edit made here back. */
const echoes = new Map<string, WireFrame[]>()
onLocalEditSettled((frameId) => {
  const told = echoes.get(frameId)
  echoes.delete(frameId)
  const latest = told?.at(-1)
  const held = useStore.getState().canvas?.frames.find((f) => f.id === frameId)
  if (!latest || !held || latest.updatedAt < held.updatedAt) return
  const isOwn = told!.every(({ updatedAt }) => isSavedHere(frameId, updatedAt))
  takeRoomFrame(latest, isOwn)
})

/** Metadata-only updates must preserve the HTML already held here. */
export function upsertRoomFrame(frame: WireFrame, clientId?: string) {
  if (views && frame.html === undefined) return views.roomFrame(frame, clientId)
  const isThisBrowser = clientId === getIdentity().clientId
  if (isThisBrowser && frame.html !== undefined && hasLocalEdit(frame.id)) {
    echoes.set(frame.id, [...(echoes.get(frame.id) ?? []), frame])
    return
  }
  takeRoomFrame(
    frame,
    clientId === editorSession().sectionEditClientId || (isThisBrowser && isSavedHere(frame.id, frame.updatedAt)),
  )
}

function takeRoomFrame(frame: WireFrame, isOwn: boolean) {
  if (isOwn && frame.updatedAt < lastSavedHere(frame.id)) return
  const s = useStore.getState()
  if (!actorReadsActive(s.canvas?.id)) return s.upsertFrame(frame, { theirs: !isOwn })
  if (frame.html === undefined) return s.upsertFrameMeta(frame)
  s.upsertFrame(frame, { theirs: !isOwn })
  noteRoomHtml(frame)
}

function handle(msg: ServerMessage) {
  const s = useStore.getState()
  const me = getIdentity().clientId
  switch (msg.type) {
    case 'init':
      retryWindow = FIRST_RETRY_MS
      endWait(true)
      /* Offer a reload on a build change. Forcing it could lose in-progress work. */
      if (msg.serverBuild !== 'dev') {
        if (loadedBuild === null) loadedBuild = msg.serverBuild
        else if (loadedBuild !== msg.serverBuild) s.setUpdateReady(true)
      }
      {
        const firstJoin = s.canvas?.id !== msg.canvas.id
        if (!firstJoin) msg.canvas = rejoinWithSections(msg.canvas)
        stopViews()
        if (msg.frameViews?.mode === 'source' && msg.frameViews.version === 1) {
          stopActorReads()
          const id = msg.canvas.id
          const demand = {
            pages: awaited,
            shown: shownFrames,
            fromActor: !joinedAsGuest && msg.canvas.frameStore === 'actor',
          }
          views = startViewportReads(id, demand, () => {
            viewReadsOff.add(id)
            stopViews()
            if (currentCanvasId === id) socket?.close()
          })
          s.setCanvas(
            msg.canvas,
            canvasPages(msg.canvas).map((p) => p.id),
            true,
          )
        } else if (msg.actorReads) {
          /* frames' HTML comes from the canvas's actor. A rejoin keeps the pages it read: the
             actor kept them current while its socket was up, and its index catches up on the rest */
          const kept =
            firstJoin || !actorReadsActive(msg.canvas.id)
              ? []
              : canvasPages(msg.canvas)
                  .map((page) => page.id)
                  .filter((pageId) => !s.stalePages[pageId])
          const known = new Set(s.canvas?.id === msg.canvas.id ? s.canvas.frames.map((frame) => frame.id) : [])
          /* what each component rendered instances from when this browser last heard */
          const renderedFrom = new Map(
            (s.canvas?.id === msg.canvas.id ? (s.canvas.components ?? []) : []).map((def) => [
              def.id,
              renderRevOf(def),
            ]),
          )
          s.setCanvas(msg.canvas, kept)
          startActorReads(msg.canvas.id)
          /* a component whose markup changed while this browser was away: its frames here are
             rendered differently now, with no frame written */
          if (kept.length)
            for (const def of msg.canvas.components ?? [])
              if (renderedFrom.has(def.id) && renderedFrom.get(def.id) !== renderRevOf(def)) rereadUsing(def.id)
          /* frames made on a kept page while this browser was away wait for their HTML */
          const after = useStore.getState()
          const made = msg.canvas.frames.filter(
            (frame) => !known.has(frame.id) && !after.stalePages[framePageId(msg.canvas, frame as Frame)],
          )
          if (made.length)
            useStore.setState({
              pendingFrames: {
                ...after.pendingFrames,
                ...Object.fromEntries(made.map((frame) => [frame.id, true as const])),
              },
            })
        } else {
          stopActorReads()
          /* a server from before page loading sends every page whole */
          s.setCanvas(msg.canvas, msg.loadedPageIds ?? canvasPages(msg.canvas).map((page) => page.id))
        }
        s.setRole(msg.canvas.role ?? 'edit', msg.canvas.approver ?? true)
        /* someone who cannot edit came to look: they start on the Hand tool,
         the way Figma opens a file for a viewer. A reconnect keeps their pick. */
        if (firstJoin && !roleAllows(msg.canvas.role ?? 'edit', 'edit')) s.setTool('hand')
      }
      s.setPresences(msg.presences)
      /* the Activity tab reads the lines when it is shown; the room sends the ones that follow */
      s.resetActivity()
      s.setTasks(msg.tasks)
      s.setComments(msg.comments)
      s.setDecisions(msg.decisions)
      joined = true
      requestWantedPages()
      break
    case 'views:invalidate':
      views?.invalidate(s.canvas?.frames.map((f) => f.id) ?? [])
      break
    case 'page:frames':
      requested.delete(msg.pageId)
      s.setPageFrames(msg.pageId, msg.frames)
      break
    case 'page:dropped':
      s.setPageStale(msg.pageId)
      break
    case 'page:failed':
      /* its storage is away for now: asked again while it is still the one shown */
      window.setTimeout(() => {
        requested.delete(msg.pageId)
        requestWantedPages()
      }, PAGE_RETRY_MS)
      break
    case 'role':
      s.setRole(msg.role, msg.approver)
      break
    case 'presence:join':
      if (msg.presence.clientId !== me) s.upsertPresence(msg.presence)
      break
    case 'presence:leave':
      s.removePresence(msg.clientId)
      break
    case 'cursor':
      s.setCursor(msg.clientId, msg.x, msg.y)
      break
    case 'viewport':
      if (isPeerViewport(msg.viewport)) s.setPeerViewport(msg.clientId, msg.viewport)
      break
    case 'editing':
      s.setEditing(msg.clientId, msg.frameId)
      break
    case 'status':
      s.setStatus(msg.clientId, msg.status)
      break
    case 'task':
      s.upsertTask(msg.task)
      break
    case 'comment':
      s.upsertComment(msg.comment)
      break
    case 'frame:drag':
      s.patchFrameLocal(msg.frameId, {
        x: msg.x,
        y: msg.y,
        width: msg.width,
        height: msg.height,
        ...(msg.rotation !== undefined ? { rotation: msg.rotation } : {}),
      })
      break
    case 'frame:created':
      upsertRoomFrame(msg.frame)
      if (msg.actor.clientId !== me) noteTheirSave(msg.frame)
      if (msg.actor.clientId !== me) s.flash(msg.frame.id, msg.actor.color)
      break
    case 'frame:updated':
      if (msg.actor.clientId === editorSession().sectionEditClientId) {
        const local = s.canvas?.frames.find((f) => f.id === msg.frame.id)
        const frame = local && hasLocalEdit(local.id) ? { ...msg.frame, x: local.x, y: local.y } : msg.frame
        upsertRoomFrame(frame, msg.actor.clientId)
        break
      }
      upsertRoomFrame(msg.frame, msg.actor.clientId)
      /* the server rendered the frame again from a changed component: the actor renders it so */
      if (msg.rerender && msg.frame.html === undefined) rereadFrames([msg.frame.id])
      if (msg.actor.clientId === me || msg.actor.clientId === editorSession().instanceEditClientId) break
      noteTheirSave(msg.frame)
      /* during a live stream the marching border replaces per-chunk flashes */
      if (!s.streams[msg.frame.id]) s.flash(msg.frame.id, msg.actor.color)
      break
    case 'frame:streaming':
      s.setStream(msg.frameId, msg.active ? msg.actor : null)
      views?.invalidate([msg.frameId])
      /* the stream's chunks came from the room; its end is read as the actor holds it */
      if (!msg.active) rereadFrames([msg.frameId])
      break
    case 'frame:deleted':
      views?.forget(msg.frameId)
      s.removeFrame(msg.frameId)
      break
    case 'canvas:pages':
      s.setPages(withPendingSections(msg.pages))
      break
    case 'guide':
      s.setGuideLocal(msg.id, msg.guide)
      break
    case 'canvas:print-colors':
      s.setPrintColorsLocal(msg.printColors)
      break
    case 'canvas:renamed':
      s.renameCanvasLocal(msg.name)
      break
    case 'canvas:sharing-closed':
      s.closeSharingLocal()
      break
    case 'canvas:thumbnail':
      s.setThumbnailLocal(msg.frameId)
      break
    case 'component': {
      const before = s.canvas?.components?.find((def) => def.id === msg.id)
      s.setComponentLocal(msg.id, msg.component)
      /* a revision of its stylesheet alone (`renderRev` unchanged) renders no instance differently */
      if (before && msg.component && renderRevOf(before) === renderRevOf(msg.component)) break
      /* frames store their instances as references the actor renders: read again the frames
         here using it (its stylesheet alone is composed here from this message) */
      views?.componentChanged(msg.id)
      rereadUsing(msg.id)
      break
    }
    case 'library':
      s.bumpLibrary()
      break
    case 'guidelines':
      s.setGuidelineLocal(msg.name, msg.doc)
      break
    case 'tokens':
      s.setTokensLocal(msg.tokens, msg.themes)
      break
    case 'team':
      s.setTeamLocal(msg.team)
      break
    case 'frame-statuses':
      s.setFrameStatusesLocal(msg.statuses)
      break
    case 'decision:capture':
      s.setDecisionCaptureLocal(msg.enabled)
      break
    case 'decision:deleted':
      s.setDecisions(s.decisions.filter((decision) => decision.id !== msg.id))
      break
    case 'decision':
      s.pushDecision(msg.decision)
      break
    case 'canvas:deleted':
      /* the room only receives this for the canvas it's viewing */
      location.href = '/'
      break
    case 'room:limits':
    case 'asset:described':
      return
    case 'activity':
      s.pushActivity(msg.item)
      break
  }
}
