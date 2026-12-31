import { nanoid } from 'nanoid'
import { markRenderRev, rendersSame, type ComponentDef } from '../../shared/components.ts'
import type { DesignToken } from '../../shared/designTokens.ts'
import type { NewFrameFields } from '../../shared/frameCommands.ts'
import {
  fieldsAfter,
  isDesignChange,
  newFrameFields,
  nextVersion,
  type FrameChanges,
  type FrameFields,
} from '../../shared/frameFields.ts'
import { byStack } from '../../shared/frameStack.ts'
import { canvasPages, framePageId, pageFrames } from '../../shared/pages.ts'
import { byTokenOrder, tokenChanges } from '../../shared/tokenState.ts'
import type { Canvas, CanvasPageInfo, CanvasSection, Frame, GuidelineDoc } from '../../shared/types.ts'
import * as persist from '../db/persist.ts'
import {
  afterCommit,
  atCommit,
  detached,
  recordUndo,
  requireBoundary,
  storeRow,
  transaction,
} from '../db/writes/journal.ts'
import type { RowBatch } from '../db/writes/rowBatch.ts'
import { InputError } from '../http/inputError.ts'
import { accessWrite } from '../workspaces/accessReads.ts'
import { broadcast, resolveActor } from './actions/effects.ts'
import { noteRefsUnknown, refsHtmlLoaded } from './actor/actorRefs.ts'
import { markSectionRevision, sectionRevision } from '../db/pageRevisions.ts'
import { requireFeeder } from './actor/actorWriters.ts'
import { backendFor, placeCanvas, type CanvasMemory } from './canvasBackend.ts'
import { contentLoaded, setContentMissHandler } from './canvasContent.ts'
import { CanvasLifecycle, type HoldScope, type PageScope, framesOf } from './canvasLifecycle.ts'
import { CanvasPreviews } from './canvasPreviews.ts'
import { forgetCounts } from './components/componentUsage.ts'
import { RevisionLoads } from './components/revisionLoads.ts'
import { ContentLoads } from './contentLoads.ts'
import type { ResidentRefresh } from './frames/compactResident.ts'
import { contentOf, noteContent, noteUndone, type ContentWriter } from './frames/contentVersion.ts'
import {
  forgetView,
  frameFields,
  htmlLoaded,
  loadedHtmlLength,
  setHtml,
  setHtmlMissHandler,
  unloadHtml,
} from './frames/frameHtml.ts'
import { keepFrameMap } from './frames/frameMaps.ts'
import { needsWaking, wakeFrame, type ReadIds, type WakeReport } from './frames/frameRest.ts'
import { takeWoken, wakeOnWorker } from './frames/frameWaking.ts'
import { checkPropertyCommit } from './frames/propertyCommit.ts'
import { noteStoredLength } from './frames/storedText.ts'
import {
  THEMES_DEPENDENCY,
  bumpStyle,
  componentDependency,
  forgetStyleVersions,
  tokenDependency,
} from './frames/styleVersion.ts'
import { rememberFields } from './ownChange.ts'
import { withSections } from './pageSections.ts'

export type { HoldScope } from './canvasLifecycle.ts'

export const MAX_PAGES = 100

export class PageLimitError extends InputError {
  constructor() {
    super(`A canvas holds at most ${MAX_PAGES} pages.`)
  }
}

export class CanvasNotLoadedError extends Error {
  readonly canvasId: string

  constructor(canvasId: string) {
    super(`canvas ${canvasId} was looked up before it was loaded: await store.open at the entry point`)
    this.canvasId = canvasId

    this.name = 'CanvasNotLoadedError'
  }
}

/** Hold the canvas without pinning any frame HTML. */
export const NO_PAGES: HoldScope = { pages: [], frames: [] }

type FramePatch = FrameChanges & { html?: string }

/** Send explicit clears for previously set flags and approvals so clients can remove them. */
function unsetFields({ hidden, locked, approval }: Frame) {
  return {
    rotation: undefined,
    ...(hidden && { hidden: false }),
    ...(locked && { locked: false }),
    ...(approval && { approval: null }),
  }
}

/**
 * Open the canvas before synchronous reads. Load HTML and history separately as needed. Journaled edits change
 * memory immediately and defer persistence until commit.
 *
 * Who can open a canvas is changed in canvasSharing.ts, its pages, guides and name in canvasSettings.ts, its style
 * guides in canvasGuidelines.ts; canvasCopies.ts copies one.
 */
class Store {
  canvases = new Map<string, Canvas>()
  private frameIndex = new Map<string, string>() // frameId -> canvasId
  private actorFeeding: (canvasId: string) => boolean = () => false

