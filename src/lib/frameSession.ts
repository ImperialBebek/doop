import { createStore } from 'zustand/vanilla'
import type { HitInfo } from '../frame-runtime/hit'
import type {
  DocumentStamp,
  EditorMessage,
  FrameMessage,
  FrameRequestType,
  NamedText,
  RuntimePortMessage,
  TextMarkup,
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
import { rewriteElement, sameDocument } from './layers'
import type { TextFormatState } from './richText'

/**
 * An open frame's conversation with the runtime in its iframe (src/frame-runtime): one session per
 * mounted frame, outside React, which holds the private port, knows which document the iframe
 * shows, puts every question to it and keeps where the elements someone watches are.
 *
 * The document changes from both sides: the canvas posts what its store holds, the runtime sends
 * back what was edited in it. The session numbers the documents it posts, the runtime counts the
 * edits it sends, and every reply and every edit carries both (`DocumentStamp`). So the session
 * knows what the iframe shows whatever order messages arrive in, and an answer about an older
 * document shows itself: `ask` puts the question again, and a caller gets an answer about the
 * document the canvas has, or null. An agent's stream is ahead of every answer: there it is about
 * the document the canvas had when it was asked, or a newer one.
 *
 * An open text stays as it is in the iframe while newer documents are shown around it
 * (`showDocument` in src/frame-runtime/edit.ts), and here in every document that is on its way there.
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
  /** the source of a document edited in the frame */
  read: (html: string) => string
  /** The frame was edited and is `source` now. What it was before is missing when the iframe has shown another since. */
  save: (source: string, before: string | undefined, discrete: boolean) => void
  /** A text edit begins. Returns what to call once it is over and its last words have come. */
  typing: () => () => void
  /** The text just opened in `shown` was given an id. Returns that document with it. */
  nameText: (text: NamedText, shown: string) => string
  /** The open text says something else, to be saved by itself. Returns the frame's source without it and with it where
   *  there is one, and 'whole' when only the document can say it. */
  saveText: (text: TextMarkup, discrete: boolean) => TextChange | 'whole' | undefined
  /** the iframe shows this source of the canvas's */
  shows: (source: string) => void
  /** the caret is in the element at `selector`; `was` when that is only another address of the one it was in */
  activated: (selector: string, was: string | null) => void
  /** drop the pick of the element at `selector` */
  unpick: (selector: string) => void
  /** let go of the frame, with nothing else picked */
  deselect: () => void
}
export interface TextChange {
  from: string
  to: string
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

/** What a turn is taken for: a newer one of the same kind ends the one before. Something is opened in the document it was
 *  found in, so the next document ends that turn too. */
type Lane = 'click' | 'hover' | 'open' | 'edit' | 'menu' | 'link' | 'settle'

const POST_EVERY_MS = 150
const REPLY_TIMEOUT_MS = 2000
/** how long after its iframe is gone a runtime is heard out */
const LAST_WORDS_MS = 1000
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
const nothing = (): Posted => ({
  doc: 0,
  source: null,
  shared: '',
  partial: false,
  showing: { source: '', scripted: false },
})
const hasScript = (html: string) => /<script/i.test(html)

export type FrameSession = ReturnType<typeof createFrameSession>

export function createFrameSession(frameId: string, host: FrameHost) {
  const state = createStore<SessionState>(() => INITIAL)
  let win: Window | null = null
  let port: MessagePort | null = null
  let cursor: string | null = null

  /* the document the iframe shows, those on their way there, and whether it has said it shows the last of them */
  let shown = nothing()
  let coming: Posted[] = []
  let acknowledged = false
  let docs = 0
  /* when one was last posted or showed */
  let postedAt = 0
  let timer = 0
  /* the runtime's edits received, and the source the last one was saved in */
  let edits = 0
  let savedAs: string | undefined
  /* a text edit just closed is over once what was typed last has come: `over` is to be called then */
  let settling: Promise<void> | null = null
  let over = () => {}
  /* the text opened last, and whether a newer document has closed it since */
  let lastText: string | null = null
  let gone = false
  /* the iframe is gone, and the session hangs up soon */
  let leaving = 0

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

  /** The document the iframe is to show, or shows. */
  const latest = () => coming.at(-1) ?? shown

  function post(next: FrameDocument, standsFor = next) {
    if (!win) return
    window.clearTimeout(timer)
    cancel('open')
    postedAt = Date.now()
    acknowledged = false
    const doc = ++docs
    const { source, shared } = standsFor
    const showing = { source: next.source, scripted: hasScript(next.html) }
    coming.push({ doc, source, shared, partial: host.streaming(), showing })
    /* A document that has the runtime's last edit is not to undo a later one: the runtime keeps what it shows then.
       During a text edit all have it, since an edit they lack was not saved. */
    const isTyping = state.getState().editing || !!settling
    const basis = isTyping || next.source === savedAs ? edits : undefined
    postToFrame(win, { type: 'doop:html', html: next.html, doc, basis, reqId: doc })
  }

  /** The canvas's document, when the iframe is not to show it yet. */
  function ahead(): FrameDocument | null {
    const next = host.document()
    const { source, shared } = latest()
    return next && (next.source !== source || next.shared !== shared) ? next : null
  }

  function flush() {
    if (!win) return
    closeUntypable()
    const next = ahead()
    /* a frame is read back after a save as the server has written it: that is no other document */
    const { doc, partial, shared, showing } = latest()
    const isSame = !!next && !!doc && !partial && next.shared === shared && sameDocument(showing.source, next.source)
    if (next && !isSame) return post(next)
    if (next) says(latest(), next.source)
    /* nor does it wait any more for one it has refused */
    if (shown.doc && !coming.length && (next || !acknowledged)) shows()
    /* the canvas has come back to the document that shows */
    if (undecided && latest().showing.source === latest().source) measure()
  }

  /** The canvas's document may have changed: post it, a stream's chunks a few times a second. The
   *  next one waits until the last one shows, or a slow frame would fall behind and every answer
   *  be about a document already out of date. */
  function update() {
    window.clearTimeout(timer)
    const wait = coming.length ? REPLY_TIMEOUT_MS : POST_EVERY_MS
    timer = window.setTimeout(flush, Math.max(0, postedAt + wait - Date.now()))
  }

  /** What a message is about is what the iframe shows. */
  function heard({ doc }: DocumentStamp) {
    const at = coming.findIndex((posted) => posted.doc === doc)
    if (at < 0) return
    shown = coming[at]!
    coming = coming.slice(at + 1)
    postedAt = Date.now()
    shows()
    update()
  }

  function shows() {
    if (!win) return
    state.setState({ shown: shown.showing })
    acknowledged = !coming.length
    if (!acknowledged) return
    if (shown.source !== null) host.shows(shown.source)
    for (const wake of [...waiting]) wake()
  }

  function says(posted: Posted, source: string) {
    posted.source = source
    posted.showing = { ...posted.showing, source }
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
      if (latest().showing.source !== latest().source) latest().source = null
      flush()
    }
    return whenShown(Date.now() + REPLY_TIMEOUT_MS)
  }

