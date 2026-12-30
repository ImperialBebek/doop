import { syncMarkerIn } from './syncMarker.ts'
import { isCanvasElementHtml } from '../../../shared/canvasPreview.ts'
import { instanceCounts } from '../../../shared/componentCommands.ts'
import type { ComponentDef } from '../../../shared/components.ts'
import { normalizeFrameFields, type FrameFields } from '../../../shared/frameFields.ts'
import type { SourceHtml } from '../../../shared/frameHtml.ts'
import type { FrameMap } from '../../../shared/frameMap.ts'
import { RenderCache } from '../../../shared/renderCache.ts'
import type { Frame, WireFrame } from '../../../shared/types.ts'
import { currentOperation } from '../workBudget.ts'
import { noteWriteOut } from './writeOutGuard.ts'

/**
 * A frame's `html` is the one field the server does not keep for every
 * canvas: boot reads frames without it, and `store.loadPages` fills it in per
 * page when something needs the page (see store.ts). Until then the
 * property is an accessor that throws on read, so a code path that forgot to
 * load fails loudly instead of seeing an empty design and saving it back.
 * Assigning `html` always works: a write replaces the whole document, so it
 * needs nothing loaded first.
 */

export class FrameHtmlNotLoadedError extends Error {
  readonly frameId: string
  readonly canvasId: string

  constructor(frameId: string, canvasId: string) {
    super(
      `frame ${frameId}'s HTML was read before its page of canvas ${canvasId} was loaded — await store.loadPages (or store.load) at the entry point`,
    )
    this.frameId = frameId
    this.canvasId = canvasId

    this.name = 'FrameHtmlNotLoadedError'
  }
}

/** Called on every read of an unloaded frame's html, so the store can start
 *  loading that frame's page and a retry succeeds. */
let onMiss: (canvasId: string, frameId: string) => void = () => {}

export function setHtmlMissHandler(handler: (canvasId: string, frameId: string) => void) {
  onMiss = handler
}

// The descriptor is the version. Journal rollback can reinstate it
// without rendering, and a plain assignment always retires the source.
const views = new RenderCache(16 * 1024 * 1024, 256)
interface Resident {
  source: SourceHtml
  key: symbol
  // A deferred component refresh only has a sizing estimate until its first verified render.
  size: number | ReturnType<typeof htmlOverview>
  digest?: string
  defs?: readonly ComponentDef[]
}
const readers = new WeakMap<() => string, Resident>()

export function resident(frame: Pick<WireFrame, 'html'>) {
  const get = Object.getOwnPropertyDescriptor(frame, 'html')?.get
  return get && readers.get(get)
}

// SHA-256 of the verified expansion (UTF-16LE), available without invoking the getter.
export function residentDigest(frame: WireFrame) {
  return resident(frame)?.digest
}

export function residentSource(frame: WireFrame) {
  return resident(frame)?.source
}

/** Capture these from the expanded view while it is available. The compact source
 * may have a different length or hide a marker inside a component. */
function htmlOverview(html: string) {
  return {
    length: html.length,
    empty: html.trim().length === 0,
    syncMarker: syncMarkerIn(html),
    canvasElement: isCanvasElementHtml(html),
  }
}

export function residentOverview(frame: Pick<WireFrame, 'html'>) {
  const size = resident(frame)?.size ?? largeReader(frame)?.overview
  return typeof size === 'number' ? undefined : size
}

/** Is a loaded frame a standalone shape? Asked of every frame of a canvas after each write to it. */
export function isCanvasElement(frame: Frame): boolean {
  return residentOverview(frame)?.canvasElement ?? isCanvasElementHtml(frame.html)
}

/** For accounting and worker sizing only. A pending refresh can give an
 * estimate here. Agent summaries always report the exact rendered length. */
export function loadedHtmlLength(frame: Frame) {
  const size = resident(frame)?.size
  return typeof size === 'number' ? size : ((size ?? largeReader(frame)?.overview)?.length ?? frame.html.length)
}

// A plain frame has no resident descriptor. Issue an opaque key lazily so
// derived indexes need not retain the frame, its document or its components.
const versions = new WeakMap<Frame, { html: string; key: symbol }>()