  private readonly memory: CanvasMemory = {
    canvas: (id) => this.canvases.get(id),
    frame: (id) => this.getFrame(id),
    setFrames: (canvas, frames, unread) => this.setFrames(canvas, frames, unread),
    setSections: (canvasId, pageId, sections, revision) => this.setSections(canvasId, pageId, sections, revision),
    takeHtml: (frame, stored, keepUpgrade) => this.takeStoredHtml(frame, stored, keepUpgrade),
    readRevisionsFor: (canvasId, stored) => this.revisions.loadFor(canvasId, stored),
  }

  private readonly lifecycle = new CanvasLifecycle({
    canvas: (id) => this.canvases.get(id),
    frame: (id) => this.getFrame(id),
    adopt: (canvas) => this.adopt(canvas),
    open: (id) => this.open(id),
    loadContent: (id) => this.loadContent(id),
    openDesign: (id, pages, frames) => {
      const canvas = this.canvases.get(id)
      if (!canvas || backendFor(canvas).isOpen(id)) return
      const asked = pages.length || frames.length ? framesOf(canvas, pages, frames) : undefined
      return backendFor(canvas).open(canvas, asked, this.memory)
    },
    fetchHtml: (id, frames) => {
      const canvas = this.canvases.get(id)
      return canvas ? backendFor(canvas).readHtml(id, frames, this.memory) : Promise.resolve()
    },
    loaded: (canvas, read) => this.previews.framesLoaded(canvas, read),
    lastPageDropped: (canvas) => backendFor(canvas).close(canvas.id),
  })

  readonly revisions = new RevisionLoads((id) => this.canvases.get(id))

  readonly content = new ContentLoads((id) => this.canvases.get(id), this.lifecycle)

  readonly previews = new CanvasPreviews({
    canvas: (id) => this.canvases.get(id),
    open: (id) => this.open(id),
    loadFrames: (id, frameIds) => this.loadPages(id, [], frameIds),
    save: (canvas) => detached(() => transaction(() => this.saveCanvasLater(canvas))),
  })

  /** Undo puts these fields of the canvas back. Call it before changing them. */
  remember(c: Canvas, keys: readonly (keyof Canvas)[]) {
    recordUndo(rememberFields(c, keys))
  }

  updatePage(canvasId: string, pageId: string, change: (page: CanvasPageInfo) => CanvasPageInfo, revision?: number) {
    const canvas = this.getCanvas(canvasId)
    if (!canvas) return undefined
    const pages = canvasPages(canvas)
    const current = pages.find((page) => page.id === pageId)
    if (!current || (revision !== undefined && sectionRevision(current) >= revision)) return undefined
    requireBoundary('store.updatePage')
    this.remember(canvas, ['pages', 'updatedAt'])
    const updated = markSectionRevision(change(current), revision ?? sectionRevision(current))
    canvas.pages = pages.map((page) => (page === current ? updated : page))
    canvas.updatedAt = Date.now()
    this.saveCanvasLater(canvas)
    return canvas.pages
  }

  setSections(canvasId: string, pageId: string, sections: CanvasSection[], revision?: number) {
    return this.updatePage(canvasId, pageId, (page) => withSections(page, sections), revision)
  }

  /** Coalesce writes per operation and persist the final state at commit. */
  saveCanvasLater(c: Canvas) {
    this.remember(c, ['previewFrameId'])
    const key = `canvas:${c.id}`
    const store = (rows: RowBatch) => {
      if (this.canvases.get(c.id) !== c) return
      this.previews.refresh(c)
      persist.saveCanvas(rows, c)
    }
    storeRow(c.id, store, key)
    afterCommit(() => this.canvases.get(c.id) === c && persist.noteActorSettings(c), key + ' settings')
  }

  /** Look up tokens by name at commit because rollback to a savepoint can replace their objects. */
  private storeToken(c: Canvas, name: string) {
    storeRow(c.id, (rows) => {
      const token = c.tokens?.find((held) => held.name === name)
      if (token) persist.saveToken(rows, c.id, token)
      else persist.deleteToken(rows, c.id, name)
    })
  }

  private touchCanvas(c: Canvas, at: number) {
    this.remember(c, ['updatedAt'])
    c.updatedAt = at
  }

  /** Pass true to bypass the debounce after commit. */
  saveFrameLater(frame: Frame, now = false) {
    atCommit(
      () => (this.getFrame(frame.id) === frame ? () => persist.saveFrame(frame, now) : undefined),
      `frame:${frame.id}`,
    )
  }