  /* ---- edits made there ---- */

  /** The document `about` names was edited. `save` gets what it was, unless the iframe shows another by now, and gives
   *  what it is. */
  function hearEdit(about: DocumentStamp, save: (before: string | undefined) => string | undefined) {
    heard(about)
    edits = about.edits
    const document = shown.doc === about.doc ? shown : null
    const source = save(document?.showing.source)
    if (document && source !== undefined) says(document, source)
    savedAs = host.document()?.source
    shows()
    update()
  }

  function hearDocument({ html, discrete, text, about }: Extract<RuntimePortMessage, { event: 'edited' }>) {
    hearEdit(about, (before) => {
      const change = text ? host.saveText(text, discrete) : 'whole'
      if (text && change !== 'whole') return void keepText(text, change)
      const source = host.read(html)
      host.save(source, before, discrete)
      return source
    })
    measure()
    frameChanged(frameId)
  }

  /** The open text stays as it is there, whichever document is shown around it. */
  function keepText({ id, html }: TextMarkup, change: TextChange | undefined) {
    for (const posted of [shown, ...coming]) {
      const { source } = posted.showing
      const kept = source === change?.from ? { html: change.to } : rewriteElement(source, id, html)
      if (typeof kept === 'object') says(posted, kept.html)
    }
  }

  /* ---- questions ---- */

