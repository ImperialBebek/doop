/**
 * The parent's line to a frame's sandboxed document. A frame's session
 * (frameSession.ts) registers its iframe's window when the runtime there
 * reports ready; anything else on the page (the element properties panel)
 * reaches the live document through these calls instead of holding an iframe
 * ref of its own.
 */
import type { DropTarget, FlowPlacement } from './layers'
import type { Interaction } from '../../shared/prototype'
import type { TextFormatCommand } from './richText'
import type {
  EditorMessage,
  FrameMessage,
  FrameReply,
  FrameRequests,
  FrameRequestType,
  ReqId,
} from '../frame-runtime/protocol'

export interface LayoutDrop {
  target: DropTarget
  styles: FlowPlacement
  container: ElementInfo['rect']
  /** the insertion mark; none for a box that places its layers by hand */
  line: ElementInfo['rect'] | null
  /** the drop leaves the element's parent: only then is the container marked */
  reparent?: boolean
}

/** Where a drop at (x, y) puts the layer. `at` is where the layer is drawn
 *  when a drag shows a copy of it and leaves the layer itself in place. */
export async function elementMoveTarget(
  frameId: string,
  selector: string,
  x: number,
  y: number,
  at?: ElementInfo['rect'],
) {
  const reply = await requestFrame(frameId, 'doop:move-target', { selector, x, y, at })
  return reply?.result
}

/** Where the frame's body places its absolute layers from, in design px
 *  from the frame's corner (a positioned body with a margin moves it), and
 *  the scale it draws them at; the corner itself when the frame is not
 *  mounted. */
export function bodyPlacementOrigin(frameId: string): PlacementOrigin | Promise<PlacementOrigin> {
  /* nothing to ask, and no turn of the event loop spent, without a live frame */
  if (!mounted.has(frameId)) return FRAME_CORNER
  return requestFrame(frameId, 'doop:placement-origin', {}).then((reply) => reply?.origin ?? FRAME_CORNER)
}

export interface PlacementOrigin {
  x: number
  y: number
  scale: { x: number; y: number }
}
const FRAME_CORNER: PlacementOrigin = { x: 0, y: 0, scale: { x: 1, y: 1 } }

/** How the element sits once the Layers panel moves it to `target`: the
 *  placement a canvas drag there would give it, or undefined to keep its
 *  styles as authored (and when the frame is not mounted). */
export async function layerPlacement(frameId: string, selector: string, target: DropTarget) {
  const reply = await requestFrame(frameId, 'doop:layer-placement', { selector, target })
  return reply?.styles ?? undefined
}

/** The runtime's summary of one element: computed styles resolved to what
 *  the Design panel shows, plus the inline styles the element already carries.
 *  What `inspect()` in src/frame-runtime/inspect.ts answers; the compiler holds the two together. */