  constructor() {
    /* A synchronous miss still fails. Start the load so a retry can succeed. */
    setHtmlMissHandler((canvasId, frameId) => {
      this.loadForFrames(canvasId, [frameId]).catch((error: unknown) =>
        console.error('[store] loading after a miss failed', canvasId, error),
      )
    })
    setContentMissHandler((canvasId) => {
      this.loadContent(canvasId).catch((error: unknown) =>
        console.error('[store] loading content after a miss failed', canvasId, error),
      )
    })
  }

  init(canvases: Canvas[]) {
    for (const c of canvases) this.adopt(c)
  }

  private adopt(c: Canvas) {
    c.pages = canvasPages(c)
    this.canvases.set(c.id, c)
    const backend = backendFor(c)
    const readContent = backend.contentLeftOut(c)
    if (readContent) {
      this.content.leftOut(c.id, readContent)
      /* This backend supplies revision history with the components. */
      this.revisions.noteLoaded(c.id)
    }
    for (const f of c.frames) {
      /* A crash can leave a page deletion on disk while its frame moves are still pending. */
      if (!f.pageId || !c.pages.some((page) => page.id === f.pageId)) {
        f.pageId = c.pages[0]!.id
        if (htmlLoaded(f)) persist.saveFrame(f, true)
        else persist.saveFramePage(f.id, f.pageId)
      }
      this.frameIndex.set(f.id, c.id)
    }
    if (backend.isOpen(c.id) && c.frames.length && c.frames.every(htmlLoaded))
      this.lifecycle.touchPages(
        c.id,
        c.pages.map((page) => page.id),
      )
    else this.lifecycle.detachPages(c.id)
  }

  setRoomOpen(check: (canvasId: string) => boolean) {
    this.lifecycle.roomOpen = check
  }

  /** Loads metadata, components and tokens. Use hold across slow awaits to prevent eviction. */
  async open(canvasId: string): Promise<Canvas | undefined> {
    if (!this.canvases.has(canvasId) && !(await this.lifecycle.readIn(canvasId))) return undefined
    await this.loadContent(canvasId)
    return this.canvases.get(canvasId)
  }

  async openFrame(frameId: string): Promise<Frame | undefined> {
    const canvasId = this.frameIndex.get(frameId) ?? (await persist.frameCanvasId(frameId))
    if (!canvasId || !(await this.open(canvasId))) return undefined
    return this.getFrame(frameId)
  }

  load(canvasId: string): Promise<Canvas | undefined> {
    return this.loadPages(canvasId, 'all')
  }

  /** Explicit frame IDs also load HTML outside the requested pages. */
  loadPages(canvasId: string, pageIds: readonly string[] | 'all', frameIds: readonly string[] = []) {
    return this.lifecycle.loadPages(canvasId, pageIds, frameIds)
  }

  loadContent(canvasId: string): Promise<void> {
    return this.content.load(canvasId)
  }

  /** Undefined means missing or unloaded. An empty array means loaded with no components. */
  componentsIfLoaded(canvasId: string): ComponentDef[] | undefined {
    const canvas = this.canvases.get(canvasId)
    return canvas && contentLoaded(canvas) ? (canvas.components ?? []) : undefined
  }

  /** Undefined means missing or unloaded. An empty array means loaded with no tokens. */
  tokensIfLoaded(canvasId: string): DesignToken[] | undefined {
    const canvas = this.canvases.get(canvasId)
    return canvas && contentLoaded(canvas) ? (canvas.tokens ?? []) : undefined
  }

  contentLoaded(canvasId: string): boolean {
    const canvas = this.canvases.get(canvasId)
    return !!canvas && contentLoaded(canvas)
  }

  isBusy(canvasId: string): boolean {
    return this.lifecycle.isBusy(canvasId)
  }

  keepActorCanvasWhile(feeding: (canvasId: string) => boolean) {
    this.actorFeeding = feeding
  }

  /** A write can move a component main between frames, so it may need mains on other pages. */
  async loadForFrames(canvasId: string, frameIds: readonly string[]): Promise<Canvas | undefined> {
    if (!(await this.open(canvasId))) return undefined
    const { pages, frames } = this.framesScope(canvasId, frameIds)
    return this.loadPages(canvasId, pages, frames)
  }

  async loadForPage(canvasId: string, pageId: string): Promise<Canvas | undefined> {
    if (!(await this.open(canvasId))) return undefined
    const { pages, frames } = this.pageScope(canvasId, pageId)
    return this.loadPages(canvasId, pages, frames)
  }

  framesScope(canvasId: string, frameIds: readonly string[]): PageScope {
    const canvas = this.canvases.get(canvasId)
    const pages = frameIds.flatMap((id) => {
      const frame = this.getFrame(id)
      return canvas && frame && frame.canvasId === canvasId ? [framePageId(canvas, frame)] : []
    })
    return { pages, frames: [...frameIds, ...this.mainFrameIds(canvasId)] }
  }

