import { createStore } from 'zustand/vanilla'
import type { HitInfo } from '../frame-runtime/hit'
import type {
  DocumentStamp,
  EditorMessage,
  FrameMessage,
  FrameRequestType,
  RuntimePortMessage,
} from '../frame-runtime/protocol'
import {
  askFrameWindow,
  finishFrameSettle,
  frameChanged,
  onFrameMessage,
  postToFrame,
  registerFrameWindow,
  unregisterFrameWindow,
  type AskFrame,
} from './frameBridge'
import type { TextFormatState } from './richText'

/**
 * An open frame's conversation with the runtime in its iframe (src/frame-runtime): one session per
 * mounted frame, outside React, which holds the private port, knows which document the iframe
 * shows, puts every question to it and keeps where the elements someone watches are.
 *
 * The document changes from both sides: the canvas posts what its store holds, the runtime sends
 * back what was edited in it. The session numbers the documents it posts, the runtime counts the
 * edits it sends, and every reply carries both (`DocumentStamp`). So an answer about an older
 * document shows itself, whenever it arrives, and `ask` puts the question again: a caller gets an
 * answer about the document the canvas has, or null. An agent's stream is ahead of every answer:
 * there it is about the document the canvas had when it was asked, or a newer one.
 */

/** A frame's document: the source the canvas stores and that with what the canvas supplies composed in. */
export interface FrameDocument {
  source: string
  html: string
  /** what was composed in: other component styles or token values make another document */
  shared: string
}

/** The canvas's side of a frame: its document there, and where its edits go. */
export interface FrameHost {
  /** the frame's document now, null once the canvas has no such frame */
  document: () => FrameDocument | null
  /** an agent is still writing it, a chunk at a time */
  streaming: () => boolean
  /** the document a source makes on this canvas */
  compose: (source: string) => FrameDocument
  /** the source of a document edited in the frame, and what it is saved as: a font it newly uses brings its link */
  read: (html: string) => { source: string; saved: string }
  save: (source: string, discrete: boolean) => void
  /** the caret is in the element at `selector`; `was` when a closing edit only gave its element another address */
  activated: (selector: string, was: string | null) => void
}

/** What the session hands on: keys, wheels, and a right-click in a text whose edit it ended. */
export type RelayedMessage = RuntimePortMessage | Extract<FrameMessage, { type: 'doop:context-menu' }>

/** Where an element is and how a selection is drawn on it, in design px. */
export type FrameBox = Pick<HitInfo, 'rect' | 'rotation' | 'box' | 'sizable' | 'locked'>

interface SessionState {
  /** the runtime runs and answers */
  ready: boolean
  /** the document in the iframe; null until the first one shows */
  shown: { source: string; scripted: boolean } | null
  /** the watched elements by selector, null for one the document has not got */
  boxes: Readonly<Record<string, FrameBox | null>>
  /** the margin the document wants drawn outside its box */
  bleed: number
  /** a text edit is open: the element the caret is in, until the runtime says it has left, and the
   *  formats its selection wears */
  editing: boolean
  active: string | null
  format: TextFormatState
}

const INITIAL: SessionState = {
  ready: false,
  shown: null,
  boxes: {},
  bleed: 0,
  editing: false,
  active: null,
  format: {},
}

/** A watched element, found or (its path, tag and box null) not in the document. */
interface Located {
  selector: string
  /** its own path, which a selector by id is not */
  path: string | null
  tag: string | null
  box: FrameBox | null
  /** the frame had it before, when the watch began or since */
  seen: boolean
  /** an agent was still writing the document */
  partial: boolean
}

/** What a turn is taken for: a newer one of the same kind ends the one before. */
type Lane = 'click' | 'hover' | 'edit' | 'menu' | 'link' | 'settle'

const POST_EVERY_MS = 150
const REPLY_TIMEOUT_MS = 2000
/** what an iframe can be asked to grow by */
const MAX_BLEED = 1024

/* The requests that only look at the document. They can be put again; every other one changes
   something, and is sent once. */
const QUESTIONS: ReadonlySet<FrameRequestType> = new Set<FrameRequestType>([
  'doop:inspect',
  'doop:inspect-layers',
  'doop:root-fill',
  'doop:computed',
  'doop:style-priority',
  'doop:probe',
  'doop:link-hit',
  'doop:enter-group',
  'doop:context-hit',
  'doop:drawing-hit',
  'doop:move-hit',
  'doop:placement-origin',
  'doop:layer-placement',
  'doop:move-target',
  'doop:path',
  'doop:image-crop-target',
  'doop:hover',
  'doop:measure',
  'doop:select',
  'doop:locate',
  'doop:proto-scan',
])

/** A document posted to the iframe. `source` and `shared` are those of the canvas's document it
 *  stands for, which a drag's temporary one is not; `partial` when an agent was still writing it. */