export function htmlKey(frame: Frame): symbol {
  const compact = resident(frame)
  if (compact) return compact.key
  const large = largeReader(frame)
  if (large) return large.key
  const html = frame.html
  const version = versions.get(frame)
  if (version?.html === html) return version.key
  const key = Symbol()
  versions.set(frame, { html, key })
  return key
}

export function forgetView(frame: Frame) {
  versions.delete(frame)
  const current = resident(frame)
  if (current) views.delete(current.key)
  const large = largeReader(frame)
  if (large) largeViews.delete(large.key)
}

export function setResidentSource(
  frame: Frame,
  source: SourceHtml,
  render: (entry: Resident) => string,
  initial: string | number,
  digest?: string,
  defs?: readonly ComponentDef[],
) {
  forgetView(frame)
  const key = Symbol()
  // A verified cold read already paid for the first expansion. Reuse it for
  // the join that caused the load, within the usual bounded cache.
  if (typeof initial === 'string') views.read(key, () => initial)
  const size = typeof initial === 'string' ? htmlOverview(initial) : initial
  const entry: Resident = { source, key, size, digest, defs }
  const get = () =>
    views.read(key, () => {
      const html = render(entry)
      if (typeof entry.size === 'number') entry.size = entry.digest ? htmlOverview(html) : html.length
      return noteWriteOut(html, currentOperation()?.name)
    })
  readers.set(get, entry)
  Object.defineProperty(frame, 'html', {
    enumerable: true,
    configurable: true,
    get,
    set(this: Frame, html: string) {
      setHtml(this, html)
    },
  })
}

/** The source of each large frame lined up with its HTML (server/canvas/frames/frameMaps.ts keeps them). */
export const frameMaps = new WeakMap<Frame, FrameMap>()

/* Large frames have a cache of their own: one of them would push out every small one. Its size is
   counted at two bytes a character, and a document of Latin letters alone takes one: about 32 MB
   as a rule. A document over its size is written out for each read. */
const largeViews = new RenderCache(64 * 1024 * 1024, 128)
interface Large {
  key: symbol
  overview: ReturnType<typeof htmlOverview>
  instances: ReadonlyMap<string, number>
  otherReferences: boolean
}
const largeReaders = new WeakMap<() => string, Large>()

/* apart from `setRenderedHtml`: functions made in one call share what any of them uses, so the
   frame's getter would hold on to the HTML this one is given */
function keepView(key: symbol, html: string) {
  largeViews.read(key, () => html)
}

/** The frame's HTML as a worker wrote it out, for whoever reads it next. */
export function keepWrittenHtml(frame: Frame, html: string) {
  const large = largeReader(frame)
  if (large) keepView(large.key, html)
}

/** Let go of the HTML of a loaded frame that `render` writes out again to the character. Answers
 *  what reads it from now on: the frame's `html`, and its map. The frame shows what it did, so it keeps
 *  its version: work under way on it stands. */
export function setRenderedHtml(frame: Frame, html: string, render: () => string): () => string {
  const key = htmlKey(frame)
  forgetView(frame)
  keepView(key, html)
  const get = () => largeViews.read(key, () => noteWriteOut(render(), currentOperation()?.name))
  largeReaders.set(get, {
    key,
    overview: htmlOverview(html),
    instances: instanceCounts(html),
    otherReferences: /data-doop-component=|data-doop-lost-use=|<doop-use\b/i.test(html),
  })
  Object.defineProperty(frame, 'html', {
    enumerable: true,
    configurable: true,
    get,
    set(this: Frame, next: string) {
      setHtml(this, next)
    },
  })
  return get
}

function largeReader(frame: Pick<WireFrame, 'html'>) {
  const get = Object.getOwnPropertyDescriptor(frame, 'html')?.get
  return get && largeReaders.get(get)
}

/** Is the frame's HTML in memory, or short enough to write out for whoever asks? */
export function htmlAtHand(frame: Frame, longest: number): boolean {
  if (loadedHtmlLength(frame) <= longest) return true
  const compact = resident(frame)
  return compact ? views.has(compact.key) : renderedAtHand(Object.getOwnPropertyDescriptor(frame, 'html')?.get, longest)
}

