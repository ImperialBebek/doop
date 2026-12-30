import { committing } from '../db/writes/commitQueue.ts'
import { RetryLaterError } from '../lib/retryLater.ts'
import type { Canvas, Frame } from '../../shared/types.ts'
import { canvasPages, framePageId, pageFrames } from '../../shared/pages.ts'
import { htmlLoaded, unloadHtml } from './frames/frameHtml.ts'
import * as persist from '../db/persist.ts'

/** Pages, and frames wherever they are: what a write or a drawing reads. */
export type PageScope = { pages: readonly string[]; frames: readonly string[] }

/** What `store.hold` keeps in memory: the whole canvas, or a scope's pages. */
export type HoldScope = 'all' | PageScope

/** Reads per load while frames move onto its pages or component edits invalidate reads. */
const MAX_LOAD_PASSES = 3

/** The caller can try again once the canvas settles. */
export class CanvasLoadConflict extends RetryLaterError {
  constructor() {
    super('The canvas changed while loading. Please try again.')
    this.name = 'CanvasLoadConflict'
  }
}

/** canvases remembered as having no row (`absent`), at most */
const MAX_ABSENT = 1_000

/** The frames a load asks for: every frame on `pageIds`, and `frameIds`. */
export function framesOf(canvas: Canvas, pageIds: readonly string[] | 'all', frameIds: readonly string[]): Frame[] {
  if (pageIds === 'all') return canvas.frames
  const pages = new Set(pageIds)
  const ids = new Set(frameIds)
  return canvas.frames.filter((frame) => ids.has(frame.id) || pages.has(framePageId(canvas, frame)))
}

interface CanvasHost {
  canvas(id: string): Canvas | undefined
  frame(id: string): Frame | undefined
  adopt(canvas: Canvas): void
  open(id: string): Promise<Canvas | undefined>
  loadContent(id: string): Promise<void>
  /** Undefined when the canvas is open. */
  openDesign(id: string, pages: readonly string[] | 'all', frames: readonly string[]): Promise<void> | undefined
  fetchHtml(id: string, frames: readonly string[]): Promise<void>
  loaded(canvas: Canvas, read: boolean): void
  lastPageDropped(canvas: Canvas): void
}

/** One source of truth for which canvases and pages are in use. Loading and
 * eviction share the same counters. The store owns frame contents and the
 * final decision about retaining linked libraries. */
export class CanvasLifecycle {
  private readonly host: CanvasHost
  constructor(host: CanvasHost) {
    this.host = host
  }

  /** canvases opened or made -> when last opened; what the idle drop looks at */
  private canvasUsed = new Map<string, number>()
  /** reads of canvases not in memory, so a second open waits for the first */
  private opening = new Map<string, Promise<Canvas | undefined>>()
  /** canvases an open found no row of -> when, so a lookup of one answers "none"
   *  rather than throwing; forgotten once idle */
  private absent = new Map<string, number>()
  /** the same for canvases deleted here, which are not read again: their rows may be on their way out */
  private deleted = new Map<string, number>()
  /** is anyone connected to the canvas's room, whatever page they look at (wired by index.ts) */
  roomOpen: (canvasId: string) => boolean = () => false
  /** canvases with frame HTML in memory -> each page read -> when it was last used */
  private pagesUsed = new Map<string, Map<string, number>>()
  /** frames whose HTML is being read -> that read, so a second load waits for it */
  private reading = new Map<string, Promise<void>>()
  /** loads in flight per canvas: a canvas being read is never dropped meanwhile */
  private loads = new Map<string, number>()
  /** what agent runs, jobs and requests are working on, per canvas */
  private holds = new Map<string, HoldScope[]>()
  /** rooms, agents and streams the store cannot see (wired by index.ts): true
   *  when the whole canvas is in use, else the pages people are looking at */
  inUse: (canvasId: string) => boolean | ReadonlySet<string> = () => false
  /** told when a page's frame HTML leaves memory (wired by index.ts: the room) */
  pageDropped: (canvasId: string, pageId: string) => void = () => {}