export interface ElementInfo {
  tag: string
  id: string
  classes: string[]
  parent: {
    tag: string
    id: string
    className: string
    display: string
    flexDirection: string
    writingMode: string
  } | null
  /** Nearest ancestor with a layout box, skipping display: contents wrappers. */
  layoutParent?: { display: string; flexDirection: string; writingMode: string } | null
  /** 1-based place among the parent's children, and how many there are */
  index: number
  count: number
  inline: Record<string, string>
  hasText: boolean
  rect: { x: number; y: number; width: number; height: number }
  /** Rendered bounds relative to the parent's border box, in frame pixels. */
  geometry: {
    x: number | null
    y: number | null
    rotation: number | null
    scaleX: number
    scaleY: number
    enabled: boolean
    canAlign: boolean
  }
  /** rendered box over layout box: the element's own and inherited scale */
  scale: { x: number; y: number }
  /** the rendered box before the element's own turn, which `rect` (its
   *  bounds) grows past; the selection furniture is drawn on this box */
  box?: { width: number; height: number }
  position: string
  display: string
  flexDirection: string
  flexWrap: string
  justifyContent: string
  alignItems: string
  writingMode: string
  width: number | null
  height: number | null
  widthValue: string
  heightValue: string
  flexGrow: number | null
  boxSizing: string
  /** Unrounded computed padding and border sums, for content-box sizing. */
  boxExtras: { width: number; height: number }
  aspectRatio: string
  naturalAspectRatio: number | null
  minWidth: string
  rowGap: number | null
  columnGap: number | null
  padding: [number | null, number | null, number | null, number | null]
  opacity: number | null
  visibility: string
  clipsContent: boolean
  backgroundColor: string
  /** Computed CSS layers, in front-to-back order. */
  backgroundImage?: string
  backgroundLayers?: Record<string, string>
  image: {
    kind: 'img' | 'background'
    src: string
    size: string
    repeat: string
    position: string
    viewBox?: string
  } | null
  /** top, right, bottom, left */
  borderWidths: [number | null, number | null, number | null, number | null]
  /** style and color of the first side that draws */
  borderStyle: string
  borderColor: string
  borderRadius: number | null
  /** A vector layer's SVG paint (an `<svg>` of shapes, or a shape), read
   *  from its first shape: Fill and Stroke edit these instead of the box's
   *  background and border. `inline` is that shape's inline paint. */
  vector?: {
    fill: string
    /** `fill-opacity`, which the panel folds into the fill's alpha */
    fillOpacity: number | null
    stroke: string
    strokeWidth: number | null
    inline: Record<string, string>
  } | null
  color: string
  fontSize: number | null
  fontWeight: string
  fontFamily: string
  /** Text properties whose runs disagree (the selected run's while editing,
   *  else the whole layer's); the Design panel shows "Mixed" for them. */
  textMixed?: Partial<Record<'fontFamily' | 'fontSize' | 'fontWeight' | 'color', boolean>>
  /** Font faces declared by this frame, including linked web fonts. */
  fontFamilies: string[]
  textAlign: string
  direction: string
}

/** Inline style changes: a null or empty value removes the property. */
export type StylePatch = Record<string, string | null>

export type GeometryEdit =
  | { kind: 'position'; axis: 'x' | 'y'; value: number }
  /** Move both axes together to a rendered position in frame pixels. */
  | { kind: 'move'; x: number; y: number }
  | { kind: 'align'; axis: 'x' | 'y'; edge: 'start' | 'center' | 'end' }
  | { kind: 'rotate'; value: number }
  | { kind: 'flip'; axis: 'x' | 'y' }
  | { kind: 'nudge'; dx: number; dy: number }

export function nudgeElements(frameId: string, selectors: string[], dx: number, dy: number) {
  return requestFrame(frameId, 'doop:nudge', { selectors, dx, dy })
}

export function settleFrames() {
  return Promise.all([...mounted.keys()].map((frameId) => requestFrame(frameId, 'doop:settle', {})))
}

export async function editElementGeometry(
  frameId: string,
  selector: string,
  edit: GeometryEdit,
): Promise<ElementInfo | null> {
  return infoOf(await requestFrame(frameId, 'doop:geometry', { selector, edit }))
}

/* A request `doop:<name>` is answered by `doop:<name>-result` carrying the
   same reqId; src/frame-runtime/protocol.ts lists every request and reply. */
interface PendingAsk {
  win: Window
  replyType: string
  resolve: (reply: FrameMessage) => void
}

const REPLY_TIMEOUT_MS = 2000

export interface AskOptions {
  timeout?: number
  /** the turn a question is asked in (`FrameSession.turn`): it gets no answer once that is over */
  turn?: AbortSignal
  /** take the document the frame shows as it is, and no answer when that is out of date */
  peek?: boolean
}

export type AskFrame = <K extends FrameRequestType>(
  type: K,
  payload: FrameRequests[K]['send'],
  options?: AskOptions,
) => Promise<FrameReply<K> | null>

/** A mounted frame: its window, and who talks to the runtime in it (frameSession.ts). */
interface MountedFrame {
  win: Window
  ask: AskFrame
  show: () => Promise<boolean>
}