  /** Use when the rest of the page can stay unloaded. */
  frameScope(canvasId: string, frameId: string): PageScope {
    return { pages: [], frames: [frameId, ...this.mainFrameIds(canvasId)] }
  }

  pageScope(canvasId: string, pageId: string): PageScope {
    return { pages: [pageId], frames: this.mainFrameIds(canvasId) }
  }

  private mainFrameIds(canvasId: string): string[] {
    return this.getComponents(canvasId).flatMap((def) => (def.mainFrameId ? [def.mainFrameId] : []))
  }

  async loadFrame(frameId: string): Promise<Frame | undefined> {
    const frame = await this.openFrame(frameId)
    if (frame) await this.loadForFrames(frame.canvasId, [frameId])
    return this.getFrame(frameId)
  }

  private setFrames(canvas: Canvas, frames: readonly Frame[], unread: readonly Frame[]) {
    for (const { id } of canvas.frames) if (this.frameIndex.get(id) === canvas.id) this.frameIndex.delete(id)
    for (const { id } of frames) this.frameIndex.set(id, canvas.id)
    canvas.frames.splice(0, canvas.frames.length, ...frames)
    canvas.frames.sort(byStack)
    for (const frame of unread) noteRefsUnknown(frame)
  }

  /** Discard stale worker results. If a dependency changed, leave the frame unloaded so loadPages retries. */
  private async takeStoredHtml(frame: Frame, stored: string, keepUpgrade = false) {
    const { canvasId, id, updatedAt } = frame
    const defs = this.getComponents(canvasId)
    if (!needsWaking(stored, defs)) {
      setHtml(frame, stored)
      noteStoredLength(frame, stored)
      refsHtmlLoaded(frame)
      return
    }

    const woken = await wakeOnWorker(canvasId, id, stored, () => this.getComponents(canvasId))
    if (this.getFrame(id) !== frame || htmlLoaded(frame) || frame.updatedAt !== updatedAt || !woken.current()) return
    takeWoken(frame, stored, woken)
    refsHtmlLoaded(frame)
    if (woken.prepared.upgraded && keepUpgrade) persist.saveFrame(frame)
    const canvas = this.canvases.get(canvasId)
    if (canvas && woken.prepared.view !== undefined) forgetCounts(canvas, id)
    noteStoredLength(frame, stored)
  }

  /** Each frame has its own parse budget. Fallback placeholders preserve references for the next save. */
  wakeHtml(canvasId: string, stored: string, frameId: string, report?: WakeReport, ids?: ReadIds): string {
    const canvas = this.canvases.get(canvasId)
    return canvas ? wakeFrame(canvasId, frameId, stored, canvas.components ?? [], report, ids) : stored
  }

  /** Keep this scope resident until the returned release is called. */
  hold(canvasId: string, scope: HoldScope = 'all') {
    return this.lifecycle.hold(canvasId, scope)
  }

  async withCanvas<T>(canvasId: string, work: (canvas: Canvas | undefined) => Promise<T>): Promise<T> {
    const canvas = await this.load(canvasId)
    const release = this.hold(canvasId, 'all')
    try {
      return await work(canvas)
    } finally {
      release()
    }
  }

  setInUse(check: (canvasId: string) => boolean | ReadonlySet<string>) {
    this.lifecycle.inUse = check
  }

  onPageDropped(listener: (canvasId: string, pageId: string) => void) {
    this.lifecycle.pageDropped = listener
  }

  isLoaded(canvasId: string): boolean {
    const canvas = this.canvases.get(canvasId)
    return !!canvas && backendFor(canvas).isOpen(canvasId) && canvas.frames.every(htmlLoaded)
  }

  isPageLoaded(canvasId: string, pageId: string): boolean {
    const canvas = this.canvases.get(canvasId)
    return !!canvas && backendFor(canvas).isOpen(canvasId) && pageFrames(canvas, pageId).every(htmlLoaded)
  }

  /** The count covers pages only, even when whole canvases are evicted. */
  evictIdle(idleMs: number, now = Date.now()): number {
    const evicted = this.lifecycle.evictIdlePages(idleMs, now)
    const idle = (canvasId: string, usedAt: number) => now - usedAt >= idleMs && !this.isBusy(canvasId)
    this.revisions.evict(idle)
    this.content.evictKept(idle)
    this.dropIdleCanvases(idleMs, now)
    return evicted
  }