  /** Read a canvas that is not in memory, once however many ask. */
  readIn(canvasId: string): Promise<Canvas | undefined> {
    if (this.deleted.has(canvasId)) return Promise.resolve(undefined)
    let reading = this.opening.get(canvasId)
    if (!reading) {
      /* asked again: a row may have been made since the last open found none */
      this.absent.delete(canvasId)
      reading = persist
        .readCanvas(canvasId)
        .then((read) => {
          /* made meanwhile, or read by an open that started before a drop */
          const held = this.host.canvas(canvasId)
          if (held) return held
          /* none, or deleted while it was read */
          if (!read || this.deleted.has(canvasId)) {
            this.noteAbsent(canvasId)
            return undefined
          }
          this.host.adopt(read)
          this.useCanvas(canvasId)
          return read
        })
        .finally(() => this.opening.delete(canvasId))
      this.opening.set(canvasId, reading)
    }
    return reading
  }

  /** The canvas counts as used now, for the idle drop. */
  useCanvas(canvasId: string, at = Date.now()) {
    this.canvasUsed.set(canvasId, at)
  }

  /** A canvas with no row, so a lookup of it answers "none". */
  noteAbsent(canvasId: string) {
    this.absent.delete(canvasId)
    this.absent.set(canvasId, Date.now())
    const oldest = this.absent.keys().next()
    if (this.absent.size > MAX_ABSENT && !oldest.done) this.absent.delete(oldest.value)
  }

  noteDeleted(canvasId: string) {
    this.deleted.set(canvasId, Date.now())
  }

  isAbsent(id: string) {
    return this.absent.has(id) || this.deleted.has(id)
  }

  /** It was not deleted after all. */
  restoreCanvas(id: string) {
    this.deleted.delete(id)
  }

  forgetCanvas(id: string) {
    this.canvasUsed.delete(id)
  }

  /** A journaled deletion may have to put back the original last-use times. */
  detachPages(id: string) {
    const used = this.pagesUsed.get(id)
    this.pagesUsed.delete(id)
    return () => {
      if (used) this.pagesUsed.set(id, used)
    }
  }

  async loadPages(
    canvasId: string,
    pageIds: readonly string[] | 'all',
    frameIds: readonly string[] = [],
  ): Promise<Canvas | undefined> {
    if (!this.host.canvas(canvasId) && !(await this.host.open(canvasId))) return undefined
    this.startLoad(canvasId)
    try {
      /* what frames are rendered from comes first: a stored frame's references are written
         out from the canvas's components as it is taken into memory (`wakeHtml`) */
      await this.host.loadContent(canvasId)
      const opening = this.host.openDesign(canvasId, pageIds, frameIds)
      if (opening) await opening
      let read = !!opening
      /* A write can move another frame onto these pages or invalidate a worker
         result. Check the current scope even after the last read. */
      for (let pass = 0; ; pass++) {
        const canvas = this.host.canvas(canvasId)
        if (!canvas) return undefined
        const missing = framesOf(canvas, pageIds, frameIds).filter((frame) => !htmlLoaded(frame))
        if (!missing.length) {
          this.touchPages(canvasId, this.pagesOf(canvas, pageIds, frameIds))
          this.host.loaded(canvas, read)
          return canvas
        }
        if (pass === MAX_LOAD_PASSES) throw new CanvasLoadConflict()
        await this.readHtml(
          canvasId,
          missing.map((frame) => frame.id),
        )
        read = true
      }
    } finally {
      this.endLoad(canvasId)
    }
  }

  /** Count `work` as a load of the canvas until it settles. */
  async loading<T>(canvasId: string, work: Promise<T>): Promise<T> {
    this.startLoad(canvasId)
    try {
      return await work
    } finally {
      this.endLoad(canvasId)
    }
  }

  /** A load of the canvas began: nothing drops it, nor any of its pages, until it ends. */
  private startLoad(canvasId: string) {
    this.loads.set(canvasId, (this.loads.get(canvasId) ?? 0) + 1)
  }