const mounted = new Map<string, MountedFrame>()
/* the frames whose document animates (doop:animates): the only ones a zoom
   holds. Heard whether or not the frame has registered yet. */
const animating = new WeakSet<MessageEventSource>()
/* ⌘Y outline mode, which a frame mounted later picks up when it registers */
let outlines = false
const changeListeners = new Map<string, Set<() => void>>()
const selectionListeners = new Map<string, Set<() => void>>()
const pending = new Map<ReqId, PendingAsk>()
let nextReq = 0

interface FrameSubscription {
  from: () => Window | null | undefined
  handler: (message: FrameMessage) => void
}
const subscriptions = new Set<FrameSubscription>()
/* the subscriptions by the window their `from()` gives, so a message reads
   only its sender's: built again once one is added or dropped, and when a
   window none gave posts (an iframe that has loaded since) */
let routes: Map<MessageEventSource, FrameSubscription[]> | null = null
let listening = false

function subscribersOf(source: MessageEventSource): FrameSubscription[] {
  if (!routes?.has(source)) {
    routes = new Map()
    for (const sub of subscriptions) {
      const win = sub.from()
      if (win) routes.set(win, [...(routes.get(win) ?? []), sub])
    }
  }
  return routes.get(source) ?? []
}

/* The one window listener for every frame's runtime: a reply resolves the
   request it answers, and every message, replies too, reaches the
   subscriptions of the window it came from. */
function listen() {
  if (listening) return
  listening = true
  window.addEventListener('message', (ev: MessageEvent) => {
    const message = frameMessage(ev.data)
    if (!message) return
    if (message.type === 'doop:animates') {
      if (ev.source) animating.add(ev.source)
    } else if (message.type === 'doop:frame-updated' || message.type === 'doop:text-selection') {
      const listeners = message.type === 'doop:frame-updated' ? changeListeners : selectionListeners
      for (const [frameId, { win }] of mounted) {
        if (ev.source === win) notify(listeners, frameId)
      }
    } else if ('reqId' in message && typeof message.reqId === 'number' && message.type !== 'doop:settle-result') {
      finishRequest(ev.source, message.type, message.reqId, message)
    }
    if (!ev.source) return
    /* a subscription dropped by an earlier handler hears nothing more */
    for (const sub of subscribersOf(ev.source)) {
      if (subscriptions.has(sub) && sub.from() === ev.source) sub.handler(message)
    }
  })
}

/* A frame's window carries whatever its own scripts post, so what is not a
   `doop:*` message is no runtime's. Past its name a message has the shape
   protocol.ts gives it: the runtime's word, as it always was. */
function frameMessage(data: unknown): FrameMessage | null {
  if (typeof data !== 'object' || data === null) return null
  const type = (data as { type?: unknown }).type
  return typeof type === 'string' && type.startsWith('doop:') ? (data as FrameMessage) : null
}

function finishRequest(source: MessageEventSource | null, type: string, reqId: number, reply: FrameMessage) {
  const ask = pending.get(reqId)
  if (!ask || ask.replyType !== type || source !== ask.win) return
  pending.delete(reqId)
  ask.resolve(reply)
}

/** Arrives on the same private port as the edits undo is waiting for. */
export function finishFrameSettle(win: Window, reqId: number) {
  finishRequest(win, 'doop:settle-result', reqId, { type: 'doop:settle-result', reqId })
}

/** Hear what the runtime in `from()`'s window posts: its events, and the
 *  replies to requests whoever sent them. `from` is read again when a window
 *  no subscription gave posts, so an iframe that has not loaded yet is heard
 *  once it has. */
export function onFrameMessage(
  from: () => Window | null | undefined,
  handler: (message: FrameMessage) => void,
): () => void {
  listen()
  const sub: FrameSubscription = { from, handler }
  subscriptions.add(sub)
  routes = null
  return () => {
    subscriptions.delete(sub)
    routes = null
  }
}

/** Tell a frame's runtime something; nothing happens without a window. A
 *  frame is a sandboxed srcdoc with an opaque origin, so the target is '*'. */