  private dropIdleCanvases(idleMs: number, now: number) {
    const idle = this.lifecycle.idleCanvases(
      idleMs,
      now,
      (canvas) => this.revisions.isReading(canvas.id) || this.actorFeeding(canvas.id),
    )
    if (!idle.length) return
    const reached = this.content.reachedFromOthers(new Set(idle.map((canvas) => canvas.id)))
    let dropped = 0
    for (const canvas of idle) {
      if (reached.has(canvas.id)) continue
      this.dropCanvas(canvas)
      dropped++
    }
    if (dropped) console.log(`[store] dropped ${dropped} idle canvas(es) from memory`)
  }

  private dropCanvas(canvas: Canvas) {
    const canvasId = canvas.id
    this.canvases.delete(canvasId)
    for (const frame of canvas.frames) if (this.frameIndex.get(frame.id) === canvasId) this.frameIndex.delete(frame.id)
    this.lifecycle.forgetCanvas(canvasId)
    this.revisions.forget(canvasId)
    this.content.forget(canvasId)
    /* Preserve the writer mapping for writes that arrive before the first page reloads. */
    backendFor(canvas).close(canvasId)
    this.content.reachChanged()
    persist.forgetRevisionsFiled(canvasId)
    /* Cached renders survive eviction. Resetting style counters could make an old render look current. */
  }

  stats() {
    return {
      canvases: this.canvases.size,
      ...this.lifecycle.stats(),
      revisions: this.revisions.size,
      byStore: this.statsByStore(),
    }
  }

  private statsByStore() {
    const byStore = {
      postgres: { canvases: 0, loaded: 0, pages: 0, htmlChars: 0 },
      actor: { canvases: 0, loaded: 0, pages: 0, htmlChars: 0, open: 0, contentAsleep: this.content.asleepCount },
    }
    for (const canvas of this.canvases.values()) {
      byStore[canvas.frameStore ?? 'postgres'].canvases++
      if (canvas.frameStore === 'actor' && backendFor(canvas).isOpen(canvas.id)) byStore.actor.open++
    }
    for (const [canvasId, pageCount] of this.lifecycle.pageCounts()) {
      const canvas = this.canvases.get(canvasId)
      if (!canvas) continue
      const kind = byStore[canvas.frameStore ?? 'postgres']
      kind.loaded++
      kind.pages += pageCount
      for (const frame of canvas.frames) if (htmlLoaded(frame)) kind.htmlChars += loadedHtmlLength(frame)
    }
    return byStore
  }

  /** Take a canvas made here into memory, with all it holds. */
  add(canvas: Canvas) {
    this.canvases.set(canvas.id, canvas)
    for (const frame of canvas.frames) this.frameIndex.set(frame.id, canvas.id)
    const inMemory = canvasPages(canvas).filter((page) => pageFrames(canvas, page.id).every(htmlLoaded))
    this.lifecycle.touchPages(
      canvas.id,
      inMemory.map((page) => page.id),
    )
    this.revisions.noteLoaded(canvas.id)
    this.lifecycle.useCanvas(canvas.id)
  }

  createCanvas(name: string, ownerId?: string, workspaceId?: string, folderId?: string): Canvas {
    const now = Date.now()
    const canvas: Canvas = { id: nanoid(10), name, ownerId, createdAt: now, updatedAt: now, frames: [] }
    if (workspaceId) canvas.workspaceId = workspaceId
    if (workspaceId && folderId) canvas.folderId = folderId
    requireBoundary('store.createCanvas')
    placeCanvas(canvas).begin(canvas.id)
    canvas.pages = canvasPages(canvas)
    this.add(canvas)
    recordUndo(() => {
      if (this.canvases.get(canvas.id) !== canvas) return
      for (const frame of canvas.frames) this.frameIndex.delete(frame.id)
      this.canvases.delete(canvas.id)
      this.lifecycle.detachPages(canvas.id)
      this.lifecycle.forgetCanvas(canvas.id)
    })
    this.saveCanvasLater(canvas)
    return canvas
  }

  /** Access checks need the database row as soon as the caller receives the canvas. */
  async createStoredCanvas(name: string, ownerId?: string, workspaceId?: string, folderId?: string): Promise<Canvas> {
    const canvas = this.createCanvas(name, ownerId, workspaceId, folderId)
    try {
      await accessWrite(persist.insertCanvas(canvas))
    } catch (error) {
      if (this.canvases.get(canvas.id) === canvas) {
        this.canvases.delete(canvas.id)
        this.lifecycle.detachPages(canvas.id)
        backendFor(canvas).close(canvas.id)
      }
      throw error
    }
    return canvas
  }