  private endLoad(canvasId: string) {
    const left = (this.loads.get(canvasId) ?? 1) - 1
    if (left > 0) this.loads.set(canvasId, left)
    else this.loads.delete(canvasId)
  }

  /** The pages a load counts as used: the ones it names and the ones its frames are on. */
  private pagesOf(canvas: Canvas, pageIds: readonly string[] | 'all', frameIds: readonly string[]): string[] {
    if (pageIds === 'all') return canvasPages(canvas).map((page) => page.id)
    const pages = new Set(pageIds)
    for (const id of frameIds) {
      const frame = this.host.frame(id)
      if (frame?.canvasId === canvas.id) pages.add(framePageId(canvas, frame))
    }
    return [...pages]
  }

  touchPages(canvasId: string, pageIds: readonly string[], at = Date.now()) {
    let used = this.pagesUsed.get(canvasId)
    if (!used) this.pagesUsed.set(canvasId, (used = new Map<string, number>()))
    for (const pageId of pageIds) used.set(pageId, at)
  }

  /** Read these frames' HTML, once: a frame another load is reading already is waited for. */
  private async readHtml(canvasId: string, frameIds: readonly string[]) {
    const waits: Promise<void>[] = []
    const fresh: string[] = []
    for (const id of frameIds) {
      const pending = this.reading.get(id)
      if (pending) waits.push(pending)
      else fresh.push(id)
    }
    if (fresh.length) {
      const read = this.host.fetchHtml(canvasId, fresh)
      for (const id of fresh) this.reading.set(id, read)
      const done = () => {
        for (const id of fresh) if (this.reading.get(id) === read) this.reading.delete(id)
      }
      void read.then(done, done)
      waits.push(read)
    }
    await Promise.all(waits)
  }

  /** Keep what an agent run, job or request works on in memory: the whole
   *  canvas, or the pages (and the pages of the frames) `scope` names. Call the
   *  returned function when done: those pages count as used then, and only
   *  those, so work on one page never keeps the others. Load what it needs first. */
  hold(canvasId: string, scope: HoldScope = 'all'): () => void {
    const held = this.holds.get(canvasId) ?? []
    held.push(scope)
    this.holds.set(canvasId, held)
    let released = false
    return () => {
      if (released) return
      released = true
      const left = this.holds.get(canvasId) ?? []
      const at = left.indexOf(scope)
      if (at >= 0) left.splice(at, 1)
      if (!left.length) this.holds.delete(canvasId)
      const used = this.pagesUsed.get(canvasId)
      const canvas = this.host.canvas(canvasId)
      /* the canvas was in use until now, so its idle wait starts here */
      if (canvas && this.canvasUsed.has(canvasId)) this.useCanvas(canvasId)
      if (!used || !canvas) return
      this.touchPages(
        canvasId,
        this.scopePages(canvas, scope).filter((pageId) => used.has(pageId)),
      )
    }
  }

  /** The pages a hold keeps. */
  private scopePages(canvas: Canvas, scope: HoldScope): string[] {
    return scope === 'all'
      ? canvasPages(canvas).map((page) => page.id)
      : this.pagesOf(canvas, scope.pages, scope.frames)
  }

  /** The pages of a canvas nothing may drop now: true for all of them (a load
   *  in flight, a hold on the whole canvas, an agent or a stream on it), else
   *  the ones held or looked at. */
  private pinnedPages(canvas: Canvas): true | Set<string> {
    if (this.loads.has(canvas.id)) return true
    const inUse = this.inUse(canvas.id)
    if (inUse === true) return true
    const pinned = new Set(inUse || [])
    for (const scope of this.holds.get(canvas.id) ?? []) {
      if (scope === 'all') return true
      for (const pageId of this.scopePages(canvas, scope)) pinned.add(pageId)
    }
    return pinned
  }