/** The same of what `read` writes out (`setRenderedHtml`), which its frame may have moved on from. */
export function renderedAtHand(read: (() => string) | undefined, longest: number): boolean {
  const large = read && largeReaders.get(read)
  return !large || large.overview.length <= longest || largeViews.has(large.key)
}

export function mentionsAny(frame: Frame, ids: readonly string[]): boolean {
  if (!ids.length) return false
  const large = largeReader(frame)
  if (large) return large.otherReferences || ids.some((id) => large.instances.has(id))
  const compact = resident(frame)
  if (compact) return !compact.defs || compact.defs.some((def) => ids.includes(def.id))
  const html = frame.html
  return ids.some((id) => html.includes(id)) || html.includes('data-doop-lost-use=') || html.includes('<doop-use ')
}

/** How many instances of each component a frame shows, nested ones included. */
export function instancesShown(frame: Frame): ReadonlyMap<string, number> {
  return largeReader(frame)?.instances ?? instanceCounts(frame.html)
}

/** Is the frame's HTML what `read` writes out (`setRenderedHtml`)? */
export function readsThrough(frame: Frame, read: () => string): boolean {
  return Object.getOwnPropertyDescriptor(frame, 'html')?.get === read
}

export function setHtml(frame: Frame, html: string) {
  forgetView(frame)
  Object.defineProperty(frame, 'html', { value: html, writable: true, enumerable: true, configurable: true })
}

export function unloadHtml(frame: Frame) {
  forgetView(frame)
  frameMaps.delete(frame)
  Object.defineProperty(frame, 'html', {
    enumerable: true,
    configurable: true,
    get() {
      onMiss(frame.canvasId, frame.id)
      throw new FrameHtmlNotLoadedError(frame.id, frame.canvasId)
    },
    set(html: string) {
      setHtml(frame, html)
    },
  })
}

export function htmlLoaded(frame: Frame): boolean {
  const descriptor = Object.getOwnPropertyDescriptor(frame, 'html')
  return descriptor !== undefined && ('value' in descriptor || rendersOnRead(frame))
}

/** Is the frame held as its references, small or large, its HTML written out when it is read? What
 *  reads many of those at once has them written out first (server/canvas/frames/writeOut.ts). */
export function rendersOnRead(frame: Pick<WireFrame, 'html'>): boolean {
  return !!resident(frame) || !!largeReader(frame)
}

/** A standalone copy of a frame carrying `html`, for a render of one frame
 *  whose canvas is not loaded. Spreading the frame would read its html. */
export function withHtml(frame: Frame, html: string): Frame {
  const copy = {} as Frame
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(frame))) {
    if (key !== 'html') Object.defineProperty(copy, key, descriptor)
  }
  setHtml(copy, html)
  return copy
}

/** The frame as it stands, for something said of it later. HTML in memory is taken along, since the
 *  frame's next write lets go of it; any other is written out when it is read, as the frame's is. */
export function frameAsItStands<F extends WireFrame>(frame: F): F {
  if (carriesHtml(frame) && htmlAtHand(frame as WireFrame as Frame, 0))
    return withHtml(frame as WireFrame as Frame, frame.html!) as WireFrame as F
  return Object.defineProperties({} as F, Object.getOwnPropertyDescriptors(frame))
}

/** A frame's fields without `html`, for a room message to a browser that has
 *  not loaded the frame's page. Never reads the html, loaded or not. */
export function frameMeta(frame: WireFrame): WireFrame {
  const meta: Record<string, unknown> = {}
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(frame))) {
    if (key !== 'html' && 'value' in descriptor) meta[key] = descriptor.value
  }
  return meta as WireFrame
}

/** A frame's fields as the shared commands read them. Never reads the html, loaded or not. */
export function frameFields(frame: Frame): FrameFields {
  const { rendered: _rendered, ...fields } = frameMeta(frame)
  return normalizeFrameFields(fields)
}

/** The frame carries its html: a loaded frame, or a copy made with it. */
export function carriesHtml(frame: WireFrame): boolean {
  const descriptor = Object.getOwnPropertyDescriptor(frame, 'html')
  return (
    descriptor !== undefined && ('value' in descriptor ? typeof descriptor.value === 'string' : rendersOnRead(frame))
  )
}
