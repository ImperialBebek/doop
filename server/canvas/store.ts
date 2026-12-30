import { checkPropertyCommit } from './frames/propertyCommit.ts'
import { CanvasLifecycle, type HoldScope, type PageScope, framesOf } from './canvasLifecycle.ts'
import { byTokenOrder, tokenChanges } from '../../shared/tokenState.ts'
import type { PrintColor } from '../../shared/printColors.ts'
import { nanoid } from 'nanoid'
import { canvasPages, copyPageName, framePageId, pageFrames } from '../../shared/pages.ts'
import * as persist from '../db/persist.ts'
import type { RowBatch } from '../db/writes/rowBatch.ts'
import { revokeActorAccess } from './actor/actorFrames.ts'
import { backendNamed, placeCanvas, type CanvasBackend, type CanvasMemory } from './canvasBackend.ts'
import { contentLoaded, setContent, setContentMissHandler, type LoadedContent } from './canvasContent.ts'
import { pickPreviewFrame, preferredPreview } from '../../shared/canvasPreview.ts'
import type { CanvasRole, LinkAccess } from '../../shared/canvasRole.ts'
import { MAX_GUIDES } from '../../shared/guides.ts'
import {
  findComponent,
  markRenderRev,
  MAX_COMPONENT_HISTORY,
  rendersSame,
  wireComponent,
  type ComponentDef,
  type ComponentSnapshot,
} from '../../shared/components.ts'
import {
  THEMES_DEPENDENCY,
  bumpStyle,
  componentDependency,
  forgetStyleVersions,
  tokenDependency,
} from './frames/styleVersion.ts'
import { byStack, stackOf } from '../../shared/frameStack.ts'
import type { NewFrameFields } from '../../shared/frameCommands.ts'
import {
  fieldsAfter,
  isDesignChange,
  newFrameFields,
  nextVersion,
  type FrameChanges,
  type FrameFields,
} from '../../shared/frameFields.ts'
import {
  isCanvasElement,
  forgetView,
  frameFields,
  loadedHtmlLength,
  htmlLoaded,
  setHtml,
  setHtmlMissHandler,
  unloadHtml,
  withHtml,
} from './frames/frameHtml.ts'
import {
  afterCommit,
  atCommit,
  detached,
  keep,
  recordUndo,
  requireBoundary,
  stand,
  storeRow,
  transaction,
} from '../db/writes/journal.ts'
import { rememberFields } from './ownChange.ts'
import { broadcast, resolveActor } from './actions/effects.ts'
import { accessWrite } from '../workspaces/accessReads.ts'
import { appliedRevision, requireFeeder } from './actor/actorWriters.ts'
import { retainCompactRead, type ResidentRefresh } from './frames/compactResident.ts'
import { unpackMap } from '../../shared/frameMap.ts'
import { componentsWithoutImports, copyFrames, copySources } from './frames/frameCopies.ts'
import { keepFrameMap } from './frames/frameMaps.ts'
import { contentOf, noteContent, noteUndone, type ContentWriter } from './frames/contentVersion.ts'
import { noteStoredLength } from './frames/storedText.ts'
import { reportRender } from './components/componentRenderReports.ts'
import { noteRefsUnknown, refsHtmlLoaded } from './actor/actorRefs.ts'
import { env } from '../env.ts'
import { InputError } from '../http/inputError.ts'
import { sameDefinitions } from './actor/actorRender.ts'
import { framePool, TURN_TIMEOUT_MS } from './frames/frameThread.ts'
import type preparePageFrame from './frames/pageFrameWorker.ts'
import { needsWaking, wakeFrame, readsKeptRevisions, type ReadIds, type WakeReport } from './frames/frameRest.ts'
import { forgetCounts } from './components/componentUsage.ts'
import type { DesignToken } from '../../shared/designTokens.ts'
import type { Canvas, CanvasGuide, CanvasPageInfo, CommunityCategory, Frame, GuidelineDoc } from '../../shared/types.ts'

export type { HoldScope } from './canvasLifecycle.ts'

export const MAX_PAGES = 100

/* Keep cold page loads off the workers used for edits and propagation. */
const pageFramesPool = framePool<Parameters<typeof preparePageFrame>[0], ReturnType<typeof preparePageFrame>>(
  new URL('./frames/pageFrameWorker.ts', import.meta.url),
  2,
)

const CONTENT_READS_AT_ONCE = 4

const DONE = Promise.resolve()
const NOTHING_MISSED: Promise<ReadonlySet<string>> = Promise.resolve(new Set<string>())

export class PageLimitError extends InputError {
  constructor() {
    super(`A canvas holds at most ${MAX_PAGES} pages.`)
  }
}

class GuideLimitError extends InputError {
  constructor() {
    super(`A canvas holds at most ${MAX_GUIDES} guides.`)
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

export type PageCopy = {
  source: CanvasPageInfo
  page: CanvasPageInfo
  pages: CanvasPageInfo[]
  frames: Frame[]
  guides: CanvasGuide[]
}

export type PageCopyPlan = {
  source: CanvasPageInfo
  page: CanvasPageInfo
  frameIds: Map<string, string>
  guides: CanvasGuide[]
}

const names = (pages: CanvasPageInfo[]) => pages.map((page) => page.name)

/** Use frameStore because a new canvas can open before its writer is registered at commit. */
const backendFor = (canvas: Canvas): CanvasBackend => backendNamed(canvas.frameStore)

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

/** Stored revisions at or above the current revision belong to a previous component that used this ID. */
function joinedHistory(stored: readonly ComponentSnapshot[], def: ComponentDef): ComponentSnapshot[] {
  const byRev = new Map<number, ComponentSnapshot>()
  for (const entry of stored) if (entry.rev < def.rev) byRev.set(entry.rev, entry)
  for (const entry of def.history) byRev.set(entry.rev, entry)
  return [...byRev.values()].sort((a, b) => a.rev - b.rev).slice(-MAX_COMPONENT_HISTORY)
}

interface KeptPerCanvas {
  /** Return undefined if already loaded. A cache hit still counts as use. */
  load(canvasId: string): Promise<void> | undefined
  evict(idle: (canvasId: string, usedAt: number) => boolean): void
}

/**
 * Open the canvas before synchronous reads. Load HTML and history separately as needed. Journaled edits change
 * memory immediately and defer persistence until commit. Access changes and durable copies survive rollback.
 */
class Store {
  canvases = new Map<string, Canvas>()
  private frameIndex = new Map<string, string>() // frameId -> canvasId
  private pageCopies = new Map<string, Promise<unknown>>()
  private contentAsleep = new Map<string, () => Promise<LoadedContent>>()
  private contentReading = new Map<string, Promise<void>>()
  /** Workspace libraries and canvases that supply linked components. */
  private contentReach: (canvas: Canvas) => Iterable<string> = () => []
  private openReach: (canvas: Canvas) => Promise<ReadonlySet<string>> = () => NOTHING_MISSED
  private actorFeeding: (canvasId: string) => boolean = () => false
  private reachLoaded = new Set<string>()
  /** Tracks last use for eviction. An absent entry means revisions may need loading. */
  private revisionsUsed = new Map<string, number>()
  private revisionsReading = new Map<string, Promise<void>>()
  private keptPerCanvas: KeptPerCanvas[] = []
  private previewWanted = new Set<string>()

  private readonly memory: CanvasMemory = {
    canvas: (id) => this.canvases.get(id),
    frame: (id) => this.getFrame(id),
    setFrames: (canvas, frames, unread) => this.setFrames(canvas, frames, unread),
    takeHtml: (frame, stored, keepUpgrade) => this.takeStoredHtml(frame, stored, keepUpgrade),
    readRevisionsFor: (canvasId, stored) => this.revisionsToRead(canvasId, stored),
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
      return canvas ? backendFor(canvas).readHtml(id, frames, this.memory) : DONE
    },
    loaded: (canvas, read) => {
      if (read || this.previewWanted.has(canvas.id)) this.savePreview(canvas)
    },
    lastPageDropped: (canvas) => backendFor(canvas).close(canvas.id),
  })