  /** Is the canvas still in use: a page of it in memory, something reading, holding or using it (a
   *  room, an agent, a stream), or a change of it on its way to Postgres? What is kept with an open
   *  canvas waits until it is not. */
  isBusy(canvasId: string): boolean {
    if (committing(canvasId) || this.pagesUsed.has(canvasId)) return true
    if (this.loads.has(canvasId) || this.holds.has(canvasId)) return true
    const inUse = this.inUse(canvasId)
    return inUse === true || (!!inUse && inUse.size > 0)
  }

  evictIdlePages(idleMs: number, now: number) {
    let evicted = 0
    for (const canvasId of [...this.pagesUsed.keys()])
      evicted += this.evictPages(canvasId, (usedAt) => now - usedAt >= idleMs, now)
    return evicted
  }

  /** Drop the pages of a canvas `idle` picks, unless held, in use or waiting
   *  on a commit or a frame write; returns how many were dropped. */
  private evictPages(canvasId: string, idle: (usedAt: number) => boolean, now: number): number {
    const canvas = this.host.canvas(canvasId)
    const used = this.pagesUsed.get(canvasId)
    if (!canvas || !used) {
      this.pagesUsed.delete(canvasId)
      return 0
    }
    /* the frames it changed are queued for saving once it is stored */
    if (committing(canvasId)) return 0
    /* frames that came into memory some other way (a frame moved onto a page,
       a component's main read with a write) count their page as used now */
    for (const frame of canvas.frames) {
      const pageId = framePageId(canvas, frame)
      if (!used.has(pageId) && htmlLoaded(frame)) used.set(pageId, now)
    }
    const pinned = this.pinnedPages(canvas)
    let dropped = 0
    for (const [pageId, usedAt] of used) {
      /* in use counts as used: the idle wait starts when the last one leaves */
      if (pinned === true || pinned.has(pageId)) {
        used.set(pageId, now)
        continue
      }
      if (!idle(usedAt) || !this.dropPage(canvas, pageId)) continue
      used.delete(pageId)
      dropped++
      this.pageDropped(canvasId, pageId)
    }
    if (!used.size) {
      this.pagesUsed.delete(canvasId)
      this.host.lastPageDropped(canvas)
    }
    return dropped
  }

  /** Unload one page's frame HTML, unless a frame on it waits on a write; true if it was dropped. */
  private dropPage(canvas: Canvas, pageId: string): boolean {
    const frames = pageFrames(canvas, pageId).filter(htmlLoaded)
    const unsaved = frames.filter((frame) => persist.frameWritePending(frame.id))
    if (unsaved.length) {
      /* idle with unsaved frames means a write failed: try it again */
      for (const frame of unsaved) persist.retryFrameWrite(frame)
      return false
    }
    for (const frame of frames) unloadHtml(frame)
    return true
  }

  idleCanvases(idleMs: number, now: number, retained: (canvas: Canvas) => boolean): Canvas[] {
    for (const gone of [this.absent, this.deleted])
      for (const [canvasId, at] of gone) if (now - at >= idleMs) gone.delete(canvasId)
    const idle: Canvas[] = []
    for (const [canvasId, usedAt] of this.canvasUsed) {
      const canvas = this.host.canvas(canvasId)
      if (!canvas) {
        this.canvasUsed.delete(canvasId)
        continue
      }
      if (now - usedAt < idleMs || this.isBusy(canvasId) || this.roomOpen(canvasId)) continue
      if (retained(canvas)) continue
      if (persist.canvasWritesPending(canvas)) continue
      idle.push(canvas)
    }

    return idle
  }

  /** Every canvas something opened, loaded or holds. */
  residentIds() {
    return new Set([...this.canvasUsed.keys(), ...this.pagesUsed.keys(), ...this.holds.keys()])
  }

  *pageCounts() {
    for (const [id, used] of this.pagesUsed) yield [id, used.size] as const
  }

  stats() {
    let pages = 0
    for (const used of this.pagesUsed.values()) pages += used.size
    return {
      loaded: this.pagesUsed.size,
      pages,
      loading: this.loads.size,
      held: this.holds.size,
    }
  }
}