export function postToFrame(win: Window | null | undefined, message: EditorMessage, transfer?: Transferable[]) {
  if (!win) return
  if (transfer) win.postMessage(message, '*', transfer)
  else win.postMessage(message, '*')
}

export function registerFrameWindow(
  frameId: string,
  win: Window,
  session: Omit<MountedFrame, 'win'> = {
    ask: (type, payload, options) => askFrameWindow(win, type, payload, options?.timeout),
    show: () => Promise.resolve(false),
  },
) {
  mounted.set(frameId, { win, ...session })
  if (outlines) postToFrame(win, { type: 'doop:outlines', on: true })
  frameChanged(frameId)
}

export function unregisterFrameWindow(frameId: string, win: Window) {
  if (mounted.get(frameId)?.win !== win) return
  mounted.delete(frameId)
  heldWindows.delete(win)
}

/** Have the frame show the canvas's document: the store runs ahead of what a frame shows, and of a frame just made,
 *  which first has to open. True once it does, false when it does not in time. */
export async function showFrameDocument(frameId: string): Promise<boolean> {
  if (!mounted.has(frameId)) await frameRegistered(frameId)
  return mounted.get(frameId)?.show() ?? false
}

/** Until the frame's runtime is there, or no answer from it could still come in time. */
function frameRegistered(frameId: string): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      window.clearTimeout(late)
      off()
      resolve()
    }
    const late = window.setTimeout(done, REPLY_TIMEOUT_MS)
    const off = onFrameChange(frameId, done)
  })
}

/** Re-read after the runtime registers, renders HTML, is edited or loads font
 *  faces. Store updates can precede the frame's throttled render. */
export function onFrameChange(frameId: string, cb: () => void): () => void {
  return subscribe(changeListeners, frameId, cb)
}

/** Tell those listening that the document in a frame is another now. */
export function frameChanged(frameId: string) {
  notify(changeListeners, frameId)
}

function notify(listeners: Map<string, Set<() => void>>, frameId: string) {
  listeners.get(frameId)?.forEach((cb) => cb())
}

/** Re-read when the text selected inside an edited element changes: the
 *  Design panel's text fields show and edit the selected run. */
export function onTextSelection(frameId: string, cb: () => void): () => void {
  return subscribe(selectionListeners, frameId, cb)
}

function subscribe(listeners: Map<string, Set<() => void>>, frameId: string, cb: () => void): () => void {
  listen()
  const set = listeners.get(frameId) ?? new Set()
  set.add(cb)
  listeners.set(frameId, set)
  return () => {
    set.delete(cb)
    if (set.size === 0) listeners.delete(frameId)
  }
}

/** Ask the frame's runtime and resolve with its reply: an answer about the
 *  document the canvas has now (`FrameSession.ask`), or null when the frame
 *  is not registered or gives none in time. */
export function requestFrame<K extends FrameRequestType>(
  frameId: string,
  type: K,
  payload: FrameRequests[K]['send'],
  options?: AskOptions,
): Promise<FrameReply<K> | null> {
  return mounted.get(frameId)?.ask(type, payload, options) ?? Promise.resolve(null)
}

/** Post `{ type, ...payload }` to a window the caller holds itself (its own
 *  iframe, a prototype screen): null when it never answers. Every
 *  request is numbered here, so two callers asking one frame the same
 *  question never take each other's answers. */
export function askFrameWindow<K extends FrameRequestType>(
  win: Window,
  type: K,
  payload: FrameRequests[K]['send'],
  timeoutMs = REPLY_TIMEOUT_MS,
): Promise<FrameReply<K> | null> {
  listen()
  nextReq += 1
  const reqId = nextReq
  return new Promise((resolve) => {
    /* resolved only with a message of this request's reply type (finishRequest checks it) */
    pending.set(reqId, { win, replyType: `${type}-result`, resolve: resolve as (reply: FrameMessage) => void })
    /* TypeScript cannot follow one `K` through the spread; `payload` is K's own fields */
    postToFrame(win, { ...payload, type, reqId } as EditorMessage)
    /* a frame that unloads mid-request would leave the promise hanging */
    window.setTimeout(() => {
      if (pending.delete(reqId)) resolve(null)
    }, timeoutMs)
  })
}