  private remember(c: Canvas, keys: readonly (keyof Canvas)[]) {
    recordUndo(rememberFields(c, keys))
  }

  /** Coalesce writes per operation and persist the final state at commit. */
  private saveCanvasLater(c: Canvas) {
    this.remember(c, ['previewFrameId'])
    const key = `canvas:${c.id}`
    const store = (rows: RowBatch) => {
      if (this.canvases.get(c.id) !== c) return
      this.refreshPreview(c)
      persist.saveCanvas(rows, c)
    }
    storeRow(c.id, store, key)
    afterCommit(() => this.canvases.get(c.id) === c && persist.noteActorSettings(c), key + ' settings')
  }

  /** Look up tokens and guides by name at commit because rollback to a savepoint can replace their objects. */
  private storeToken(c: Canvas, name: string) {
    storeRow(c.id, (rows) => {
      const token = c.tokens?.find((held) => held.name === name)
      if (token) persist.saveToken(rows, c.id, token)
      else persist.deleteToken(rows, c.id, name)
    })
  }

  private storeGuideline(c: Canvas, name: string) {
    storeRow(c.id, (rows) => {
      const doc = c.guidelines?.find((held) => held.name === name)
      if (doc) persist.saveGuideline(rows, c.id, doc)
      else persist.deleteGuideline(rows, c.id, name)
    })
  }

  /** A derived preview can outlive the request that loaded its frames. */
  private savePreview(c: Canvas) {
    if (this.refreshPreview(c)) detached(() => transaction(() => this.saveCanvasLater(c)))
  }

  /** Write access changes first. Return undefined if this copy left memory during the write. */
  private async storeAccess(
    c: Canvas,
    change: persist.CanvasAccessChange,
  ): Promise<{ linkClosed: boolean; unlisted: boolean } | undefined> {
    const written = await accessWrite(persist.writeCanvasAccess(c.id, change))
    /* The socket outlives eviction. Revoke on commit even if this copy is gone. */
    if (written.token) revokeActorAccess({ id: c.id, token: written.token })
    return this.canvases.get(c.id) === c ? written : undefined
  }

  /** Recheck live connections immediately because the access change is already durable. */
  private accessChanged(c: Canvas, teamChanged: boolean) {
    persist.noteActorSettings(c)
    this.accessListener(c.id, teamChanged)
  }

  private accessListener: (canvasId: string, teamChanged: boolean) => void = () => {}

  onAccessChanged(listener: (canvasId: string, teamChanged: boolean) => void) {
    this.accessListener = listener
  }

  private touchCanvas(c: Canvas, at: number) {
    this.remember(c, ['updatedAt'])
    c.updatedAt = at
  }