  /** Whether an answer will do, to a question put when `doc` was the document posted last. */
  function answers(about: DocumentStamp | undefined, doc: number, peek: boolean): boolean {
    if (!about || about.edits < edits) return false
    /* a stream is ahead of every answer */
    if (host.streaming()) return about.doc >= doc
    return about.doc === latest().doc && (peek || !ahead())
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
      const { doc } = latest()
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
    const { doc, source, showing, partial } = latest()
    const current = about?.doc === doc && about.edits >= edits && showing.source === source && !ahead()
    if (box || current) place(selector, box)
    if (!current && path !== selector) {
      undecided = true
      return
    }
    for (const { seen, located } of watching) {
      if (box) seen.add(selector)
      located?.({ selector, path, tag, box, seen: seen.has(selector), partial })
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
    over = host.typing()
    gone = false
    state.setState({ editing: true })
    tell({ type: 'doop:edit', on: true, x: at?.x, y: at?.y, ...options })
  }

  function endEdit() {
    if (!state.getState().editing) return
    tell({ type: 'doop:edit', on: false })
    editEnded()
  }

  function editEnded() {
    state.setState({ editing: false })
    if (gone) host.deselect()
    if (!win) return
    const exit = turn('settle')
    const end = over
    /* the runtime sends its last save before it answers this, both down the port */
    settling = askFrameWindow(win, 'doop:settle', {}).then(() => {
      end()
      if (!exit.aborted) settling = null
    })
  }

  /** The canvas's document is one nobody can type in: a script changes it, or an agent is writing it. */
  function closeUntypable() {
    if (!state.getState().editing) return
    const next = host.document()
    if (next?.source && !host.streaming() && !hasScript(next.html)) return
    closed()
    endEdit()
  }

  /** A newer document has closed the text, and not the person: nothing is picked in its place, now or when the edit
   *  ends. It goes on where it can, so that no key meant for the text reaches the canvas. */
  function closed() {
    gone = true
    if (lastText !== null) host.unpick(lastText)
  }

  function activated({ hit, same, gone: isGone }: Extract<FrameMessage, { type: 'doop:active' }>) {
    if (isGone) return closed()
    const { editing, active } = state.getState()
    const selector = hit?.selector ?? null
    if (hit) note(hit)
    if (active === selector) return
    state.setState(same ? { active: selector } : { active: selector, format: {} })
    if (!hit) return
    lastText = hit.selector
    gone = false
    /* The same text can have another address: in a newer document, or since closing it gave it another tag, which the
       runtime says after the editor has closed it. That is no reason to take back what was picked since. */
    host.activated(lastText, same || !editing ? active : null)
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
    if (message.event === 'edited') hearDocument(message)
    else if (message.event === 'text-named') hearEdit(message.about, (before = '') => host.nameText(message, before))
    else if (message.event !== 'settled') relay(message)
    else if (win && typeof message.reqId === 'number') finishFrameSettle(win, message.reqId)
  }

  function hear(message: FrameMessage, from: Window) {
    if ('about' in message && message.about) heard(message.about)
    switch (message.type) {
      case 'doop:frame-ready':
        return start(from)
      case 'doop:frame-updated':
        return measure()
      case 'doop:html-result':
        if (!message.outdated) return
        /* the runtime has edited since, and kept its document: that edit is on its way */
        coming = coming.filter(({ doc }) => doc !== message.reqId)
        return update()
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
      case 'doop:active':
        return activated(message)
    }
  }

  /** The conversation is over: nothing of it is left for the next one. */
  function hangUp() {
    window.clearTimeout(leaving)
    port?.close()
    over()
    over = () => {}
    port = cursor = settling = lastText = null
    shown = nothing()
    coming = []
    undecided = gone = false
    edits = 0
    savedAs = undefined
  }

  /** Talk to the runtime in `from()`'s window until the returned function is called. In development React connects,
   *  ends that and connects again as a frame is mounted. */
  function connect(from: () => Window | null | undefined, relayed: typeof relay): () => void {
    hangUp()
    relay = relayed
    const off = onFrameMessage(from, (message) => {
      const source = from()
      if (source) hear(message, source)
    })
    return () => {
      off()
      if (win) unregisterFrameWindow(frameId, win)
      win = null
      acknowledged = false
      window.clearTimeout(timer)
      for (const lane of turns.keys()) cancel(lane)
      for (const wake of [...waiting]) wake()
      state.setState(INITIAL)
      /* the runtime sends what it has not saved yet as its document goes, which arrives after this */
      leaving = window.setTimeout(hangUp, LAST_WORDS_MS)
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