/* a snapshot reads every canvas and blob image; a big one takes longer than
   a hit test */
const SNAPSHOT_TIMEOUT_MS = 15_000

export interface FrameSnapshot {
  /** the live document with what an image export needs captured in (canvas
   *  pixels, picked image sources, CSSOM rules); null when the runtime
   *  could not read it all (a tainted canvas) */
  html: string | null
}

/** The frame's document as the runtime shows it, or null when the frame
 *  is not mounted. A mounted frame that does not answer in time counts as
 *  one that could not be read, never as unmounted: its saved HTML would
 *  render without what the runtime shows. */
export async function snapshotFrame(frameId: string): Promise<FrameSnapshot | null> {
  if (!mounted.has(frameId)) return null
  const reply = await requestFrame(frameId, 'doop:snapshot', {}, { timeout: SNAPSHOT_TIMEOUT_MS })
  return { html: typeof reply?.html === 'string' ? reply.html : null }
}

/* the runtime's replies carry the element summary under `info` */
function infoOf(reply: { info: ElementInfo | null } | null): ElementInfo | null {
  return reply && typeof reply.info === 'object' ? reply.info : null
}

/** What ⌥ measures from the picked elements: their boxes (the primary's
 *  first), the box around the primary, and what sits at the design point when
 *  that is none of them. */
export interface ElementMeasure {
  rects: ElementInfo['rect'][]
  parent: ElementInfo['rect']
  over: ElementInfo['rect'] | null
}

/** Null when the selector no longer resolves or the frame is not mounted. */
export async function measureElement(
  frameId: string,
  selector: string,
  at: { x: number; y: number },
  selected: string[],
): Promise<ElementMeasure | null> {
  const reply = await requestFrame(frameId, 'doop:measure', { selector, x: at.x, y: at.y, selected })
  return reply?.measure ?? null
}

/** Computed properties of the element, or null when the selector no longer resolves. */
export async function inspectElement(frameId: string, selector: string): Promise<ElementInfo | null> {
  return infoOf(await requestFrame(frameId, 'doop:inspect', { selector }))
}

export interface InspectedLayer {
  selector: string
  info: ElementInfo
}

export interface PickedLayerEdit {
  selector: string
  styles?: StylePatch
  geometry?: GeometryEdit
}

/** `inspectElement` for each of these layers, without the locked ones. */
export async function inspectLayers(frameId: string, selectors: string[]): Promise<InspectedLayer[] | null> {
  return (await requestFrame(frameId, 'doop:inspect-layers', { selectors }))?.layers ?? null
}

export type PanelEditPhase = 'apply' | 'begin' | 'preview' | 'commit' | 'cancel'

export async function editPickedLayers(frameId: string, targets: PickedLayerEdit[], phase: PanelEditPhase) {
  const reply = await requestFrame(frameId, 'doop:design-selection', { targets, phase })
  return reply?.layers
}

/** Write inline styles onto the element. The runtime saves the edited
 *  document through the frame's normal edit path and answers with the
 *  element's fresh properties. */
/** `uniformText` makes the patch's type the whole layer's: the inline runs
 *  under it drop their own values, and <b> / <i> / <u> runs their formatting. */
export async function styleElement(
  frameId: string,
  selector: string,
  styles: StylePatch,
  { uniformText = false }: { uniformText?: boolean } = {},
): Promise<ElementInfo | null> {
  return infoOf(await requestFrame(frameId, 'doop:style', { selector, styles, uniformText }))
}

/** The frame's own fill, as Figma's frame Fill: the root element that paints
 *  the frame's background (`body`, or `html` when only the root is painted),
 *  its computed color and the inline value the Fill field binds tokens on. */
export interface FrameFill {
  selector: 'body' | 'html'
  backgroundColor: string
  /** a single image fill, edited as an element's is */
  image: ElementInfo['image']
  backgroundImage?: string
  backgroundLayers?: Record<string, string>
  inline: Record<string, string>
  locked: boolean
}