  /** Undefined means known absent. If the canvas has yet to load, throw CanvasNotLoadedError. */
  getCanvas(id: string): Canvas | undefined {
    const canvas = this.canvases.get(id)
    if (canvas || this.lifecycle.isAbsent(id)) return canvas
    throw new CanvasNotLoadedError(id)
  }

  canvasIfLoaded(id: string): Canvas | undefined {
    return this.canvases.get(id)
  }

  /** Mark even an unloaded canvas deleted so an in-flight read cannot bring it back. */
  deleteCanvas(id: string): Canvas | undefined {
    const c = this.canvases.get(id)
    if (!c) {
      this.lifecycle.noteDeleted(id)
      return undefined
    }
    requireBoundary('store.deleteCanvas')
    checkPropertyCommit(id)
    const restorePages = this.lifecycle.detachPages(id)
    for (const f of c.frames) this.frameIndex.delete(f.id)
    this.canvases.delete(id)
    this.lifecycle.noteDeleted(id)
    recordUndo(() => {
      if (this.canvases.has(id)) return
      this.canvases.set(id, c)
      for (const f of c.frames) this.frameIndex.set(f.id, id)
      restorePages()
      this.lifecycle.restoreCanvas(id)
    })
    afterCommit(() => {
      if (this.canvases.has(id)) return
      forgetStyleVersions(id)
      this.content.forget(id)
      this.revisions.forget(id)
      this.lifecycle.forgetCanvas(id)
      persist.dropFrameSaves(c.frames)
      persist.deleteCanvas(id)
    })
    return c
  }

  getComponents(canvasId: string): ComponentDef[] {
    return this.getCanvas(canvasId)?.components ?? []
  }

  /** Replace definitions instead of mutating them. Undo and commit both check identity to protect newer edits. */
  saveComponent(canvasId: string, def: ComponentDef) {
    const c = this.getCanvas(canvasId)
    if (!c) return
    requireBoundary('store.saveComponent')
    checkPropertyCommit(canvasId)
    requireFeeder(canvasId, 'store.saveComponent')
    const list = (c.components ??= [])
    const at = list.findIndex((existing) => existing.id === def.id)
    const replaced = at === -1 ? undefined : list[at]
    markRenderRev(def, replaced)
    if (at === -1) list.push(def)
    else list[at] = def
    if (def.source && def.source.canvasId !== replaced?.source?.canvasId) this.content.reachChanged(canvasId)
    /* Frames store references, so changes to component markup can invalidate renders without a frame edit. */
    if (replaced?.css !== def.css || replaced.head.join('\n') !== def.head.join('\n') || !rendersSame(replaced, def))
      bumpStyle(canvasId, componentDependency(def.id))
    recordUndo(() => {
      const now = c.components?.indexOf(def) ?? -1
      if (now === -1) return
      if (replaced) c.components![now] = replaced
      else c.components!.splice(now, 1)
    })
    atCommit(() => {
      if (this.canvases.get(canvasId) !== c || !c.components?.includes(def)) return undefined
      const historyWhole = this.revisions.isLoaded(canvasId)
      return () => persist.saveComponent(canvasId, def, historyWhole)
    })
  }

  deleteComponent(canvasId: string, id: string): boolean {
    const c = this.getCanvas(canvasId)
    const at = c?.components?.findIndex((def) => def.id === id) ?? -1
    if (!c?.components || at === -1) return false
    requireBoundary('store.deleteComponent')
    checkPropertyCommit(canvasId)
    requireFeeder(canvasId, 'store.deleteComponent')
    bumpStyle(canvasId, componentDependency(id))
    const [removed] = c.components.splice(at, 1)
    recordUndo(() => {
      const list = (c.components ??= [])
      if (removed && !list.some((def) => def.id === id)) list.splice(Math.min(at, list.length), 0, removed)
    })
    atCommit(() =>
      c.components?.some((def) => def.id === id) ? undefined : () => persist.deleteComponent(canvasId, id),
    )
    return true
  }

  getGuidelines(canvasId: string): GuidelineDoc[] {
    return this.getCanvas(canvasId)?.guidelines ?? []
  }

  getTokens(canvasId: string): DesignToken[] {
    return this.getCanvas(canvasId)?.tokens ?? []
  }

  getTokenThemes(canvasId: string): string[] {
    return this.getCanvas(canvasId)?.tokenThemes ?? []
  }