interface Posted {
  doc: number
  source: string | null
  shared: string
  partial: boolean
  showing: { source: string; scripted: boolean }
}
const NOTHING: Posted = {
  doc: 0,
  source: null,
  shared: '',
  partial: false,
  showing: { source: '', scripted: false },
}

export type FrameSession = ReturnType<typeof createFrameSession>

export function createFrameSession(frameId: string, host: FrameHost) {
  const state = createStore<SessionState>(() => INITIAL)
  let win: Window | null = null
  let port: MessagePort | null = null
  let cursor: string | null = null

  /* the document posted last, and whether the iframe has said it shows it */
  let posted = NOTHING
  let acknowledged = false
  let docs = 0
  /* when it was posted, or showed */
  let postedAt = 0
  let timer = 0
  /* the runtime's edits received, and what the last one was saved as */
  let edits = 0
  let own: { source: string; edit: number } | null = null
  /* a text edit just closed: what was typed last is still on its way here */
  let settling: Promise<void> | null = null

  const waiting = new Set<() => void>()
  const turns = new Map<Lane, AbortController>()
  const watchers = new Set<{
    selectors: readonly string[]
    seen: Set<string>
    located?: (found: Located) => void
  }>()
  /* the last answer about a watched element was about a document the canvas had left: it is to be asked again */
  let undecided = false

  /** Take a lane: whoever had it has lost its turn, and hears no more answers. */
  function turn(lane: Lane): AbortSignal {
    cancel(lane)
    const next = new AbortController()
    turns.set(lane, next)
    return next.signal
  }
  function cancel(lane: Lane) {
    turns.get(lane)?.abort()
  }

  /* ---- the document ---- */

  function post(next: FrameDocument, standsFor = next, basis?: number) {
    if (!win) return
    window.clearTimeout(timer)
    postedAt = Date.now()
    const before = posted
    const doc = ++docs
    posted = {
      doc,
      source: standsFor.source,
      shared: standsFor.shared,
      partial: host.streaming(),
      showing: { source: next.source, scripted: /<script/i.test(next.html) },
    }
    acknowledged = false
    void askFrameWindow(win, 'doop:html', { html: next.html, doc, basis }).then((reply) => {
      /* the runtime has edited since, and kept its document: that edit's save is on its way */
      if (!reply?.outdated || posted.doc !== doc) return
      posted = { ...before, doc: reply.about?.doc ?? before.doc }
      show(before.showing)
    })
  }

  /** The canvas's document, when the iframe has another. */
  function ahead(): FrameDocument | null {
    const next = host.document()
    return next && (next.source !== posted.source || next.shared !== posted.shared) ? next : null
  }
  /** That one, when the iframe can have it now: not over a text edit, nor before the last words of one are saved. */
  function pending(): FrameDocument | null {
    return win && !state.getState().editing && !settling ? ahead() : null
  }

  function flush() {
    const next = pending()
    /* made from the runtime's own edit, it is not to undo one made there since */
    if (next) post(next, next, own?.source === next.source ? own.edit : undefined)
    /* the canvas has come back to the document that shows */
    else if (undecided && posted.showing.source === posted.source) measure()
  }

  /** The canvas's document may have changed: post it, a stream's chunks a few times a second. The
   *  next one waits until the last one shows, or a slow frame would fall behind and every answer
   *  be about a document already out of date. */
  function update() {
    window.clearTimeout(timer)
    const wait = acknowledged ? POST_EVERY_MS : REPLY_TIMEOUT_MS
    timer = window.setTimeout(flush, Math.max(0, postedAt + wait - Date.now()))
  }

  function show(showing: Posted['showing']) {
    acknowledged = true
    state.setState({ shown: showing })
    for (const wake of [...waiting]) wake()
  }

  /** Until the iframe shows the document posted last, one still loading its first included; false when it does not by
   *  `until`. */
  function whenShown(until: number): Promise<boolean> {
    if (acknowledged) return Promise.resolve(true)
    return new Promise((resolve) => {
      const done = () => {
        window.clearTimeout(late)
        waiting.delete(done)
        resolve(acknowledged)
      }
      const late = window.setTimeout(done, until - Date.now())
      waiting.add(done)
    })
  }

  /** Have the iframe show the canvas's document, or `instead` until the canvas's changes (the copy
   *  a drag moves). True once it does. */
  function showDocument(instead?: string): Promise<boolean> {
    const current = host.document()
    if (!current || (instead !== undefined && !win)) return Promise.resolve(false)
    if (instead !== undefined) post(host.compose(instead), current)
    else {
      /* a temporary one stands in for it now */
      if (posted.source === current.source && posted.showing.source !== current.source)
        posted = { ...posted, source: null }
      flush()
    }
    return whenShown(Date.now() + REPLY_TIMEOUT_MS)
  }

  /** An edit made in the frame. The iframe has this document already. */
  function edited(html: string, discrete: boolean, about: DocumentStamp) {
    const { source, saved } = host.read(html)
    edits = about.edits
    own = { source: saved, edit: about.edits }
    /* made in an older document than the one on its way there, it is posted again over that one */
    if (about.doc === posted.doc) {
      posted = { ...posted, source, showing: { ...posted.showing, source } }
      show(posted.showing)
    }
    host.save(saved, discrete)
    measure()
    frameChanged(frameId)
  }

  /* ---- questions ---- */

  /** Whether an answer will do, to a question put when `doc` was the document posted last. */
  function answers(about: DocumentStamp | undefined, doc: number, peek: boolean): boolean {
    if (!about || about.edits < edits) return false
    /* a stream is ahead of every answer */
    if (host.streaming()) return about.doc >= doc
    return about.doc === posted.doc && (peek || !pending())
  }

  /** Ask the frame something, about the document the canvas has now. A question is answered about
   *  that one or not at all: null without a runtime, an answer in time, or the caller's turn.
   *  `peek` takes what the iframe shows as it is and gives up on an answer that is out of date
   *  already, for what is asked again on every change anyway. */
  const ask: AskFrame = async (type, payload, { turn, timeout = REPLY_TIMEOUT_MS, peek = false } = {}) => {
    const question = QUESTIONS.has(type)
    const until = Date.now() + timeout
    /* a frame still loading can tell once it shows its first document, and one that streams gets
       no further chunk before it shows the last, or a slow one would fall behind */
    if (question && !peek && (!win || host.streaming())) await whenShown(until)
    const from = win
    while (from && from === win && !turn?.aborted) {
      /* saves still to come are what a settle waits for: nothing is put over them */
      if (!peek && type !== 'doop:settle') flush()
      const { doc } = posted
      const reply = await askFrameWindow(from, type, payload, until - Date.now())
      if (!reply || from !== win || turn?.aborted) return null
      if (!question || answers(reply.about, doc, peek)) return reply
      if (peek || !(await whenShown(until))) return null
    }
    return null
  }

  /* ---- where elements are ---- */

  function place(selector: string, box: FrameBox | null) {
    const { boxes } = state.getState()
    if (JSON.stringify(boxes[selector]) !== JSON.stringify(box))
      state.setState({ boxes: { ...boxes, [selector]: box } })
  }

  /** Where an element is, from an answer that said so: its outline need not wait for the watch. */
  function note({ selector, rect, rotation, box, sizable, locked }: FrameBox & { selector: string }) {
    place(selector, { rect, rotation, box, sizable, locked })
  }

  async function locate(selector: string, peek: boolean) {
    const found = await ask('doop:locate', { selector }, { peek })
    if (!found) return
    const watching = [...watchers].filter((w) => w.selectors.includes(selector))
    if (!watching.length && selector !== state.getState().active) return
    const { about, path, tag, rect, rotation, sizable, locked } = found
    const box = rect && { rect, rotation, box: found.box ?? rect, sizable, locked }
    /* That an element is gone, or where it has gone, is for the canvas's own document to say: not for one a change has
       left behind, nor for a drag's temporary one. */
    const current =
      about?.doc === posted.doc && about.edits >= edits && posted.showing.source === posted.source && !ahead()
    if (box || current) place(selector, box)
    if (!current && path !== selector) {
      undecided = true
      return
    }
    for (const { seen, located } of watching) {
      if (box) seen.add(selector)
      located?.({ selector, path, tag, box, seen: seen.has(selector), partial: posted.partial })
    }
  }

  /** The elements it matters where they are: the watched ones, and the text that is open. */
  function watched() {
    const { active } = state.getState()
    return new Set([...watchers].flatMap((w) => w.selectors).concat(active ?? []))
  }

  /** Drop from `boxes` those of these elements that are not `watched`. */
  function forget(selectors: readonly string[]) {
    const { boxes } = state.getState()
    const wanted = watched()
    const unwanted = new Set(selectors.filter((selector) => selector in boxes && !wanted.has(selector)))
    if (!unwanted.size) return
    state.setState({ boxes: Object.fromEntries(Object.entries(boxes).filter(([selector]) => !unwanted.has(selector))) })
  }

  /** The document may have moved its elements: measure the watched ones again, and forget the others. */
  function measure() {
    undecided = false
    forget(Object.keys(state.getState().boxes))
    for (const selector of watched()) void locate(selector, true)
  }

  /** Keep where these elements are in `boxes`, through every change of the document; `located`
   *  hears each answer. */
  function watch(selectors: readonly string[], located?: (found: Located) => void): () => void {
    const { boxes } = state.getState()
    const watcher = { selectors, seen: new Set(selectors.filter((selector) => boxes[selector])), located }
    watchers.add(watcher)
    /* a frame still loading is measured once it shows its document */
    if (win) for (const selector of selectors) void locate(selector, false)
    return () => {
      watchers.delete(watcher)
      /* not at once: another pick that has some of these elements begins to watch them right after */
      queueMicrotask(() => forget(selectors))
    }
  }

  /* ---- editing text ---- */

  function startEdit(at: { x: number; y: number } | undefined, options: { caret: boolean; protectInstances: boolean }) {
    flush()
    state.setState({ editing: true })
    tell({ type: 'doop:edit', on: true, x: at?.x, y: at?.y, ...options })
  }

  function endEdit() {
    if (!state.getState().editing) return
    tell({ type: 'doop:edit', on: false })
    editEnded()
  }

  /* The runtime sends its last save before it answers `doop:settle`, both down the port: until
     then the canvas's copy is without it, and posted, would take the last words away. */
  function editEnded() {
    state.setState({ editing: false })
    if (!win) return
    const exit = turn('settle')
    settling = askFrameWindow(win, 'doop:settle', {}).then(() => {
      if (exit.aborted) return
      settling = null
      update()
    })
  }

  /* ---- what the runtime says ---- */

  let relay: (message: RelayedMessage) => void = () => {}

  /* Once per iframe: the ready signal arrives before the design's HTML, so only the runtime can be
     listening for the port. A later one may be a design script's. */
  function start(from: Window) {
    if (port) return
    win = from
    const channel = new MessageChannel()
    port = channel.port1
    port.onmessage = (ev: MessageEvent<RuntimePortMessage>) => hearPort(ev.data)
    postToFrame(from, { type: 'doop:runtime-port' }, [channel.port2])
    state.setState({ ready: true })
    registerFrameWindow(frameId, from, { ask, show: showDocument })
    flush()
  }

  /* only the runtime holds the other end of the port */
  function hearPort(message: RuntimePortMessage) {
    if (message.event === 'edited') edited(message.html, message.discrete, message.about)
    else if (message.event !== 'settled') relay(message)
    else if (win && typeof message.reqId === 'number') finishFrameSettle(win, message.reqId)
  }

  function hear(message: FrameMessage, from: Window) {
    if ('about' in message && !acknowledged && posted.doc && message.about?.doc === posted.doc) {
      postedAt = Date.now()
      show(posted.showing)
      update()
    }
    switch (message.type) {
      case 'doop:frame-ready':
        return start(from)
      case 'doop:frame-updated':
        return measure()
      case 'doop:bleed-want': {
        const px = Number(message.px)
        return state.setState({ bleed: Number.isFinite(px) ? Math.min(MAX_BLEED, Math.max(0, px)) : 0 })
      }
      case 'doop:edit-esc':
        return editEnded()
      case 'doop:context-menu':
        /* it ended the edit: the menu is for the text as it was left */
        return void settled().then(() => relay(message))
      case 'doop:text-state':
        return state.setState({ format: message.state ?? {} })
      case 'doop:active': {
        const { hit } = message
        const { editing, active } = state.getState()
        if (hit) note(hit)
        if (active === (hit?.selector ?? null)) return
        state.setState({ active: hit?.selector ?? null, format: {} })
        /* Closing an edit can give the text another tag, which the runtime says after the editor has closed it: no
           reason to take back what was picked since. */
        if (hit) host.activated(hit.selector, editing ? null : active)
      }
    }
  }

  /** Talk to the runtime in `from()`'s window until the returned function is called. */
  function connect(from: () => Window | null | undefined, relayed: typeof relay): () => void {
    relay = relayed
    const off = onFrameMessage(from, (message) => {
      const source = from()
      if (source) hear(message, source)
    })
    return () => {
      off()
      if (win) unregisterFrameWindow(frameId, win)
      port?.close()
      win = port = cursor = own = settling = null
      posted = NOTHING
      acknowledged = undecided = false
      edits = 0
      window.clearTimeout(timer)
      for (const lane of turns.keys()) cancel(lane)
      for (const wake of [...waiting]) wake()
      state.setState(INITIAL)
    }
  }

  /** Tell the runtime something it does not answer. */
  function tell(message: EditorMessage) {
    postToFrame(win, message)
  }
  /** Once what a closed text edit typed last has been saved. */
  function settled(): Promise<void> {
    return settling ?? Promise.resolve()
  }

  return {
    state,
    connect,
    update,
    ask,
    tell,
    turn,
    cancel,
    show: showDocument,
    watch,
    measure,
    note,
    startEdit,
    endEdit,
    /** the canvas tool's cursor, worn over the document */
    setCursor(next: string) {
      if (!win || next === cursor) return
      cursor = next
      tell({ type: 'doop:cursor', cursor })
    },
  }
}