/** Read the frame's fill, or null when the frame is not mounted. */
export async function readFrameFill(frameId: string): Promise<FrameFill | null> {
  const reply = await requestFrame(frameId, 'doop:root-fill', {})
  return reply && typeof reply.fill === 'object' ? reply.fill : null
}

/** Replace image content through the same live edit/undo path as styles;
 *  resolves with whether the frame took it. */
export async function replaceElementImage(
  frameId: string,
  selector: string,
  image: NonNullable<ElementInfo['image']>,
  url: string,
): Promise<boolean> {
  const reply = await requestFrame(frameId, 'doop:replace-image', { selector, image, url })
  return reply?.ok === true
}

/** One element with interactions, as the frame runtime reports it. */
export interface ScannedHotspot {
  selector: string
  rect: ElementInfo['rect']
  interactions: Interaction[]
}

/** Every element of the live document that carries prototype interactions,
 *  including ones a script created; empty when the frame is not mounted. */
export async function scanHotspots(frameId: string): Promise<ScannedHotspot[]> {
  const reply = await requestFrame(frameId, 'doop:proto-scan', {})
  return Array.isArray(reply?.items) ? reply.items : []
}

/** Preview a whole scrub locally, then save once or restore its original CSS.
 *  `followers` (a `begin` only) are the rest of a multi-pick: a `move` of the
 *  element carries them by the same delta, and a cancel puts them back too. */
export async function styleGesture(
  frameId: string,
  selector: string,
  phase: 'begin' | 'commit' | 'cancel',
  followers: string[] = [],
): Promise<ElementInfo | null> {
  return infoOf(await requestFrame(frameId, 'doop:style-gesture', { selector, phase, followers }))
}

/** Toggle a text format over whole layers, as ⌘B does with a text layer
 *  selected. Resolves with the layers' selectors afterwards (a paragraph
 *  turned list changes tag), or null when the frame did not format. */
export async function formatElementText(
  frameId: string,
  selectors: string[],
  command: TextFormatCommand,
): Promise<string[] | null> {
  const reply = await requestFrame(frameId, 'doop:text-format', { selectors, command })
  return Array.isArray(reply?.selectors) ? reply.selectors : null
}

/** The element's computed values for `properties`, or null when the selector
 *  no longer resolves or the frame is not mounted. `fromTextRun` reads them
 *  off the element's first text run instead, where a bold or italic run's
 *  formatting shows. */
export async function computedStyles(
  frameId: string,
  selector: string,
  properties: readonly string[],
  { fromTextRun = false }: { fromTextRun?: boolean } = {},
): Promise<Record<string, string> | null> {
  const reply = await requestFrame(frameId, 'doop:computed', { selector, properties: [...properties], fromTextRun })
  return reply && reply.values && typeof reply.values === 'object' ? reply.values : null
}

/** ⌘Y: draw every mounted frame (and any frame mounted later) as outlines.
 *  Nothing is saved. */
export function setOutlines(on: boolean) {
  outlines = on
  for (const { win } of mounted.values()) postToFrame(win, { type: 'doop:outlines', on })
}

/* the frames told to hold their animations while the canvas zooms (setFramesHeld) */
const heldWindows = new Set<Window>()

/** While the canvas zooms: hold the animations of every mounted frame that
 *  animates (the frame runtime's hold.ts) still, or let them go on from where
 *  they stopped. Called on every zoom step, so a frame mounted or animating
 *  mid-zoom is held from the next one. Nothing is saved. */
export function setFramesHeld(on: boolean) {
  if (on) {
    for (const { win } of mounted.values()) {
      if (!animating.has(win) || heldWindows.has(win)) continue
      heldWindows.add(win)
      postToFrame(win, { type: 'doop:hold', on: true })
    }
    return
  }
  for (const win of heldWindows) postToFrame(win, { type: 'doop:hold', on: false })
  heldWindows.clear()
}