  setTokens(canvasId: string, tokens: readonly DesignToken[], themes: readonly string[]): boolean {
    const c = this.getCanvas(canvasId)
    if (!c) return false
    requireBoundary('store.setTokens')
    requireFeeder(canvasId, 'store.setTokens')
    const before = { tokens: c.tokens ?? [], themes: c.tokenThemes ?? [] }
    const { written, removed, themes: rethemed } = tokenChanges(before, { tokens, themes })
    if (!written.length && !removed.length && !rethemed) return false
    const names = [...removed, ...written.map((token) => token.name)]
    for (const name of names) bumpStyle(canvasId, tokenDependency(name))
    if (rethemed) bumpStyle(canvasId, THEMES_DEPENDENCY)
    this.remember(c, ['tokens', 'tokenThemes', 'updatedAt'])
    c.tokens = [...tokens].sort(byTokenOrder)
    c.tokenThemes = themes.length ? [...themes] : undefined
    for (const name of names) this.storeToken(c, name)
    c.updatedAt = Date.now()
    this.saveCanvasLater(c)
    return true
  }

  getFrame(frameId: string): Frame | undefined {
    const canvasId = this.frameIndex.get(frameId)
    if (!canvasId) return undefined
    return this.canvases.get(canvasId)?.frames.find((f) => f.id === frameId)
  }

  addFrames(c: Canvas, frames: readonly Frame[]) {
    c.frames.push(...frames)
    c.frames.sort(byStack)
    for (const frame of frames) this.frameIndex.set(frame.id, c.id)
  }

  createFrame(
    canvasId: string,
    /** Undo supplies z to restore the previous stacking order. */
    { html = '', ...input }: NewFrameFields & { id?: string },
    by: string,
  ): Frame | undefined {
    const c = this.getCanvas(canvasId)
    if (!c) return undefined
    const pages = canvasPages(c)
    const { id = nanoid(10), pageId = pages[0]!.id } = input
    if (!pages.some((page) => page.id === pageId)) return undefined
    const fields = newFrameFields(input, { id, canvasId, pageId }, pageFrames(c, pageId), by, Date.now())
    return this.insertFrame(fields, html)
  }

  /** Undefined HTML means the document still needs loading. An empty string is a loaded, blank frame. */
  insertFrame(fields: FrameFields, html: string | undefined): Frame | undefined {
    const { id, canvasId, updatedAt } = fields
    const c = this.getCanvas(canvasId)
    if (!c || this.frameIndex.has(id)) return undefined
    requireBoundary('store.insertFrame')
    requireFeeder(canvasId, 'store.insertFrame')
    const frame: Frame = { ...fields, html: html ?? '' }
    if (html === undefined) unloadHtml(frame)
    this.addFrames(c, [frame])
    recordUndo(() => {
      const at = c.frames.indexOf(frame)
      if (at !== -1) c.frames.splice(at, 1)
      if (this.frameIndex.get(id) === canvasId) this.frameIndex.delete(id)
    })
    this.touchCanvas(c, updatedAt)
    this.saveFrameLater(frame, true)
    this.saveCanvasLater(c)
    return frame
  }

  fieldsAfter(frame: Frame, { html, ...changes }: FramePatch, by: string): FrameFields | undefined {
    const c = this.canvases.get(frame.canvasId)!
    const { pageId, width, height } = changes
    if (pageId !== undefined && !canvasPages(c).some((page) => page.id === pageId)) return undefined
    const placed = { pageFrames: (id: string) => pageFrames(c, id) }
    const before = { ...frameFields(frame), updatedAt: contentOf(frame).last }
    const designChanged = isDesignChange({ html, width, height }, frame)
    return fieldsAfter(placed, before, changes, by, Date.now, designChanged)
  }

  /** Use authorOf for conflict checks. A display name alone cannot identify a writer's own edits. */
  updateFrame(frameId: string, patch: FramePatch, by: string, { author }: { author?: string } = {}): Frame | undefined {
    const { html } = patch
    const frame = this.getFrame(frameId)
    const fields = frame && this.fieldsAfter(frame, patch, by)
    const changedBy = html === undefined ? null : { writer: by, author }
    return fields && this.keepFrame(frame, fields, { html, changedBy })
  }