  /** Pass true to bypass the debounce after commit. */
  private saveFrameLater(frame: Frame, now = false) {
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
      this.contentAsleep.set(c.id, readContent)
      /* This backend supplies revision history with the components. */
      this.revisionsUsed.set(c.id, Date.now())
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

  /** Fail if the canvas's own content is unavailable. Retry missing dependencies on the next open. */
  loadContent(canvasId: string): Promise<void> {
    if (!this.canvases.has(canvasId))
      return this.lifecycle.readIn(canvasId).then((read) => (read ? this.loadContent(canvasId) : undefined))
    this.lifecycle.useCanvas(canvasId)
    const content = this.loadOwnContent(canvasId)
    const reads = this.loadKept(canvasId)
    if (content === DONE && !reads) return DONE
    /* A slow actor read can outlast the eviction timeout. */
    return this.lifecycle.loading(canvasId, reads ? Promise.all([content, ...reads]).then(() => undefined) : content)
  }

  private loadKept(canvasId: string): Promise<void>[] | undefined {
    let reads: Promise<void>[] | undefined
    for (const kept of this.keptPerCanvas) {
      const read = kept.load(canvasId)
      if (read) (reads ??= []).push(read)
    }
    return reads
  }

  keepPerCanvas(kept: KeptPerCanvas) {
    this.keptPerCanvas.push(kept)
  }

  private loadOwnContent(canvasId: string): Promise<void> {
    if (this.reachLoaded.has(canvasId) && !this.contentAsleep.has(canvasId)) return DONE
    const canvas = this.canvases.get(canvasId)
    return canvas ? this.wakeContent(canvas) : DONE
  }

  /** In tolerant mode, return the IDs of failed reads. A missing row is skipped in either mode. */
  async loadOthers(canvasIds: Iterable<string>, { tolerant }: { tolerant: boolean }): Promise<Set<string>> {
    const unavailable = new Set<string>()
    const ids = [...new Set(canvasIds)]
    /* Refresh usage before these canvases wait for a reader. */
    for (const id of ids) if (this.canvases.has(id)) this.lifecycle.useCanvas(id)
    /* Each actor handles one call at a time, so parallelize across canvases. */
    let next = 0
    const reader = async () => {
      while (next < ids.length) {
        const id = ids[next++]!
        try {
          if (this.canvases.has(id) || (await this.lifecycle.readIn(id)))
            await Promise.all([this.readContent(id), ...(this.loadKept(id) ?? [])])
        } catch (error) {
          if (!tolerant) throw error
          console.error('[store] a canvas another one reads from could not be read; left out', id, error)
          unavailable.add(id)
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(CONTENT_READS_AT_ONCE, ids.length) }, reader))
    return unavailable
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

  /** Until this resolves, history can be incomplete. A stale save needs the revision its instance was based on. */
  loadRevisions(canvasId: string): Promise<void> {
    if (this.revisionsReady(canvasId)) return DONE
    let reading = this.revisionsReading.get(canvasId)
    if (!reading) {
      reading = persist
        .readComponentRevisions(canvasId)
        .then((read) => {
          const canvas = this.canvases.get(canvasId)
          if (canvas && !this.revisionsUsed.has(canvasId)) this.takeRevisions(canvas, read)
        })
        .finally(() => this.revisionsReading.delete(canvasId))
      this.revisionsReading.set(canvasId, reading)
    }
    return reading
  }

  /** Undefined lets a write proceed without yielding. */
  revisionsGate(canvasId: string): Promise<void> | undefined {
    return this.revisionsReady(canvasId) ? undefined : this.loadRevisions(canvasId)
  }

  /** Checking readiness also refreshes the eviction timer. */
  private revisionsReady(canvasId: string): boolean {
    const canvas = this.canvases.get(canvasId)
    if (!canvas) return true
    if (!this.revisionsUsed.has(canvasId)) {
      if (canvas.components?.length) return false
      this.takeRevisions(canvas, new Map())
    }
    this.revisionsUsed.set(canvasId, Date.now())
    return true
  }

  /** Merge in-memory revisions too. Their writes may still be pending. */
  private takeRevisions(canvas: Canvas, read: ReadonlyMap<string, readonly ComponentSnapshot[]>) {
    for (const def of canvas.components ?? []) {
      const stored = read.get(def.id)
      if (stored?.length) def.history = joinedHistory(stored, def)
    }
    this.revisionsUsed.set(canvas.id, Date.now())
  }

  /** Only discard history the backend can reload. */
  private evictRevisions(idleMs: number, now: number) {
    for (const [canvasId, usedAt] of this.revisionsUsed) {
      if (now - usedAt < idleMs || this.isBusy(canvasId)) continue
      const canvas = this.canvases.get(canvasId)
      if (canvas && !backendFor(canvas).revisionsStored(canvasId)) continue
      for (const def of canvas?.components ?? []) def.history = []
      this.revisionsUsed.delete(canvasId)
    }
  }

  isBusy(canvasId: string): boolean {
    return this.lifecycle.isBusy(canvasId)
  }

  keepActorCanvasWhile(feeding: (canvasId: string) => boolean) {
    this.actorFeeding = feeding
  }

  setContentReach(
    reach: (canvas: Canvas) => Iterable<string>,
    open: (canvas: Canvas) => Promise<ReadonlySet<string>> = () => NOTHING_MISSED,
  ) {
    this.contentReach = reach
    this.openReach = open
  }

  /** A new link affects one canvas. Publishing or withdrawing a library can affect many. */
  reachChanged(canvasId?: string) {
    if (canvasId === undefined) this.reachLoaded.clear()
    else this.reachLoaded.delete(canvasId)
  }

  private async wakeContent(canvas: Canvas) {
    await this.readContent(canvas.id)
    let opened = true
    await this.openReach(canvas).then(
      (missed) => {
        opened = !missed.size
      },
      (error: unknown) => {
        console.error('[store] the libraries a canvas reads from could not be read; left out', canvas.id, error)
        opened = false
      },
    )
    /* Discover linked sources only after reading the component definitions. */
    const unavailable = await this.loadOthers(this.contentReach(canvas), { tolerant: true })
    if (opened && !unavailable.size && this.canvases.get(canvas.id) === canvas) this.reachLoaded.add(canvas.id)
  }

  /** Even a read on behalf of another canvas must prevent eviction until it finishes. */
  private readContent(canvasId: string): Promise<void> {
    const read = this.contentAsleep.get(canvasId)
    if (!read) return DONE
    let reading = this.contentReading.get(canvasId)
    if (!reading) {
      reading = read()
        .then((content) => {
          const canvas = this.canvases.get(canvasId)
          if (canvas && this.contentAsleep.delete(canvasId)) setContent(canvas, content)
        })
        .finally(() => this.contentReading.delete(canvasId))
      this.contentReading.set(canvasId, reading)
    }
    return this.lifecycle.loading(canvasId, reading)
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

  private async revisionsToRead(canvasId: string, stored: Iterable<string>) {
    const canvas = this.canvases.get(canvasId)
    if (!canvas || this.revisionsUsed.has(canvasId)) return
    const defs = canvas.components ?? []
    if (!defs.length) return
    for (const html of stored) if (readsKeptRevisions(html, defs)) return this.loadRevisions(canvasId)
  }

  /** Discard stale worker results. If a dependency changed, leave the frame unloaded so loadPages retries. */
  private async takeStoredHtml(frame: Frame, stored: string, keepUpgrade = false) {
    const { canvasId, id, updatedAt } = frame
    const defs = this.getComponents(canvasId)
    if (!needsWaking(stored, defs)) {
      setHtml(frame, stored)
      refsHtmlLoaded(frame)
      return
    }

    const woken = await this.wakeOnWorker(canvasId, id, stored)
    if (this.getFrame(id) !== frame || htmlLoaded(frame) || frame.updatedAt !== updatedAt || !woken.current()) return
    takeWoken(frame, stored, woken)
    refsHtmlLoaded(frame)
    if (woken.prepared.upgraded && keepUpgrade) persist.saveFrame(frame)
    const canvas = this.canvases.get(canvasId)
    if (canvas && woken.prepared.view !== undefined) forgetCounts(canvas, id)
    noteStoredLength(frame, stored)
  }

  private async wakeOnWorker(canvasId: string, id: string, stored: string) {
    const snapshot = [...this.getComponents(canvasId)]
    const withHistory = readsKeptRevisions(stored, snapshot)
    const prepared = await pageFramesPool.run(
      {
        canvasId,
        id,
        stored,
        limits: { maxChars: env.DOOP_WORK_BUDGET_PARSE_MB * 1024 * 1024, maxMs: env.DOOP_WORK_BUDGET_MS },
        defs: withHistory ? snapshot : snapshot.map((def) => ({ ...wireComponent(def), history: [] })),
      },
      { signal: AbortSignal.timeout(TURN_TIMEOUT_MS) },
    )
    const current = () => {
      const now = this.getComponents(canvasId)
      if (sameDefinitions(now, snapshot)) return true
      // A hollow definition can change whether the worker receives history.
      if (!prepared.lookups || withHistory !== readsKeptRevisions(stored, now)) return false
      // Replay even missed and nested lookups. Exact id wins over name, so
      // this also covers the id-only lookups for earlier revisions.
      return [...prepared.lookups].every((ref) => findComponent(now, ref) === findComponent(snapshot, ref))
    }
    return { prepared, snapshot, current }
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

  async withFrames<T>(canvasId: string, frameIds: readonly string[], work: () => Promise<T>): Promise<T> {
    await this.loadForFrames(canvasId, frameIds)
    const release = this.hold(canvasId, this.framesScope(canvasId, frameIds))
    try {
      return await work()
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
    this.evictRevisions(idleMs, now)
    for (const kept of this.keptPerCanvas)
      kept.evict((canvasId, usedAt) => now - usedAt >= idleMs && !this.isBusy(canvasId))
    this.dropIdleCanvases(idleMs, now)
    return evicted
  }

  private dropIdleCanvases(idleMs: number, now: number) {
    const idle = this.lifecycle.idleCanvases(
      idleMs,
      now,
      (canvas) =>
        this.pageCopies.has(canvas.id) || this.revisionsReading.has(canvas.id) || this.actorFeeding(canvas.id),
    )
    if (!idle.length) return
    const reached = this.reachedFromOthers(new Set(idle.map((canvas) => canvas.id)))
    let dropped = 0
    for (const canvas of idle) {
      if (reached.has(canvas.id)) continue
      this.dropCanvas(canvas)
      dropped++
    }
    if (dropped) console.log(`[store] dropped ${dropped} idle canvas(es) from memory`)
  }

  /** Keep libraries and linked sources available to synchronous readers on the remaining canvases. */
  private reachedFromOthers(dropping: ReadonlySet<string>): Set<string> {
    const reached = new Set<string>()
    const staying = this.lifecycle.residentIds()
    for (const canvasId of staying) {
      const canvas = this.canvases.get(canvasId)
      if (!canvas || dropping.has(canvasId) || !contentLoaded(canvas)) continue
      try {
        for (const other of this.contentReach(canvas)) reached.add(other)
      } catch (error) {
        console.error('[store] could not tell what a canvas takes components from', canvasId, error)
      }
    }
    return reached
  }

  private dropCanvas(canvas: Canvas) {
    const canvasId = canvas.id
    this.canvases.delete(canvasId)
    for (const frame of canvas.frames) if (this.frameIndex.get(frame.id) === canvasId) this.frameIndex.delete(frame.id)
    this.lifecycle.forgetCanvas(canvasId)
    this.revisionsUsed.delete(canvasId)
    this.previewWanted.delete(canvasId)
    this.contentAsleep.delete(canvasId)
    /* Preserve the writer mapping for writes that arrive before the first page reloads. */
    backendFor(canvas).close(canvasId)
    this.reachChanged()
    persist.forgetRevisionsFiled(canvasId)
    /* Cached renders survive eviction. Resetting style counters could make an old render look current. */
  }

  /** Read only enough frames to fill the response. Opening a cold actor canvas can reconcile every stale row. */
  async frameViewReader(canvas: Canvas, ids: readonly string[], full: (frames: readonly Frame[]) => boolean) {
    const canvasId = canvas.id
    const backend = backendFor(canvas)
    const current = (id: string) => {
      const frame = this.getFrame(id)
      return frame?.canvasId === canvasId ? frame : undefined
    }
    const unopened = backend.readUnopened(canvasId, ids)
    if (!unopened) {
      await this.loadPages(
        canvasId,
        [],
        ids.filter((id) => current(id)),
      )
      return { read: current, reached: () => true, revision: () => appliedRevision(canvasId) }
    }
    const { rows, revision } = await unopened
    await this.revisionsToRead(
      canvasId,
      rows.map((row) => row.html),
    )
    const byId = new Map(rows.filter((row) => row.canvasId === canvasId).map((row) => [row.id, row]))
    // A regular open or a write completed while the standalone read
    // waited. Prefer that snapshot, including deletions and streams.
    const liveIsNewer = (id: string) => {
      const live = current(id)
      const row = byId.get(id)
      return backend.isOpen(canvasId) || (!!live && htmlLoaded(live) && (!row || live.updatedAt >= row.updatedAt))
    }
    const copies = new Map<string, Frame>()
    const ahead: Frame[] = []
    for (const id of ids) {
      if (full(ahead)) break
      const row = byId.get(id)
      if (row && !liveIsNewer(id)) copies.set(id, await this.standaloneCopy(row))
      const frame = copies.get(id) ?? current(id)
      if (frame) ahead.push(frame)
    }
    const read = (id: string) =>
      liveIsNewer(id) ? current(id) : (copies.get(id) ?? (byId.has(id) ? current(id) : undefined))
    const reached = (id: string) => liveIsNewer(id) || copies.has(id) || !byId.has(id)
    return { read, reached, revision: () => (backend.isOpen(canvasId) ? appliedRevision(canvasId) : revision) }
  }

  /** Discard HTML if a component changed during rendering so the reader can retry. */
  private async standaloneCopy(row: Frame): Promise<Frame> {
    const { id, canvasId, html } = row
    const copy = withHtml(row, html)
    if (!needsWaking(html, this.getComponents(canvasId))) return copy
    const woken = await this.wakeOnWorker(canvasId, id, html)
    if (woken.current()) takeWoken(copy, html, woken)
    else unloadHtml(copy)
    return copy
  }

  /** Copy the HTML so eviction cannot take it away while the render waits for a slot. */
  async renderableFrame(frameId: string): Promise<Frame | undefined> {
    const frame = this.getFrame(frameId)
    const canvas = frame && this.canvases.get(frame.canvasId)
    if (!canvas) return undefined
    if (htmlLoaded(frame)) return withHtml(frame, frame.html)
    const [html] = await Promise.all([
      backendFor(canvas).readFrameHtml(canvas.id, frameId),
      this.loadOwnContent(canvas.id),
    ])
    await this.revisionsToRead(frame.canvasId, [html ?? ''])
    const current = this.getFrame(frameId)
    if (!current) return undefined
    if (htmlLoaded(current)) return withHtml(current, current.html)
    return withHtml(current, this.wakeHtml(current.canvasId, html ?? '', frameId))
  }

  async renderSource(frame: Frame): Promise<Frame> {
    const source = await this.renderableFrame(frame.id)
    if (source) return source
    if (htmlLoaded(frame)) return frame
    throw new Error(`frame ${frame.id} no longer exists`)
  }

  stats() {
    return {
      canvases: this.canvases.size,
      ...this.lifecycle.stats(),
      revisions: this.revisionsUsed.size,
      byStore: this.statsByStore(),
    }
  }

  private statsByStore() {
    const byStore = {
      postgres: { canvases: 0, loaded: 0, pages: 0, htmlChars: 0 },
      actor: { canvases: 0, loaded: 0, pages: 0, htmlChars: 0, open: 0, contentAsleep: this.contentAsleep.size },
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

  private reviewedPreviews = new WeakSet<Canvas>()
  private queuedPreviews = new Set<string>()
  private previewReview = Promise.resolve()

  /** Queue IDs only so waiting reviews cannot keep evicted canvases alive. */
  reviewPreview(id: string) {
    if (this.queuedPreviews.has(id)) return
    this.queuedPreviews.add(id)
    this.previewReview = this.previewReview.then(async () => {
      try {
        const c = this.canvasIfLoaded(id) ?? (await this.open(id))
        if (!c || c.thumbnailFrameId || !c.previewFrameId) return
        this.reviewedPreviews.add(c)
        const current = c.frames.find((f) => f.id === c.previewFrameId)
        if (!current || preferredPreview(current)) return
        const pick = pickPreviewFrame(c, (f) => (htmlLoaded(f) ? isCanvasElement(f) : undefined))
        // The lifecycle refreshes the preview when the requested frames arrive.
        if ('unknown' in pick)
          await this.loadPages(
            id,
            [],
            pick.unknown.map((f) => f.id),
          )
        else this.savePreview(c)
      } catch (err) {
        console.error('[store] could not review legacy preview', id, err)
      } finally {
        this.queuedPreviews.delete(id)
      }
    })
  }

  /** An empty string means no suitable preview. Only an unset preview falls back to the last edited frame. */
  previewFrameOf(c: Canvas): string | undefined {
    // Revisit legacy automatic previews once per loaded canvas, on dashboard access.
    if (c.previewFrameId && !c.thumbnailFrameId && !this.reviewedPreviews.has(c)) {
      this.reviewedPreviews.add(c)
      const current = c.frames.find((f) => f.id === c.previewFrameId)
      if (
        current &&
        !preferredPreview(current) &&
        c.frames.some((f) => f.pageId === current.pageId && !f.hidden && !f.demo && preferredPreview(f))
      )
        this.reviewPreview(c.id)
    }
    if (c.previewFrameId !== undefined)
      return c.previewFrameId && this.frameIndex.get(c.previewFrameId) === c.id ? c.previewFrameId : undefined
    return c.frames.length ? c.frames.reduce((a, b) => (b.updatedAt > a.updatedAt ? b : a)).id : undefined
  }

  /**
   * Identifying standalone shapes requires HTML. Defer extra reads unless the thumbnail changed or the saved
   * preview became invalid.
   */
  private refreshPreview(c: Canvas): boolean {
    if (!backendFor(c).rowsCurrent(c.id)) return false
    const pick = pickPreviewFrame(c, (frame) => (htmlLoaded(frame) ? isCanvasElement(frame) : undefined))
    if ('unknown' in pick) {
      const stored = c.previewFrameId ? c.frames.find((frame) => frame.id === c.previewFrameId) : undefined
      const stale = !!c.previewFrameId && (!stored || !!stored.hidden)
      if (stale || this.previewWanted.has(c.id)) this.readForPreview(c.id, pick.unknown)
      return false
    }
    this.previewWanted.delete(c.id)
    const next = pick.frameId ?? ''
    if (next === c.previewFrameId) return false
    c.previewFrameId = next
    return true
  }

  private readForPreview(canvasId: string, frames: readonly Frame[]) {
    this.loadPages(
      canvasId,
      [],
      frames.map((frame) => frame.id),
    ).catch((error: unknown) => console.error('[store] could not read frames for a preview', canvasId, error))
  }

  /** Null restores automatic preview selection. */
  setThumbnail(canvasId: string, frameId: string | null): Canvas | undefined {
    const c = this.getCanvas(canvasId)
    if (!c) return undefined
    if (frameId !== null && this.frameIndex.get(frameId) !== canvasId) return undefined
    requireBoundary('store.setThumbnail')
    this.remember(c, ['thumbnailFrameId'])
    if (frameId) c.thumbnailFrameId = frameId
    else delete c.thumbnailFrameId
    this.previewWanted.add(canvasId)
    this.saveCanvasLater(c)
    return c
  }

  createCanvas(name: string, ownerId?: string, workspaceId?: string, folderId?: string): Canvas {
    const now = Date.now()
    const canvas: Canvas = { id: nanoid(10), name, ownerId, createdAt: now, updatedAt: now, frames: [] }
    if (workspaceId) canvas.workspaceId = workspaceId
    if (workspaceId && folderId) canvas.folderId = folderId
    requireBoundary('store.createCanvas')
    placeCanvas(canvas).begin(canvas.id)
    this.canvases.set(canvas.id, canvas)
    canvas.pages = canvasPages(canvas)
    this.lifecycle.touchPages(
      canvas.id,
      canvas.pages.map((page) => page.id),
      now,
    )
    this.revisionsUsed.set(canvas.id, now)
    this.lifecycle.useCanvas(canvas.id, now)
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

  /**
   * The caller must authorize the destination. Copies omit sharing settings and collaborators. Community copies
   * also omit demo frames and import identities.
   */
  async duplicateCanvas(
    id: string,
    ownerId: string,
    by: string,
    options: { name?: string; community?: boolean; workspaceId?: string; folderId?: string } = {},
  ): Promise<Canvas | undefined> {
    const source = await this.load(id)
    if (!source) return undefined
    await this.loadRevisions(id)
    const copying = await this.copySources(source, () =>
      options.community ? source.frames.filter((frame) => !frame.demo) : source.frames,
    )
    const now = Date.now()
    const canvasId = nanoid(10)
    const frameIds = new Map(copying.frames.map((frame) => [frame.id, nanoid(10)]))
    const guidelines = source.guidelines?.map((doc) => ({ ...doc, updatedAt: now, updatedBy: by }))
    const tokens = source.tokens?.map((token) => ({ ...token, updatedAt: now, updatedBy: by }))
    const canvas: Canvas = {
      id: canvasId,
      name: options.name ?? `${source.name} copy`,
      ownerId,
      createdAt: now,
      updatedAt: now,
      frames: [],
      pages: canvasPages(source).map(({ startFrameId, ...page }) => {
        if (options.community) delete page.figmaSource
        const start = startFrameId && frameIds.get(startFrameId)
        return start ? { ...page, startFrameId: start } : page
      }),
      ...(source.guides?.length ? { guides: source.guides.map((guide) => ({ ...guide })) } : {}),
      ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
      ...(options.workspaceId && options.folderId ? { folderId: options.folderId } : {}),
      ...copiedPreview(source, frameIds),
      ...(guidelines?.length ? { guidelines } : {}),
      /* Preserve component IDs so instance markers in the copied frames still resolve. */
      ...(source.components?.length
        ? {
            components: source.components.map((def) => ({
              ...def,
              mainFrameId: def.mainFrameId ? (frameIds.get(def.mainFrameId) ?? null) : null,
              updatedAt: now,
              updatedBy: by,
            })),
          }
        : {}),
      ...(tokens?.length ? { tokens } : {}),
      ...(source.tokenThemes?.length ? { tokenThemes: [...source.tokenThemes] } : {}),
    }
    const { frames, stored } = await copyFrames(copying, {
      ids: frameIds,
      withoutImports: options.community,
      /* All copies share a creation time, so preserve stacking order explicitly. */
      fields: (frame) => ({
        id: frameIds.get(frame.id)!,
        approval: null,
        z: stackOf(frame),
        canvasId,
        createdAt: now,
        updatedAt: now,
        updatedBy: by,
      }),
    })
    canvas.frames = frames
    if (options.community && canvas.components) canvas.components = await componentsWithoutImports(canvas.components)
    const backend = placeCanvas(canvas)
    keep()
    const copied = await persist.saveCanvasCopy(canvas, stored)
    this.canvases.set(canvas.id, canvas)
    backend.begin(canvas.id, copied)
    this.lifecycle.touchPages(
      canvas.id,
      canvasPages(canvas).map((page) => page.id),
    )
    this.revisionsUsed.set(canvas.id, now)
    this.lifecycle.useCanvas(canvas.id, now)
    for (const frame of frames) this.frameIndex.set(frame.id, canvas.id)
    return canvas
  }

  duplicatePage(canvasId: string, pageId: string, by: string): Promise<PageCopy | undefined> {
    return this.queuePageCopy(canvasId, () => this.copyPage(canvasId, pageId, by))
  }

  /** Serialize copies so each checks the page limit after the preceding copy settles. */
  queuePageCopy<T>(canvasId: string, copy: () => Promise<T>): Promise<T> {
    const previous = this.pageCopies.get(canvasId) ?? Promise.resolve()
    const task = previous.then(copy, copy)
    this.pageCopies.set(canvasId, task)
    const release = () => {
      if (this.pageCopies.get(canvasId) === task) this.pageCopies.delete(canvasId)
    }
    void task.then(release, release)
    return task
  }

  planPageCopy(canvasId: string, pageId: string, copied?: readonly Frame[]): PageCopyPlan | undefined {
    const canvas = this.getCanvas(canvasId)
    if (!canvas) return undefined
    const pages = canvasPages(canvas)
    const source = pages.find((page) => page.id === pageId)
    if (!source) return undefined
    if (pages.length >= MAX_PAGES) throw new PageLimitError()
    const frameIds = new Map((copied ?? pageFrames(canvas, pageId)).map((frame) => [frame.id, nanoid(10)]))
    const start = source.startFrameId && frameIds.get(source.startFrameId)
    const page: CanvasPageInfo = {
      id: nanoid(10),
      name: copyPageName(source.name, names(pages)),
      ...(start ? { startFrameId: start } : {}),
      ...(source.background ? { background: source.background } : {}),
    }
    const guides: CanvasGuide[] = (canvas.guides ?? [])
      .filter((guide) => guide.pageId === pageId)
      .map((guide) => ({ ...guide, id: nanoid(10), pageId: page.id }))
    if ((canvas.guides?.length ?? 0) + guides.length > MAX_GUIDES) throw new GuideLimitError()
    return { source, page, frameIds, guides }
  }

  /** Actor canvases copy frames in the actor. This path persists the copy before updating memory. */
  async copyPage(canvasId: string, pageId: string, by: string): Promise<PageCopy | undefined> {
    const canvas = await this.loadPages(canvasId, [pageId])
    if (!canvas) return undefined
    const copying = await this.copySources(canvas, () => pageFrames(canvas, pageId))
    const plan = this.planPageCopy(canvasId, pageId, copying.frames)
    if (!plan) return undefined
    const { source, page, frameIds, guides } = plan
    const now = Date.now()
    requireFeeder(canvasId, 'store.copyPage')
    /* Remap links within the page and preserve links to other pages. */
    const { frames, stored } = await copyFrames(copying, {
      ids: frameIds,
      fields: (frame) => ({
        id: frameIds.get(frame.id)!,
        pageId: page.id,
        approval: null,
        z: stackOf(frame),
        createdAt: now,
        updatedAt: now,
        updatedBy: by,
      }),
    })
    if (this.canvases.get(canvasId) !== canvas) return undefined
    /* Match by ID because a canvas without saved pages recreates its default page on each read. */
    const next = [...canvasPages(canvas)]
    const at = next.findIndex((candidate) => candidate.id === source.id)
    next.splice(at === -1 ? next.length : at + 1, 0, page)
    stand()
    await persist.savePageCopy(
      {
        ...canvas,
        pages: next,
        guides: [...(canvas.guides ?? []), ...guides],
        updatedAt: Math.max(canvas.updatedAt, now),
      },
      frames,
      stored,
    )
    if (this.canvases.get(canvasId) !== canvas) return undefined
    rememberFields(canvas, ['pages', 'guides', 'updatedAt'])
    const live = this.slotCopiedPage(canvas, source, page, guides)
    canvas.frames.push(...frames)
    canvas.frames.sort(byStack)
    for (const frame of frames) this.frameIndex.set(frame.id, canvasId)
    canvas.updatedAt = Math.max(canvas.updatedAt, now)
    /* Save again because a concurrent commit can queue the old page list behind the copy's write. */
    this.saveCanvasLater(canvas)
    return { source, page, pages: live, frames, guides }
  }

  private copySources(canvas: Canvas, select: () => readonly Frame[]) {
    const { isStored } = backendFor(canvas)
    return copySources(canvas.id, select, isStored, () => this.getComponents(canvas.id))
  }

  /** Respect concurrent edits to page names, order and guides. Trim only the copied guides to fit the limit. */
  private slotCopiedPage(
    canvas: Canvas,
    source: CanvasPageInfo,
    page: CanvasPageInfo,
    guides: CanvasGuide[],
  ): CanvasPageInfo[] {
    const live = canvasPages(canvas)
    if (names(live).includes(page.name)) page.name = copyPageName(source.name, names(live))
    const at = live.findIndex((candidate) => candidate.id === source.id)
    const pages = [...live]
    pages.splice(at === -1 ? live.length : at + 1, 0, page)
    canvas.pages = pages
    const room = Math.max(0, MAX_GUIDES - (canvas.guides?.length ?? 0))
    if (guides.length > room) guides.splice(room)
    if (guides.length) canvas.guides = [...(canvas.guides ?? []), ...guides]
    return pages
  }

  /** The actor supplies copied frames separately. Ignore a replay if the page already exists. */
  addCopiedPage(
    canvasId: string,
    plan: Pick<PageCopyPlan, 'source' | 'page' | 'guides'>,
  ): Pick<PageCopy, 'page' | 'pages' | 'guides'> | undefined {
    const canvas = this.getCanvas(canvasId)
    if (!canvas || canvasPages(canvas).some((page) => page.id === plan.page.id)) return undefined
    requireBoundary('store.addCopiedPage')
    this.remember(canvas, ['pages', 'guides', 'updatedAt'])
    const page = { ...plan.page }
    const guides = [...plan.guides]
    const pages = this.slotCopiedPage(canvas, plan.source, page, guides)
    canvas.updatedAt = Math.max(canvas.updatedAt, Date.now())
    this.saveCanvasLater(canvas)
    return { page, pages, guides }
  }

  /** Return deleted guides so peers can remove them. */
  setPages(
    canvasId: string,
    pages: import('../../shared/types.ts').CanvasPageInfo[],
  ): { pages: import('../../shared/types.ts').CanvasPageInfo[]; dropped: CanvasGuide[] } | undefined {
    const canvas = this.getCanvas(canvasId)
    if (!canvas) return undefined
    requireBoundary('store.setPages')
    checkPropertyCommit(canvasId)
    this.remember(canvas, ['pages', 'guides', 'updatedAt'])
    const firstId = canvasPages(canvas)[0]!.id
    for (const frame of canvas.frames) {
      if (!frame.pageId) {
        frame.pageId = firstId
        recordUndo(() => {
          if (frame.pageId === firstId) delete frame.pageId
        })
        this.saveFrameLater(frame, true)
      }
    }
    /* Page list edits must preserve flow starts and backgrounds set independently. */
    const current = canvasPages(canvas)
    const merged = pages.map(({ startFrameId: _start, background: _background, ...page }) => {
      const kept = current.find((p) => p.id === page.id)
      return {
        ...page,
        ...(kept?.figmaSource && !page.figmaSource ? { figmaSource: kept.figmaSource } : {}),
        ...(kept?.startFrameId ? { startFrameId: kept.startFrameId } : {}),
        ...(kept?.background ? { background: kept.background } : {}),
      }
    })
    canvas.pages = merged
    const kept = (guide: CanvasGuide) => merged.some((page) => page.id === guide.pageId)
    const dropped = (canvas.guides ?? []).filter((guide) => !kept(guide))
    if (dropped.length) canvas.guides = canvas.guides!.filter(kept)
    canvas.updatedAt = Date.now()
    this.saveCanvasLater(canvas)
    return { pages: merged, dropped }
  }

  setFlowStart(canvasId: string, pageId: string, frameId: string | null) {
    const canvas = this.getCanvas(canvasId)
    if (!canvas) return undefined
    const pages = canvasPages(canvas)
    if (!pages.some((p) => p.id === pageId)) return undefined
    requireBoundary('store.setFlowStart')
    this.remember(canvas, ['pages', 'updatedAt'])
    canvas.pages = pages.map((page) => {
      if (page.id !== pageId) return page
      const { startFrameId: _previous, ...rest } = page
      return frameId ? { ...rest, startFrameId: frameId } : rest
    })
    canvas.updatedAt = Date.now()
    this.saveCanvasLater(canvas)
    return canvas.pages
  }

  setPageBackground(canvasId: string, pageId: string, background: string | null) {
    const canvas = this.getCanvas(canvasId)
    if (!canvas) return undefined
    const pages = canvasPages(canvas)
    if (!pages.some((p) => p.id === pageId)) return undefined
    requireBoundary('store.setPageBackground')
    this.remember(canvas, ['pages', 'updatedAt'])
    canvas.pages = pages.map((page) => {
      if (page.id !== pageId) return page
      const { background: _previous, ...rest } = page
      return background ? { ...rest, background } : rest
    })
    canvas.updatedAt = Date.now()
    this.saveCanvasLater(canvas)
    return canvas.pages
  }

  setGuide(canvasId: string, guide: CanvasGuide): CanvasGuide | undefined {
    const canvas = this.getCanvas(canvasId)
    if (!canvas) return undefined
    const guides = canvas.guides ?? []
    const exists = guides.some((g) => g.id === guide.id)
    if (!exists && guides.length >= MAX_GUIDES) throw new GuideLimitError()
    requireBoundary('store.setGuide')
    this.remember(canvas, ['guides'])
    canvas.guides = exists ? guides.map((g) => (g.id === guide.id ? guide : g)) : [...guides, guide]
    this.saveCanvasLater(canvas)
    return guide
  }

  setPrintColors(canvasId: string, colors: PrintColor[]): PrintColor[] | undefined {
    const canvas = this.canvases.get(canvasId)
    if (!canvas) return undefined
    requireBoundary('store.setPrintColors')
    this.remember(canvas, ['printColors'])
    canvas.printColors = colors.length ? colors : undefined
    this.saveCanvasLater(canvas)
    return colors
  }

  deleteGuide(canvasId: string, guideId: string): boolean {
    const canvas = this.getCanvas(canvasId)
    if (!canvas?.guides?.some((g) => g.id === guideId)) return false
    requireBoundary('store.deleteGuide')
    this.remember(canvas, ['guides'])
    canvas.guides = canvas.guides.filter((g) => g.id !== guideId)
    this.saveCanvasLater(canvas)
    return true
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
      this.contentAsleep.delete(id)
      this.reachLoaded.delete(id)
      this.revisionsUsed.delete(id)
      this.lifecycle.forgetCanvas(id)
      persist.dropFrameSaves(c.frames)
      persist.deleteCanvas(id)
    })
    return c
  }

  async claimCanvas(id: string, userId: string): Promise<Canvas | undefined> {
    const c = this.getCanvas(id)
    if (!c || c.ownerId) return undefined
    requireBoundary('store.claimCanvas')
    /* Only the first claim may set the owner, even across servers. */
    if (!(await accessWrite(persist.claimCanvasRow(id, userId)))) return undefined
    revokeActorAccess(id)
    if (this.canvases.get(id) !== c) return undefined
    c.ownerId = userId
    this.accessChanged(c, true)
    return c
  }

  /** Privacy changes must leave the design's updatedAt intact. */
  async setLinkAccess(id: string, mode: LinkAccess): Promise<Canvas | undefined> {
    const c = this.getCanvas(id)
    if (!c) return undefined
    requireBoundary('store.setLinkAccess')
    if (!(await this.storeAccess(c, { linkAccess: mode }))) return undefined
    if (mode === 'none') delete c.linkAccess
    else c.linkAccess = mode
    this.accessChanged(c, false)
    return c
  }

  /**
   * The caller authorizes the move. Undefined means personal. `closeSharing` also revokes link and gallery
   * access atomically.
   */
  async setWorkspace(id: string, workspaceId: string | undefined, closeSharing = false): Promise<Canvas | undefined> {
    const c = this.getCanvas(id)
    if (!c) return undefined
    requireBoundary('store.setWorkspace')
    /* Folders belong to one workspace, so moves always land at the top level. */
    const change: persist.CanvasAccessChange = { workspaceId: workspaceId ?? null, folderId: null }
    if (closeSharing) {
      change.linkAccess = 'none'
      change.unlist = true
    }
    const written = await this.storeAccess(c, change)
    if (!written) return undefined
    if (workspaceId) c.workspaceId = workspaceId
    else delete c.workspaceId
    delete c.folderId
    if (closeSharing || written.linkClosed || written.unlisted) this.closeSharing(c)
    /* Moving a library can change other canvases' dependencies. */
    this.reachChanged()
    this.accessChanged(c, true)
    return c
  }

  /** Apply a workspace sharing restriction that already committed in the database. */
  closePublicSharing(canvasIds: readonly string[]): string[] {
    const closed: string[] = []
    for (const id of canvasIds) {
      const c = this.canvases.get(id)
      if (!c || (!c.linkAccess && c.publishedAt === undefined)) continue
      requireBoundary('store.closePublicSharing')
      closed.push(id)
      this.closeSharing(c)
    }
    return closed
  }

  private closeSharing(c: Canvas) {
    delete c.linkAccess
    this.unlist(c)
  }

  /** The caller authorizes the move. Undefined means the top level of the workspace. */
  async setFolder(id: string, folderId: string | undefined): Promise<Canvas | undefined> {
    const c = this.getCanvas(id)
    if (!c?.workspaceId) return undefined
    requireBoundary('store.setFolder')
    if (!(await this.storeAccess(c, { folderId: folderId ?? null }))) return undefined
    if (folderId) c.folderId = folderId
    else delete c.folderId
    this.accessChanged(c, false)
    return c
  }

  /** The database has already moved these canvases back to personal space. */
  detachWorkspace(canvasIds: readonly string[]) {
    for (const id of canvasIds) {
      const c = this.canvases.get(id)
      if (!c) continue
      requireBoundary('store.detachWorkspace')
      delete c.workspaceId
      delete c.folderId
      this.reachChanged()
      persist.noteActorSettings(c)
      this.accessListener(id, true)
    }
  }

  /** Editing a listing must preserve its original publish date and the design's updatedAt. */
  async listCanvas(
    id: string,
    listing: { description: string; category: CommunityCategory } | null,
  ): Promise<Canvas | undefined> {
    const c = this.getCanvas(id)
    if (!c) return undefined
    requireBoundary('store.listCanvas')
    const publishedAt = await accessWrite(
      persist.writeCanvasListing(
        id,
        listing && { description: listing.description || null, category: listing.category },
      ),
    )
    if (this.canvases.get(id) !== c) return undefined
    if (publishedAt === null || !listing) {
      this.unlist(c)
      return c
    }
    c.publishedAt = publishedAt
    c.category = listing.category
    if (listing.description) c.description = listing.description
    else delete c.description
    return c
  }

  private unlist(c: Canvas) {
    delete c.publishedAt
    delete c.description
    delete c.category
  }

  recordCommunityCopy(id: string) {
    const c = this.getCanvas(id)
    if (!c) return
    requireBoundary('store.recordCommunityCopy')
    this.remember(c, ['copyCount'])
    c.copyCount = (c.copyCount ?? 0) + 1
    this.saveCanvasLater(c)
  }

  /** Reinviting a member preserves their role. Use setMemberRole to change it. */
  async addMember(
    canvasId: string,
    userId: string,
    addedBy: string,
    role: CanvasRole = 'edit',
  ): Promise<Canvas | undefined> {
    const c = this.getCanvas(canvasId)
    if (!c || c.ownerId === userId || c.memberIds?.includes(userId)) return c
    requireBoundary('store.addMember')
    await accessWrite(persist.saveMember(canvasId, userId, addedBy, Date.now(), role))
    if (this.canvases.get(canvasId) !== c) return undefined
    if (!c.memberIds?.includes(userId)) {
      ;(c.memberIds ??= []).push(userId)
      if (role !== 'edit') c.memberRoles = { ...c.memberRoles, [userId]: role }
    }
    this.accessListener(canvasId, false)
    return c
  }

  async setMemberRole(canvasId: string, userId: string, role: CanvasRole): Promise<boolean> {
    const c = this.getCanvas(canvasId)
    if (!c?.memberIds?.includes(userId)) return false
    requireBoundary('store.setMemberRole')
    await accessWrite(persist.saveMemberRole(canvasId, userId, role))
    if (this.canvases.get(canvasId) !== c) return false
    const { [userId]: _was, ...others } = c.memberRoles ?? {}
    const next = role === 'edit' ? others : { ...others, [userId]: role }
    if (Object.keys(next).length) c.memberRoles = next
    else delete c.memberRoles
    revokeActorAccess(canvasId) // canvas-actors: their actor socket reconnects with the new role
    this.accessListener(canvasId, false)
    return true
  }

  async removeMember(canvasId: string, userId: string): Promise<boolean> {
    const c = this.getCanvas(canvasId)
    if (!c?.memberIds?.includes(userId)) return false
    requireBoundary('store.removeMember')
    await accessWrite(persist.deleteMember(canvasId, userId))
    return this.canvases.get(canvasId) === c && this.memberRemoved(canvasId, userId)
  }

  /** Apply a membership removal already committed in the database. */
  memberRemoved(canvasId: string, userId: string): boolean {
    const c = this.canvases.get(canvasId)
    if (!c?.memberIds?.includes(userId)) return false
    requireBoundary('store.memberRemoved')
    c.memberIds.splice(c.memberIds.indexOf(userId), 1)
    if (c.memberRoles?.[userId]) {
      const { [userId]: _gone, ...others } = c.memberRoles
      if (Object.keys(others).length) c.memberRoles = others
      else delete c.memberRoles
    }
    revokeActorAccess(canvasId) // canvas-actors: the removed member's actor socket closes
    this.accessListener(canvasId, false)
    return true
  }

  setDecisionCapture(canvasId: string, enabled: boolean) {
    const canvas = this.getCanvas(canvasId)
    if (!canvas) return false
    requireBoundary('store.setDecisionCapture')
    this.remember(canvas, ['decisionCaptureEnabled'])
    canvas.decisionCaptureEnabled = enabled
    this.saveCanvasLater(canvas)
    return true
  }

  renameCanvas(id: string, name: string) {
    const c = this.getCanvas(id)
    if (!c) return undefined
    requireBoundary('store.renameCanvas')
    this.remember(c, ['name', 'updatedAt'])
    c.name = name
    c.updatedAt = Date.now()
    this.saveCanvasLater(c)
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
    if (def.source && def.source.canvasId !== replaced?.source?.canvasId) this.reachChanged(canvasId)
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
      const historyWhole = this.revisionsUsed.has(canvasId)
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

  setGuideline(
    canvasId: string,
    name: string,
    markdown: string,
    by: string,
    pos?: { x: number; y: number },
    title?: string,
  ): GuidelineDoc | undefined {
    const c = this.getCanvas(canvasId)
    if (!c) return undefined
    requireBoundary('store.setGuideline')
    this.remember(c, ['guidelines', 'updatedAt'])
    const docs = (c.guidelines ??= [])
    const now = Date.now()
    let doc = docs.find((d) => d.name === name)
    if (doc) {
      doc.markdown = markdown
      doc.updatedAt = now
      doc.updatedBy = by
      if (pos) Object.assign(doc, pos)
      if (title !== undefined) doc.title = title || undefined
    } else {
      const placed = pos ?? this.placeGuideline(c, docs.length)
      doc = { name, markdown, ...(title ? { title } : {}), updatedAt: now, updatedBy: by, ...placed }
      docs.push(doc)
      docs.sort((a, b) => a.name.localeCompare(b.name))
    }
    c.updatedAt = now
    this.storeGuideline(c, name)
    this.saveCanvasLater(c)
    return doc
  }

  private placeGuideline(c: Canvas, index: number): { x: number; y: number } {
    const CARD_W = 360
    if (!c.frames.length) return { x: 120, y: 120 + index * 380 }
    const minX = Math.min(...c.frames.map((f) => f.x))
    const minY = Math.min(...c.frames.map((f) => f.y))
    return { x: minX - CARD_W - 100, y: minY + index * 380 }
  }

  patchGuideline(
    canvasId: string,
    name: string,
    patch: { x?: number; y?: number; title?: string },
  ): GuidelineDoc | undefined {
    const c = this.getCanvas(canvasId)
    const doc = c?.guidelines?.find((d) => d.name === name)
    if (!c || !doc) return undefined
    requireBoundary('store.patchGuideline')
    this.remember(c, ['guidelines'])
    if (patch.x !== undefined) doc.x = patch.x
    if (patch.y !== undefined) doc.y = patch.y
    if (patch.title !== undefined) doc.title = patch.title || undefined
    this.storeGuideline(c, name)
    return doc
  }

  deleteGuideline(canvasId: string, name: string): boolean {
    const c = this.getCanvas(canvasId)
    const idx = c?.guidelines?.findIndex((d) => d.name === name) ?? -1
    if (!c || idx === -1) return false
    requireBoundary('store.deleteGuideline')
    this.remember(c, ['guidelines', 'updatedAt'])
    c.guidelines!.splice(idx, 1)
    c.updatedAt = Date.now()
    this.storeGuideline(c, name)
    this.saveCanvasLater(c)
    return true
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
    c.frames.push(frame)
    c.frames.sort(byStack)
    this.frameIndex.set(id, canvasId)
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
      c.frames.push(frame)
      c.frames.sort(byStack)
      this.frameIndex.set(frameId, canvasId)
    })
    this.touchCanvas(c, Date.now())
    atCommit(() => (this.frameIndex.has(frameId) ? undefined : () => persist.deleteFrame(frameId, canvasId)))
    this.saveCanvasLater(c)
    return frame
  }
}

export const store = new Store()

function takeWoken(
  frame: Frame,
  stored: string,
  { prepared, snapshot }: { prepared: ReturnType<typeof preparePageFrame>; snapshot: readonly ComponentDef[] },
) {
  const { view, verified, map, notices } = prepared
  for (const [reason, componentId] of notices) reportRender(frame.canvasId, frame.id, reason, componentId)
  setHtml(frame, view ?? stored)
  if (view === undefined) return
  retainCompactRead(frame, stored, view, snapshot, verified)
  if (map) keepFrameMap(frame, unpackMap(stored, view, map, snapshot))
}

function copiedPreview(source: Canvas, frameIds: ReadonlyMap<string, string>): Partial<Canvas> {
  const thumbnail = source.thumbnailFrameId && frameIds.get(source.thumbnailFrameId)
  const preview = source.previewFrameId ? frameIds.get(source.previewFrameId) : source.previewFrameId
  return {
    ...(thumbnail ? { thumbnailFrameId: thumbnail } : {}),
    ...(preview !== undefined ? { previewFrameId: preview } : {}),
  }
}