  /** Local writes must advance past even rolled-back versions so a version never identifies two documents. */
  keepFrame(
    frame: Frame,
    fields: FrameFields,
    {
      html,
      annotation = false,
      committed = false,
      stored = false,
      changedBy = html === undefined ? null : { writer: fields.updatedBy },
    }: {
      html?: string
      /** An annotation leaves the canvas's design timestamp unchanged. */
      annotation?: boolean
      /** The actor has already committed this version. */
      committed?: boolean
      /** The row is already durable and must survive rollback. */
      stored?: boolean
      /** Null means the HTML is unchanged. */
      changedBy?: ContentWriter | null
    } = {},
  ): Frame {
    const c = this.canvases.get(frame.canvasId)!
    requireBoundary('store.keepFrame')
    checkPropertyCommit(frame.canvasId)
    requireFeeder(frame.canvasId, 'store.keepFrame')
    const content = contentOf(frame)
    const stamp = nextVersion(fields.updatedAt, committed || stored ? frame.updatedAt : content.last)
    const next = { ...unsetFields(frame), ...fields, updatedAt: stamp }
    const restacked = next.z !== frame.z
    const takeBack = rememberFields(frame, [...Object.keys(next), ...(html === undefined ? [] : ['html'])])
    Object.assign(frame, next)
    if (html !== undefined) setHtml(frame, html)
    if (restacked) c.frames.sort(byStack)
    noteContent(frame, content, changedBy ?? undefined)
    const { rendered } = frame
    if (!stored)
      recordUndo(({ yielded, repair }) => {
        if (this.getFrame(frame.id) !== frame) return
        /* A concurrent write may have exposed this edit to peers. Give the restored state a fresh version. */
        const writtenSince = frame.updatedAt !== stamp || frame.rendered !== rendered
        const shown = contentOf(frame)
        if (html !== undefined) forgetView(frame)
        takeBack()
        if (restacked) c.frames.sort(byStack)
        if (writtenSince) frame.updatedAt = nextVersion(Date.now(), shown.last)
        noteUndone(frame, shown, content, stamp)
        /* A pending save may have flushed while we waited. After undo, repair the row if the frame survived. */
        if (!yielded || !htmlLoaded(frame)) return
        repair(`frame:${frame.id}`, () => {
          if (this.getFrame(frame.id) !== frame) return
          persist.saveFrame(frame)
          if (!writtenSince) return
          const actor = resolveActor({ name: frame.updatedBy, kind: 'user' })
          broadcast(frame.canvasId, { type: 'frame:updated', frame, actor })
        })
      })
    if (!annotation) this.touchCanvas(c, stamp)
    if (!stored) this.saveFrameLater(frame) // debounced: streaming appends land as one write per burst
    this.saveCanvasLater(c)
    return frame
  }

  /**
   * A component edit changes the rendering without changing the stored reference. Advance `rendered` for clients
   * and caches while preserving `updatedAt` for conflict checks.
   */
  rerenderFrame(frameId: string, html: string | ResidentRefresh): Frame | undefined {
    const frame = this.getFrame(frameId)
    if (!frame || !htmlLoaded(frame)) return undefined
    requireBoundary('store.rerenderFrame')
    checkPropertyCommit(frame.canvasId)
    requireFeeder(frame.canvasId, 'store.rerenderFrame')
    const before = { html: Object.getOwnPropertyDescriptor(frame, 'html')!, rendered: frame.rendered }
    const stamp = frame.updatedAt
    const mark = Math.max(Date.now(), (frame.rendered ?? 0) + 1)
    if (typeof html === 'string') setHtml(frame, html)
    else html(frame)
    /* The old frame map refers to the previous rendering. */
    keepFrameMap(frame, undefined)
    frame.rendered = mark
    recordUndo(() => {
      if (this.getFrame(frame.id) !== frame || !htmlLoaded(frame)) return
      if (frame.updatedAt !== stamp || frame.rendered !== mark) return
      forgetView(frame)
      Object.defineProperty(frame, 'html', before.html)
      if (before.rendered === undefined) delete frame.rendered
      else frame.rendered = before.rendered
    })
    return frame
  }

  deleteFrame(frameId: string): Frame | undefined {
    const canvasId = this.frameIndex.get(frameId)
    if (!canvasId) return undefined
    const c = this.canvases.get(canvasId)
    if (!c) return undefined
    const idx = c.frames.findIndex((f) => f.id === frameId)
    if (idx === -1) return undefined
    requireBoundary('store.deleteFrame')
    checkPropertyCommit(canvasId)
    requireFeeder(canvasId, 'store.deleteFrame')
    const [frame] = c.frames.splice(idx, 1)
    this.frameIndex.delete(frameId)
    recordUndo(() => {
      if (!frame || this.canvases.get(canvasId) !== c || this.frameIndex.has(frameId)) return
      this.addFrames(c, [frame])
    })
    if (c.guides?.some((guide) => guide.frameId === frameId)) {
      this.remember(c, ['guides'])
      c.guides = c.guides.filter((guide) => guide.frameId !== frameId)
    }
    this.touchCanvas(c, Date.now())
    atCommit(() => (this.frameIndex.has(frameId) ? undefined : () => persist.deleteFrame(frameId, canvasId)))
    this.saveCanvasLater(c)
    return frame
  }
}

export const store = new Store()
