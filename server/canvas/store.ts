import { checkPropertyCommit } from './frames/propertyCommit.ts'
import { CanvasLifecycle, type HoldScope, type PageScope, framesOf } from './canvasLifecycle.ts'
import { upsertTokens, keepThemes, moveTheme } from './components/tokenState.ts'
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
import {
  annotationVersion,
  approvalAfterDesignChange,
  isDesignChange,
  nextVersion,
  pageMoveZ,
  placeNewFrame,
} from '../../shared/frameFields.ts'
import {
  isCanvasElement,
  forgetView,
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
import { contentOf, noteContent, noteUndone } from './frames/contentVersion.ts'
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

// Cold joins can reach many canvases at once. Each load submits one frame
// at a time and shares two workers, separate from edits and propagation.
const pageFramesPool = framePool<Parameters<typeof preparePageFrame>[0], ReturnType<typeof preparePageFrame>>(
  new URL('./frames/pageFrameWorker.ts', import.meta.url),
  2,
)

/** actors read at once when a canvas's content load reaches other canvases (its libraries) */
const CONTENT_READS_AT_ONCE = 4

const DONE = Promise.resolve()
/** `openReach` when nothing was left unread */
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

/** A canvas was looked up (`getCanvas`) that is not in memory: its entry point did not
 *  `await store.open` it first. Thrown rather than answering "no such
 *  canvas", as an unloaded frame's html throws `FrameHtmlNotLoadedError`. */
export class CanvasNotLoadedError extends Error {
  readonly canvasId: string

  constructor(canvasId: string) {
    super(`canvas ${canvasId} was looked up before it was loaded: await store.open at the entry point`)
    this.canvasId = canvasId

    this.name = 'CanvasNotLoadedError'
  }
}

/** A hold that keeps a canvas in memory and pins none of its pages: a request that reads no frame HTML. */
export const NO_PAGES: HoldScope = { pages: [], frames: [] }

export type PageCopy = {
  source: CanvasPageInfo
  page: CanvasPageInfo
  pages: CanvasPageInfo[]
  frames: Frame[]
  guides: CanvasGuide[]
}

/** A page copy worked out and not yet made: the page it copies, the page it makes (named
 *  against the list as it stood; named again when it joins the list), the id each frame of
 *  the page is copied under, and the copies of the page's guides. */
export type PageCopyPlan = {
  source: CanvasPageInfo
  page: CanvasPageInfo
  frameIds: Map<string, string>
  guides: CanvasGuide[]
}

const names = (pages: CanvasPageInfo[]) => pages.map((page) => page.name)

/** Where a canvas in memory keeps its design. By what the canvas says and not by who takes its writes
 *  (`backendOf`): a new one is loaded and open there before the operation that makes it commits. */
const backendFor = (canvas: Canvas): CanvasBackend => backendNamed(canvas.frameStore)

/** A definition's history with the revisions read for it: the newest `MAX_COMPONENT_HISTORY`,
 *  oldest first. A row at or after the definition's own revision is from one made earlier
 *  under its id, never a past of this one. */
function joinedHistory(stored: readonly ComponentSnapshot[], def: ComponentDef): ComponentSnapshot[] {
  const byRev = new Map<number, ComponentSnapshot>()
  for (const entry of stored) if (entry.rev < def.rev) byRev.set(entry.rev, entry)
  for (const entry of def.history) byRev.set(entry.rev, entry)
  return [...byRev.values()].sort((a, b) => a.rev - b.rev).slice(-MAX_COMPONENT_HISTORY)
}

/** Something another module keeps in memory for each open canvas (`store.keepPerCanvas`). */
interface KeptPerCanvas {
  /** Undefined when the canvas's share is in memory (which counts as using it), else its read. */
  load(canvasId: string): Promise<void> | undefined
  /** Drop the share of each canvas `idle` passes: last used at `usedAt`, and not open now. */
  evict(idle: (canvasId: string, usedAt: number) => boolean): void
}

/**
 * In-memory canvas/frame state — the hot path for reads, reveals and
 * broadcasts. Every committed mutation is stored through db/persist.ts:
 * rows with the commit, frames and components shortly after it.
 *
 * Every write here is journaled (server/db/writes/journal.ts): memory changes at once,
 * with a way back recorded, and the database write waits for the commit of
 * the operation it is part of. An operation that is refused part of the way
 * leaves memory as it was and the database untouched. An undo puts back only
 * what is still its own (server/canvas/ownChange.ts): what someone else has written
 * since is theirs. The copies (duplicateCanvas, duplicatePage) are the exception:
 * they are durable before memory changes, and are not undone.
 *
 * A canvas in memory holds its frames but not their HTML, which is most of
 * the data: a read of the canvas leaves it out and it is read per page when
 * something needs it (frameHtml.ts). Entry points (a REST route, the room join, an MCP tool,
 * an agent run, a job) await `loadPages` for the pages they work on, or
 * `load` for the whole canvas; everything past them reads the store
 * synchronously as before. `evictIdle` drops the HTML of a page nobody has
 * used for a while, never one that is held, in use or waiting on a write.
 * Components' earlier revisions are left out too, and read per canvas when
 * something needs them (`loadRevisions`).
 *
 * A whole canvas leaves memory too, once nothing has used it for `CANVAS_IDLE_MS`
 * (`evictIdle`), and the next `open` of it reads it again from the database. Entry points
 * open the canvas they work on (`open`, `openFrame`, or any load, which opens first); a
 * `getCanvas` of one that is not in memory throws `CanvasNotLoadedError` instead of
 * answering "no such canvas". Boot reads none. A canvas kept on an actor leaves like any other,
 * once its actor's commits are in memory (`dropIdleCanvases`).
 */
class Store {
  canvases = new Map<string, Canvas>()
  private frameIndex = new Map<string, string>() // frameId -> canvasId
  /** the page copy in flight per canvas, so the next one waits for it */
  private pageCopies = new Map<string, Promise<unknown>>()
  /** canvases whose components and tokens did not come with their rows and are not in memory yet
   *  (server/canvas/canvasContent.ts) -> how they are read; and the reads in flight */
  private contentAsleep = new Map<string, () => Promise<LoadedContent>>()
  private contentReading = new Map<string, Promise<void>>()
  /** the other canvases reading this one's components reaches into (wired by index.ts: its
   *  libraries and the canvases its linked components come from) */
  private contentReach: (canvas: Canvas) => Iterable<string> = () => []
  /** reads into memory what `contentReach` looks at that may have left it (the
   *  canvas's workspace libraries), before it is asked; wired with it. Answers the ones it could
   *  not read */
  private openReach: (canvas: Canvas) => Promise<ReadonlySet<string>> = () => NOTHING_MISSED
  /* canvas-actors: is a canvas's feeder still at work (commits waiting, a re-read on its way or
     due again)? Then it stays in memory. Wired by server/canvas/canvasWrites.ts */
  private actorFeeding: (canvasId: string) => boolean = () => false
  /** canvases whose reach is in memory with them: nothing to work out for these (`loadContent`) */
  private reachLoaded = new Set<string>()
  /** canvases whose components' earlier revisions are in memory (`loadRevisions`), or come with
   *  their components -> when something last asked for them; and the reads in flight */
  private revisionsUsed = new Map<string, number>()
  private revisionsReading = new Map<string, Promise<void>>()
  /** what other modules keep per open canvas (`keepPerCanvas`) */
  private keptPerCanvas: KeptPerCanvas[] = []
  /** canvases whose preview is worked out even if that reads frames (the thumbnail changed) */
  private previewWanted = new Set<string>()

  /** What a canvas's backend reads it into. */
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

  /** Take back what is about to be changed of these fields of the canvas if the transaction is
   *  undone. */
  private remember(c: Canvas, keys: readonly (keyof Canvas)[]) {
    recordUndo(rememberFields(c, keys))
  }

  /** The canvas's row is stored once per operation, with what the canvas holds at its commit. */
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

  /** A token's row, and a guide's, follow what the canvas has under that name at the commit: an undo
   *  back to a savepoint puts copies in the place of the ones a write held. */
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

  /** The preview worked out again when frames were read is stored on its own, not with the
   *  request that read them. */
  private savePreview(c: Canvas) {
    if (this.refreshPreview(c)) detached(() => transaction(() => this.saveCanvasLater(c)))
  }

  /** Store a change of who may open the canvas before memory changes (`accessWrite`: it throws
   *  AccessNotSaved when Postgres did not take it, and nothing changes). Memory then follows the
   *  row, so it is not undone with the operation. Undefined when the canvas went meanwhile; a move
   *  into a workspace that has stopped sharing closes its link and its gallery listing too (`linkClosed`,
   *  `unlisted`). */
  private async storeAccess(
    c: Canvas,
    change: persist.CanvasAccessChange,
  ): Promise<{ linkClosed: boolean; unlisted: boolean } | undefined> {
    const written = await accessWrite(persist.writeCanvasAccess(c.id, change))
    /* The socket outlives eviction. Revoke on commit even if this copy is gone. */
    if (written.token) revokeActorAccess({ id: c.id, token: written.token })
    return this.canvases.get(c.id) === c ? written : undefined
  }

  /** Memory took a stored access change: its room decides its connections again at once (the row
   *  is written whatever the rest of the operation does), and a new owner or workspace is a new
   *  team. */
  private accessChanged(c: Canvas, teamChanged: boolean) {
    persist.noteActorSettings(c)
    this.accessListener(c.id, teamChanged)
  }

  /* Who hears that who may open a canvas changed, once the change commits: the server's room
     (server/realtime/access.ts), which decides its connections again, since each keeps the role it joined
     with. */
  private accessListener: (canvasId: string, teamChanged: boolean) => void = () => {}

  onAccessChanged(listener: (canvasId: string, teamChanged: boolean) => void) {
    this.accessListener = listener
  }

  /** A design edit landed: the canvas is as recent as it. */
  private touchCanvas(c: Canvas, at: number) {
    this.remember(c, ['updatedAt'])
    c.updatedAt = at
  }

  /** The frame row is written after the commit that keeps the frame; `now` skips the debounce. */
  private saveFrameLater(frame: Frame, now = false) {
    atCommit(
      () => (this.getFrame(frame.id) === frame ? () => persist.saveFrame(frame, now) : undefined),
      `frame:${frame.id}`,
    )
  }

  constructor() {
    /* a missed load still fails, but the frame's page is on its way for a retry */
    setHtmlMissHandler((canvasId, frameId) => {
      this.loadForFrames(canvasId, [frameId]).catch((error: unknown) =>
        console.error('[store] loading after a miss failed', canvasId, error),
      )
    })
    /* likewise for components and tokens read before they came from the canvas's actor */
    setContentMissHandler((canvasId) => {
      this.loadContent(canvasId).catch((error: unknown) =>
        console.error('[store] loading content after a miss failed', canvasId, error),
      )
    })
  }

  init(canvases: Canvas[]) {
    for (const c of canvases) this.adopt(c)
  }

  /** Take a canvas read from the database into memory. */
  private adopt(c: Canvas) {
    c.pages = canvasPages(c)
    this.canvases.set(c.id, c)
    const backend = backendFor(c)
    const readContent = backend.contentLeftOut(c)
    if (readContent) {
      this.contentAsleep.set(c.id, readContent)
      /* the components come with their earlier revisions: there are none to read apart */
      this.revisionsUsed.set(c.id, Date.now())
    }
    for (const f of c.frames) {
      /* A frame whose page is gone (the server died between a frame move
         and the page's deletion: moves persist on a debounce, pages at
         once) rejoins the first page instead of vanishing from every page. */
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

  /**
   * The canvas, with its metadata, components and tokens in memory: what every entry point (a
   * route, a room message, a tool, a job) awaits before it works on a canvas, and the one way to
   * have a canvas that may not be in memory. Read from the database the first time (shared by
   * concurrent calls) and kept until it is idle (`evictIdle`): an open counts as using it, so an
   * entry point that awaits something slow afterwards holds it (`hold`) for its length. Frame
   * HTML is not read: `loadPages` and the other loads, which open first, read it per page.
   * Undefined for a canvas that does not exist.
   */
  async open(canvasId: string): Promise<Canvas | undefined> {
    if (!this.canvases.has(canvasId) && !(await this.lifecycle.readIn(canvasId))) return undefined
    await this.loadContent(canvasId)
    return this.canvases.get(canvasId)
  }

  /** The frame, its canvas opened (`open`): for an entry point that names a frame alone.
   *  Undefined when there is no such frame. */
  async openFrame(frameId: string): Promise<Frame | undefined> {
    const canvasId = this.frameIndex.get(frameId) ?? (await persist.frameCanvasId(frameId))
    if (!canvasId || !(await this.open(canvasId))) return undefined
    return this.getFrame(frameId)
  }

  /** The canvas with every frame's HTML in memory (`loadPages` of every
   *  page), for work on the whole canvas. Undefined for a canvas that does
   *  not exist. */
  load(canvasId: string): Promise<Canvas | undefined> {
    return this.loadPages(canvasId, 'all')
  }

  /** The canvas with the HTML of every frame on these pages, and of
   *  `frameIds` wherever they are, in memory: read from the database (or the
   *  canvas's actor) the first time, shared by concurrent calls, and kept
   *  until `evictIdle` drops the page. Undefined for a canvas that does not
   *  exist. */
  loadPages(canvasId: string, pageIds: readonly string[] | 'all', frameIds: readonly string[] = []) {
    return this.lifecycle.loadPages(canvasId, pageIds, frameIds)
  }

  /** The canvas's components, tokens and token themes in memory, and those of the canvases
   *  reading them reaches into (its workspace's libraries, the canvases its linked components
   *  came from). They are read with the canvas, except for one whose backend keeps them elsewhere
   *  (`CanvasBackend.contentLeftOut`): that one's are read from there the first time, shared by
   *  concurrent calls, and kept from then on. Every entry point that
   *  can reach a canvas awaits this (or a frame load, which does) before reading the store
   *  synchronously. Rejects when the canvas's own actor does not answer: a canvas is never
   *  shown as one with no components because its actor was away. A canvas it reaches into
   *  whose actor is away is left out instead (`loadOthers`), and asked again next time.
   *  Nothing is worked out for a canvas that is loaded with its reach loaded, which is every
   *  call but the first: what a canvas reaches is looked at again only when it may have
   *  changed (`reachChanged`, which a canvas leaving memory calls too). The canvases
   *  it reaches into that left memory are read again here (its workspace's libraries, found by
   *  their rows: `openReach`). */
  loadContent(canvasId: string): Promise<void> {
    if (!this.canvases.has(canvasId))
      return this.lifecycle.readIn(canvasId).then((read) => (read ? this.loadContent(canvasId) : undefined))
    this.lifecycle.useCanvas(canvasId)
    const content = this.loadOwnContent(canvasId)
    let reads: Promise<void>[] | undefined
    for (const kept of this.keptPerCanvas) {
      const read = kept.load(canvasId)
      if (read) (reads ??= []).push(read)
    }
    if (content === DONE && !reads) return DONE
    /* a canvas whose content is being read counts as loading, so the idle drop never takes it
       from under the read (an actor's answer can take longer than the idle time) */
    return this.lifecycle.loading(canvasId, reads ? Promise.all([content, ...reads]).then(() => undefined) : content)
  }

  /** What another module keeps in memory for each open canvas (its agent tasks:
   *  server/canvas/actions/logs.ts) is read with the canvas's content (`loadContent`) and let go once the
   *  canvas is idle (`evictIdle`): no page in memory, nothing loading, holding or using it. */
  keepPerCanvas(kept: KeptPerCanvas) {
    this.keptPerCanvas.push(kept)
  }

  private loadOwnContent(canvasId: string): Promise<void> {
    /* what a canvas reaches into may have left memory: read again when it opens */
    if (this.reachLoaded.has(canvasId) && !this.contentAsleep.has(canvasId)) return DONE
    const canvas = this.canvases.get(canvasId)
    return canvas ? this.wakeContent(canvas) : DONE
  }

  /**
   * The one way to have other canvases' components and tokens in memory before reading
   * them: what a canvas reaches into when it is opened, and every route and tool that reads
   * across canvases (an import, the lists of what can be imported, a library asked which
   * canvases use it). Reads the ones still in their actors, a few at a time, and answers the
   * ones that could not be read. `tolerant`: such a canvas is logged, left as it is and
   * named in the answer, for the caller to leave out; otherwise the first one rejects.
   * Read them afterwards with `componentsIfLoaded` / `tokensIfLoaded`, which answer nothing
   * for a canvas left out. A canvas that left memory is read again here too (and
   * stays while a canvas in use reaches into it: `evictIdle`).
   */
  async loadOthers(canvasIds: Iterable<string>, { tolerant }: { tolerant: boolean }): Promise<Set<string>> {
    const unavailable = new Set<string>()
    const ids = [...new Set(canvasIds)]
    /* asked for counts as used, so one already in memory stays while its reader works */
    for (const id of ids) if (this.canvases.has(id)) this.lifecycle.useCanvas(id)
    /* a canvas not in memory is read whole first (`readIn`); one with no row is left out */
    const asleep = ids.filter((id) => this.contentAsleep.has(id) || !this.canvases.has(id))
    /* an actor answers one call at a time, and each canvas is a few: several canvases at once */
    let next = 0
    const reader = async () => {
      while (next < asleep.length) {
        const id = asleep[next++]!
        try {
          if (this.canvases.has(id) || (await this.lifecycle.readIn(id))) await this.readContent(id)
        } catch (error) {
          if (!tolerant) throw error
          console.error('[store] a canvas another one reads from could not be read; left out', id, error)
          unavailable.add(id)
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(CONTENT_READS_AT_ONCE, asleep.length) }, reader))
    return unavailable
  }

  /** Another canvas's components, for a reader working on a different canvas: undefined
   *  when that canvas is gone or its content is not in memory (`loadOthers` left it out, or
   *  was not asked), so the reader leaves it out rather than failing its own canvas. */
  componentsIfLoaded(canvasId: string): ComponentDef[] | undefined {
    const canvas = this.canvases.get(canvasId)
    return canvas && contentLoaded(canvas) ? (canvas.components ?? []) : undefined
  }

  /** Another canvas's tokens, on the same terms as `componentsIfLoaded`. */
  tokensIfLoaded(canvasId: string): DesignToken[] | undefined {
    const canvas = this.canvases.get(canvasId)
    return canvas && contentLoaded(canvas) ? (canvas.tokens ?? []) : undefined
  }

  /** Are the canvas's components and tokens in memory? */
  contentLoaded(canvasId: string): boolean {
    const canvas = this.canvases.get(canvasId)
    return !!canvas && contentLoaded(canvas)
  }

  /**
   * The canvas's components' earlier revisions in memory (`ComponentDef.history`): read from
   * the database the first time something needs them, shared by concurrent calls, and dropped
   * again by `evictIdle` once the canvas has been left alone. Boot reads none. What needs them:
   * every write to the canvas (a write may merge a stale save against the revision an instance
   * was made from, or add a revision: `runCanvasWrite`), reading a stored frame that holds
   * instances behind their component (`readsKeptRevisions`), the history routes and tools, and
   * a copy of the canvas. Until then a definition's history holds only what was added since
   * (nothing, after a boot), and the database keeps the rest (persist.saveComponent's
   * `historyWhole`). A
   * canvas whose components live in its actor gets them with its content (`loadContent`).
   */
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

  /** Undefined when the canvas's revisions are in memory, else their load (`loadRevisions`):
   *  for a caller that runs at once when it can (`runCanvasWrite`). */
  revisionsGate(canvasId: string): Promise<void> | undefined {
    return this.revisionsReady(canvasId) ? undefined : this.loadRevisions(canvasId)
  }

  /** Are the revisions in memory, or is there nothing to read? Counts as asking for them. */
  private revisionsReady(canvasId: string): boolean {
    const canvas = this.canvases.get(canvasId)
    if (!canvas) return true
    if (!this.revisionsUsed.has(canvasId)) {
      if (canvas.components?.length) return false
      /* no components: nothing to read */
      this.takeRevisions(canvas, new Map())
    }
    this.revisionsUsed.set(canvasId, Date.now())
    return true
  }

  /** The revisions read for a canvas, joined to what its definitions gained since (a revision
   *  added before they were read is in memory alone until its row lands). A definition's
   *  history is filled in place: it is the same definition, now with its past. */
  private takeRevisions(canvas: Canvas, read: ReadonlyMap<string, readonly ComponentSnapshot[]>) {
    for (const def of canvas.components ?? []) {
      const stored = read.get(def.id)
      if (stored?.length) def.history = joinedHistory(stored, def)
    }
    this.revisionsUsed.set(canvas.id, Date.now())
  }

  /** Drop the revisions of canvases nobody has asked for them for `idleMs`, unless the canvas
   *  has pages in memory, is being read, held or in use, or memory holds revisions that could not
   *  be read again (`CanvasBackend.revisionsStored`). */
  private evictRevisions(idleMs: number, now: number) {
    for (const [canvasId, usedAt] of this.revisionsUsed) {
      if (now - usedAt < idleMs || this.isBusy(canvasId)) continue
      const canvas = this.canvases.get(canvasId)
      if (canvas && !backendFor(canvas).revisionsStored(canvasId)) continue
      /* the next read sets persist's note of what is filed for it afresh */
      for (const def of canvas?.components ?? []) def.history = []
      this.revisionsUsed.delete(canvasId)
    }
  }

  isBusy(canvasId: string): boolean {
    return this.lifecycle.isBusy(canvasId)
  }

  /** canvas-actors: what tells the idle drop an actor canvas's feeder is still at work */
  keepActorCanvasWhile(feeding: (canvasId: string) => boolean) {
    this.actorFeeding = feeding
  }

  /** wired by index.ts: the canvases reading this one's components reaches into */
  setContentReach(
    reach: (canvas: Canvas) => Iterable<string>,
    open: (canvas: Canvas) => Promise<ReadonlySet<string>> = () => NOTHING_MISSED,
  ) {
    this.contentReach = reach
    this.openReach = open
  }

  /** What this canvas reaches into may have changed (it linked a component from another
   *  canvas), or what any canvas does (a library published or withdrew, a canvas moved
   *  between workspaces): worked out again on its next `loadContent`. */
  reachChanged(canvasId?: string) {
    if (canvasId === undefined) this.reachLoaded.clear()
    else this.reachLoaded.delete(canvasId)
  }

  private async wakeContent(canvas: Canvas) {
    await this.readContent(canvas.id)
    /* its workspace's libraries that left memory, read again first. Not read just now: left
       out, and asked again by the next call */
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
    /* known only now: which canvases its linked components come from */
    const unavailable = await this.loadOthers(this.contentReach(canvas), { tolerant: true })
    /* one that was left out is asked again by the next call */
    if (opened && !unavailable.size && this.canvases.get(canvas.id) === canvas) this.reachLoaded.add(canvas.id)
  }

  /** Read one canvas's content that its rows lack, once: a second caller waits for the first.
   *  Counts as a load of that canvas, whoever reads it (its own open, or another canvas's reader
   *  in `loadOthers`), so the idle drop never takes it from under the read. */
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

  /** What a write to these frames may read: their pages, and every component
   *  main on the canvas (a write that carries a main asks whether that main
   *  lives in another frame, and a deleted one's component looks for it). */
  async loadForFrames(canvasId: string, frameIds: readonly string[]): Promise<Canvas | undefined> {
    /* which frames hold a main is told by the canvas's components */
    if (!(await this.open(canvasId))) return undefined
    const { pages, frames } = this.framesScope(canvasId, frameIds)
    return this.loadPages(canvasId, pages, frames)
  }

  /** What drawing on a page may read: its frames and the component mains. */
  async loadForPage(canvasId: string, pageId: string): Promise<Canvas | undefined> {
    if (!(await this.open(canvasId))) return undefined
    const { pages, frames } = this.pageScope(canvasId, pageId)
    return this.loadPages(canvasId, pages, frames)
  }

  /** What a write to these frames reads (`loadForFrames`), for `hold`. */
  framesScope(canvasId: string, frameIds: readonly string[]): PageScope {
    const canvas = this.canvases.get(canvasId)
    const pages = frameIds.flatMap((id) => {
      const frame = this.getFrame(id)
      return canvas && frame && frame.canvasId === canvasId ? [framePageId(canvas, frame)] : []
    })
    return { pages, frames: [...frameIds, ...this.mainFrameIds(canvasId)] }
  }

  /** What a write to this one frame reads when nobody has its page open: the frame and the
   *  component mains, without the rest of the page. */
  frameScope(canvasId: string, frameId: string): PageScope {
    return { pages: [], frames: [frameId, ...this.mainFrameIds(canvasId)] }
  }

  /** What drawing on a page reads (`loadForPage`), for `hold`. */
  pageScope(canvasId: string, pageId: string): PageScope {
    return { pages: [pageId], frames: this.mainFrameIds(canvasId) }
  }

  private mainFrameIds(canvasId: string): string[] {
    return this.getComponents(canvasId).flatMap((def) => (def.mainFrameId ? [def.mainFrameId] : []))
  }

  /** The frame with what a write to it may read in memory (`loadForFrames`), its canvas opened
   *  first (`openFrame`); undefined when the frame is gone. */
  async loadFrame(frameId: string): Promise<Frame | undefined> {
    const frame = await this.openFrame(frameId)
    if (frame) await this.loadForFrames(frame.canvasId, [frameId])
    return this.getFrame(frameId)
  }

  /** The canvas's frames are these, as its backend has them (`CanvasMemory.setFrames`). */
  private setFrames(canvas: Canvas, frames: readonly Frame[], unread: readonly Frame[]) {
    for (const { id } of canvas.frames) if (this.frameIndex.get(id) === canvas.id) this.frameIndex.delete(id)
    for (const { id } of frames) this.frameIndex.set(id, canvas.id)
    canvas.frames.splice(0, canvas.frames.length, ...frames)
    canvas.frames.sort(byStack)
    for (const frame of unread) noteRefsUnknown(frame)
  }

  /** Load the canvas's revisions when reading any of these stored frames looks at them. */
  private async revisionsToRead(canvasId: string, stored: Iterable<string>) {
    const canvas = this.canvases.get(canvasId)
    if (!canvas || this.revisionsUsed.has(canvasId)) return
    const defs = canvas.components ?? []
    if (!defs.length) return
    for (const html of stored) if (readsKeptRevisions(html, defs)) return this.loadRevisions(canvasId)
  }

  /** Publish the view and its verification together. A write wins while the
   * worker runs. If a component it read changed, leave the frame asleep
   * for loadPages to read again against the new definitions. */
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

  /** Stored HTML read by a worker, as `wakeHtml` reads it here. `current` answers whether every component it looked
   *  at is still the one it saw. */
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

  /** Stored HTML as memory holds it: its component references written out, and instances
   *  stored written out brought up to their components (server/canvas/frames/frameRest.ts). Each frame is
   *  an operation of its own, so a page of many frames is not one work budget. A frame that
   *  cannot be rendered (over its budget, markup the engine trips on) never fails the read
   *  of its page: its references are shown as placeholders, which the next save stores as
   *  the references again. */
  wakeHtml(canvasId: string, stored: string, frameId: string, report?: WakeReport, ids?: ReadIds): string {
    const canvas = this.canvases.get(canvasId)
    return canvas ? wakeFrame(canvasId, frameId, stored, canvas.components ?? [], report, ids) : stored
  }

  /** Keep this scope resident until the returned release is called. */
  hold(canvasId: string, scope: HoldScope = 'all') {
    return this.lifecycle.hold(canvasId, scope)
  }

  /** Load the whole canvas, hold it for the length of `work`, release. */
  /** Load the whole canvas, hold it for the length of `work`, release. */
  async withCanvas<T>(canvasId: string, work: (canvas: Canvas | undefined) => Promise<T>): Promise<T> {
    const canvas = await this.load(canvasId)
    const release = this.hold(canvasId, 'all')
    try {
      return await work(canvas)
    } finally {
      release()
    }
  }

  /** Load what a write to these frames may read (`loadForFrames`), hold it
   *  for the length of `work`, release. */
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

  /** The canvas is open, with every frame's HTML in memory. */
  isLoaded(canvasId: string): boolean {
    const canvas = this.canvases.get(canvasId)
    return !!canvas && backendFor(canvas).isOpen(canvasId) && canvas.frames.every(htmlLoaded)
  }

  /** Every frame on the page has its HTML in memory. */
  isPageLoaded(canvasId: string, pageId: string): boolean {
    const canvas = this.canvases.get(canvasId)
    return !!canvas && backendFor(canvas).isOpen(canvasId) && pageFrames(canvas, pageId).every(htmlLoaded)
  }

  /** Drop the frame HTML of pages unused for `idleMs`: never one of a canvas
   *  that is held or being read, one in use (a room looking at it; an agent or
   *  a stream on the canvas) or one waiting on a frame write. A canvas left
   *  with no page in memory is closed. Returns how many pages were dropped. */
  evictIdle(idleMs: number, now = Date.now()): number {
    const evicted = this.lifecycle.evictIdlePages(idleMs, now)
    this.evictRevisions(idleMs, now)
    for (const kept of this.keptPerCanvas)
      kept.evict((canvasId, usedAt) => now - usedAt >= idleMs && !this.isBusy(canvasId))
    this.dropIdleCanvases(idleMs, now)
    return evicted
  }

  /** Drop the canvases nothing has opened for `idleMs` that nothing has open now (no
   *  page in memory, nothing loading, holding or using it, nobody in its room), with every write
   *  of theirs stored, and that no canvas still in use takes components from. A canvas kept in
   *  an actor also waits until its actor's commits are in memory and its component and token
   *  changes are sent to its actor. The next `open` reads a dropped one again. */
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

  /** The canvases that the canvases staying in memory take components from (their libraries,
   *  the canvases their linked components come from): those stay too. */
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

  /** Let a canvas go from memory, and what is kept here for it. */
  private dropCanvas(canvas: Canvas) {
    const canvasId = canvas.id
    this.canvases.delete(canvasId)
    for (const frame of canvas.frames) if (this.frameIndex.get(frame.id) === canvasId) this.frameIndex.delete(frame.id)
    this.lifecycle.forgetCanvas(canvasId)
    this.revisionsUsed.delete(canvasId)
    this.previewWanted.delete(canvasId)
    this.contentAsleep.delete(canvasId)
    /* who writes it is kept (`backendOf`), so a write after it opens again goes to the right
       place before any page is read */
    backendFor(canvas).close(canvasId)
    /* it may be what another canvas reaches into: worked out again on that one's next open */
    this.reachChanged()
    /* its style versions stay (server/canvas/frames/styleVersion.ts): renders stamped with them are kept
       (thumbnails, previews), and counters started again at zero would match a stale one */
    persist.forgetRevisionsFiled(canvasId)
  }

  /** Opening a cold canvas through the ordinary page loader may reconcile
   * every out-of-date row. A view read needs only the requested documents.
   * Return a resolver so a bounded response renders just its prefix. An
   * actor's documents are woken in order until they fill a page (`full`):
   * `reached` says whether a frame was. */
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

  /** A frame as its actor stores it, for a reader who does not open the canvas. One whose components changed while a
   *  worker read it has no HTML: its reader asks again. */
  private async standaloneCopy(row: Frame): Promise<Frame> {
    const { id, canvasId, html } = row
    const copy = withHtml(row, html)
    if (!needsWaking(html, this.getComponents(canvasId))) return copy
    const woken = await this.wakeOnWorker(canvasId, id, html)
    if (woken.current()) takeWoken(copy, html, woken)
    else unloadHtml(copy)
    return copy
  }

  /** A standalone copy of a frame with its HTML, for a render: from memory
   *  when its page is loaded, else read from where it is stored, so one
   *  thumbnail never pulls a whole page into memory. A copy, so a page
   *  dropped while the render waits for a slot cannot take the html away. */
  async renderableFrame(frameId: string): Promise<Frame | undefined> {
    const frame = this.getFrame(frameId)
    const canvas = frame && this.canvases.get(frame.canvasId)
    if (!canvas) return undefined
    if (htmlLoaded(frame)) return withHtml(frame, frame.html)
    /* its references are written out from the canvas's components, which must be in memory;
       a render opens nothing else of the canvas (its tasks: `keepPerCanvas`) */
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

  /** The renderable copy of `frame`, for a render that was handed the
   *  frame's metadata. A frame the store no longer holds renders as given
   *  when it carries its html; otherwise this rejects. */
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
      /* canvases with their components' earlier revisions in memory */
      revisions: this.revisionsUsed.size,
      byStore: this.statsByStore(),
    }
  }

  /** Postgres and actor canvases apart: how many are in memory, how many are loaded, their
   *  pages and the characters of frame HTML in memory for them. For actor canvases also how many
   *  are open (followed) and how many have their components and tokens still in the actor alone
   *  (`contentAsleep`).
   *  Walks the canvases in memory, never the database. */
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

  /** One legacy review at a time across dashboards, including the read of frame HTML.
   *  Queue IDs only so a waiting review cannot pin an evicted canvas. */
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

  /** The frame to preview a canvas by: the one worked out last time it was
   *  loaded and changed (none when '': nothing on it to show); before that (a
   *  canvas not loaded since previews were stored), the most recently edited frame. */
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

  /** Work the preview frame out again (shared/canvasPreview.ts). Telling a
   *  standalone shape from a frame takes its HTML: when a frame it needs is not
   *  in memory the preview stays as it is, unless the thumbnail just changed
   *  (`previewWanted`), when those frames are read and it is worked out then.
   *  Derived state, so it is set outside the undo record; true if it moved. */
  private refreshPreview(c: Canvas): boolean {
    if (!backendFor(c).rowsCurrent(c.id)) return false
    const pick = pickPreviewFrame(c, (frame) => (htmlLoaded(frame) ? isCanvasElement(frame) : undefined))
    if ('unknown' in pick) {
      /* a stored preview that no longer stands (its frame hidden or gone) is read for too */
      const stored = c.previewFrameId ? c.frames.find((frame) => frame.id === c.previewFrameId) : undefined
      const stale = !!c.previewFrameId && (!stored || !!stored.hidden)
      if (stale || this.previewWanted.has(c.id)) this.readForPreview(c.id, pick.unknown)
      return false
    }
    this.previewWanted.delete(c.id)
    /* '': worked out, nothing to show (every frame hidden or a standalone shape) */
    const next = pick.frameId ?? ''
    if (next === c.previewFrameId) return false
    c.previewFrameId = next
    return true
  }

  /** Read the frames a preview needs; the read works the preview out again and saves it. */
  private readForPreview(canvasId: string, frames: readonly Frame[]) {
    this.loadPages(
      canvasId,
      [],
      frames.map((frame) => frame.id),
    ).catch((error: unknown) => console.error('[store] could not read frames for a preview', canvasId, error))
  }

  /** "Set as thumbnail": the frame the canvas is previewed by from now on, or
   *  null for the automatic preview. The canvas must hold the frame. */
  setThumbnail(canvasId: string, frameId: string | null): Canvas | undefined {
    const c = this.getCanvas(canvasId)
    if (!c) return undefined
    if (frameId !== null && this.frameIndex.get(frameId) !== canvasId) return undefined
    requireBoundary('store.setThumbnail')
    this.remember(c, ['thumbnailFrameId'])
    if (frameId) c.thumbnailFrameId = frameId
    else delete c.thumbnailFrameId
    /* the dashboards show the new pick (or the default) at once, read if need be */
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
    /* new: every revision it will have is made in memory */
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

  /** A new canvas whose row is written before it is handed out (`persist.insertCanvas`), so
   *  every canvas a request can see has a row its access is read from. What requests and agents
   *  create through; `createCanvas` alone leaves the row to the queued save. When the row is not
   *  written the canvas is taken back out and the error goes to the caller. */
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

  /** Copy reusable design content into a new private canvas. Collaboration,
   * activity, tasks, external connections and the gallery listing belong to
   * the source only. `name` defaults to "<source> copy". A Community copy
   * leaves out the welcome tour and the publisher's import identities. `workspaceId`
   * files the copy in a workspace and `folderId` in one of its folders (the
   * caller checks the copier may file there). */
  async duplicateCanvas(
    id: string,
    ownerId: string,
    by: string,
    options: { name?: string; community?: boolean; workspaceId?: string; folderId?: string } = {},
  ): Promise<Canvas | undefined> {
    const source = await this.load(id)
    if (!source) return undefined
    /* the copy keeps the components' earlier revisions */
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
      /* same ids: the markers in the copied frames keep pointing at them */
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
    /* the source as it was up to here: it may change while its frames are copied */
    const { frames, stored } = await copyFrames(copying, {
      ids: frameIds,
      withoutImports: options.community,
      /* the copies share one createdAt, so each keeps its place in the stack */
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
    /* by the copier's flags, whatever the source is kept in */
    const backend = placeCanvas(canvas)
    keep()
    const copied = await persist.saveCanvasCopy(canvas, stored)
    this.canvases.set(canvas.id, canvas)
    backend.begin(canvas.id, copied)
    this.lifecycle.touchPages(
      canvas.id,
      canvasPages(canvas).map((page) => page.id),
    )
    /* written whole, revisions and all (persist.saveCanvasCopy) */
    this.revisionsUsed.set(canvas.id, now)
    this.lifecycle.useCanvas(canvas.id, now)
    for (const frame of frames) this.frameIndex.set(frame.id, canvas.id)
    return canvas
  }

  /** Copy a page and every frame on it (same names, geometry and html under
   * fresh ids) into a new page right after the source, named "<source> copy"
   * (numbered when that name is taken). Copies of one canvas run one after
   * another so two at once cannot pick the same name or overshoot the page
   * limit; memory changes only once the copy is durable, as with
   * duplicateCanvas. Rejects with PageLimitError when the canvas is full. */
  duplicatePage(canvasId: string, pageId: string, by: string): Promise<PageCopy | undefined> {
    return this.queuePageCopy(canvasId, () => this.copyPage(canvasId, pageId, by))
  }

  /** Run a page copy of the canvas once the copy before it has settled, whichever host makes
   *  it (this store, or the canvas's actor: server/canvas/actor/actorHostCommands.ts). */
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

  /** What copying a page would make, from the canvas as it stands (no frame's HTML is read):
   *  undefined when the canvas or the page is gone. Throws PageLimitError on a full canvas and
   *  GuideLimitError when the page's guides would not fit. `copied`: the frames to copy, for a caller
   *  that has them already. */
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
    /* the copy's guides count against the canvas like any other */
    if ((canvas.guides?.length ?? 0) + guides.length > MAX_GUIDES) throw new GuideLimitError()
    return { source, page, frameIds, guides }
  }

  /** The page copy made by this store: for a canvas the server writes. `duplicatePage` queues
   *  it; the canvas write entry's local host calls it inside its own queue. */
  async copyPage(canvasId: string, pageId: string, by: string): Promise<PageCopy | undefined> {
    const canvas = await this.loadPages(canvasId, [pageId])
    if (!canvas) return undefined
    const copying = await this.copySources(canvas, () => pageFrames(canvas, pageId))
    const plan = this.planPageCopy(canvasId, pageId, copying.frames)
    if (!plan) return undefined
    const { source, page, frameIds, guides } = plan
    const now = Date.now()
    /* a canvas on an actor has its pages copied there (server/canvas/actor/actorHostCommands.ts) */
    requireFeeder(canvasId, 'store.copyPage')
    /* links within the page follow the copy; links to other pages stay */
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
    /* the canvas as it is now, changed or not while its frames were copied: this write comes after
       those changes'. By id: a canvas with no page list saved makes its default page anew on every read */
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
    /* a page save may have landed during the write */
    const live = this.slotCopiedPage(canvas, source, page, guides)
    canvas.frames.push(...frames)
    canvas.frames.sort(byStack)
    for (const frame of frames) this.frameIndex.set(frame.id, canvasId)
    canvas.updatedAt = Math.max(canvas.updatedAt, now)
    /* always: a commit made during the copy stores the page list before it, after the copy's own
       write (server/db/writes/commitQueue.ts) */
    this.saveCanvasLater(canvas)
    return { source, page, pages: live, frames, guides }
  }

  /** The frames of a loaded canvas `select` names, ready to copy (server/canvas/frames/frameCopies.ts). */
  private copySources(canvas: Canvas, select: () => readonly Frame[]) {
    const { isStored } = backendFor(canvas)
    return copySources(canvas.id, select, isStored, () => this.getComponents(canvas.id))
  }

  /** Put a copied page into the list as it is now: after its source wherever that is (or
   *  last, if the source is gone), under a name the live list does not use. Guides placed
   *  since the copy was planned stay alongside; the copy keeps only as many of its own as the
   *  limit still has room for (`guides` is cut to those). Answers the list. */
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

  /** canvas-actors: the page of a copy whose frames the canvas's actor copied
   *  (server/canvas/actor/actorHost.ts), or of a page with no frames to copy: the page and its guides join
   *  the canvas, journaled like any page-list write, and the row is saved with it. The frames
   *  come from the actor's commit. Undefined when the canvas is gone or already has the page. */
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

  /** Replace the page list. Returns the saved pages (flow starts kept) and
   *  the guides that went with deleted pages, so peers can drop them;
   *  undefined when the canvas is gone. */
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
    /* a page-list save renames, reorders, adds or deletes pages — it never
       moves a flow start or recolors a page, which only setFlowStart and
       setPageBackground change */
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
    /* a deleted page takes its guides with it */
    const kept = (guide: CanvasGuide) => merged.some((page) => page.id === guide.pageId)
    const dropped = (canvas.guides ?? []).filter((guide) => !kept(guide))
    if (dropped.length) canvas.guides = canvas.guides!.filter(kept)
    canvas.updatedAt = Date.now()
    this.saveCanvasLater(canvas)
    return { pages: merged, dropped }
  }

  /** Set (frameId) or clear (null) the frame a page's prototype starts on. */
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

  /** Set (a `#rrggbb`) or clear (null) a page's own canvas color. */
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

  /** Add a ruler guide, or move one that exists. Undefined when the canvas
   *  is gone; throws GuideLimitError on a canvas already holding the most. */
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

  /** Replace the canvas's print color map (shared/printColors.ts); undefined when the canvas is gone. */
  setPrintColors(canvasId: string, colors: PrintColor[]): PrintColor[] | undefined {
    const canvas = this.canvases.get(canvasId)
    if (!canvas) return undefined
    requireBoundary('store.setPrintColors')
    this.remember(canvas, ['printColors'])
    canvas.printColors = colors.length ? colors : undefined
    this.saveCanvasLater(canvas)
    return colors
  }

  /** Remove a ruler guide; false when there was no such guide. */
  deleteGuide(canvasId: string, guideId: string): boolean {
    const canvas = this.getCanvas(canvasId)
    if (!canvas?.guides?.some((g) => g.id === guideId)) return false
    requireBoundary('store.deleteGuide')
    this.remember(canvas, ['guides'])
    canvas.guides = canvas.guides.filter((g) => g.id !== guideId)
    this.saveCanvasLater(canvas)
    return true
  }

  /** The canvas, from memory. Undefined when it does not exist; a canvas that is not in memory
   *  throws `CanvasNotLoadedError` unless it is known to have no row: its entry point did not
   *  `open` it. */
  getCanvas(id: string): Canvas | undefined {
    const canvas = this.canvases.get(id)
    if (canvas || this.lifecycle.isAbsent(id)) return canvas
    throw new CanvasNotLoadedError(id)
  }

  /** The canvas if it is in memory, else undefined, never throwing: for a reader that only
   *  prefers the in-memory copy to its row (a list read from Postgres). */
  canvasIfLoaded(id: string): Canvas | undefined {
    return this.canvases.get(id)
  }

  /** Remove a canvas and its frames from memory + database. One not in memory is noted
   *  as having no row, so a read of it already in flight is not taken in (`readIn`). */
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
    /* a lookup of it from now on answers "none" */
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

  /* Who may open a canvas (its owner, share link, workspace, folder and invites) is stored before
     memory changes, and the change answers only once it is: see `storeAccess`. */

  /** Take ownership of a pre-auth (unowned) canvas. No-op if already owned. */
  async claimCanvas(id: string, userId: string): Promise<Canvas | undefined> {
    const c = this.getCanvas(id)
    if (!c || c.ownerId) return undefined
    requireBoundary('store.claimCanvas')
    /* one claim wins: the row is given its owner only while it has none */
    if (!(await accessWrite(persist.claimCanvasRow(id, userId)))) return undefined
    revokeActorAccess(id)
    if (this.canvases.get(id) !== c) return undefined
    c.ownerId = userId
    this.accessChanged(c, true)
    return c
  }

  /** Owner-set link policy ('none' is the default and stored as unset).
   *  Deliberately does not bump updatedAt — a privacy toggle is not a
   *  design edit. */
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

  /* ---- workspaces ---- */

  /** File a canvas in a workspace, or take it back to its owner's personal
   *  space (undefined); `closeSharing` also takes its share link and gallery
   *  listing away, in the same write. Access checks are the caller's; like the
   *  privacy toggles this is not a design edit, so updatedAt stays put. */
  async setWorkspace(id: string, workspaceId: string | undefined, closeSharing = false): Promise<Canvas | undefined> {
    const c = this.getCanvas(id)
    if (!c) return undefined
    requireBoundary('store.setWorkspace')
    /* folders are a workspace's own: a move lands on the top level */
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
    /* its workspace's libraries are no longer the ones it reaches; a library's reach others */
    this.reachChanged()
    this.accessChanged(c, true)
    return c
  }

  /** A workspace stopped sharing beyond the team, and its canvases (these) are private in the
   *  database already, share link and gallery listing (server/workspaces/workspaces.ts): the copies this server
   *  holds still shared or listed follow the rows, so it is not undone with the operation. Returns
   *  the ones it changed. */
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

  /** A canvas whose share link and gallery listing are closed in the database: memory follows. */
  private closeSharing(c: Canvas) {
    delete c.linkAccess
    this.unlist(c)
  }

  /** File a canvas in a folder of its workspace, or (undefined) on its top
   *  level. Access checks are the caller's; not a design edit. */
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

  /** A workspace is gone, and these canvases of it are personal again in the database already
   *  (server/workspaces/workspaces.ts): the copies this server holds follow the rows. */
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

  /* ---- community gallery ---- */

  /** List (or re-describe) a canvas in the gallery, or take it out (null). The gallery lists from
   *  the rows, so the listing is stored before memory changes, as an access change is
   *  (`persist.writeCanvasListing` through `accessWrite`: AccessNotSaved when Postgres did not take
   *  it, and nothing changes); memory then follows the row. Keeps the original publish date on
   *  edits so "newest" stays honest. Not a design edit, so updatedAt is left alone. */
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

  /** A gallery copy went out — the trending signal. */
  recordCommunityCopy(id: string) {
    const c = this.getCanvas(id)
    if (!c) return
    requireBoundary('store.recordCommunityCopy')
    this.remember(c, ['copyCount'])
    c.copyCount = (c.copyCount ?? 0) + 1
    this.saveCanvasLater(c)
  }

  /** Invite a user to collaborate, at `role`. Idempotent; the owner is never
   *  listed. An invite already there keeps its role: setMemberRole changes it. */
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

  /** Change what an invited member may do; false when they are not invited. */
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

  /** An invite deleted in the database already: the copy this server holds follows the row.
   *  False when it holds no such invite. */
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

  /** Add or replace by id; the database hears at the commit. Definitions are replaced,
   *  never changed in place, so the one this replaced is what an undo puts back. */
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
    /* linked to another canvas, which reading this one now reaches into */
    if (def.source && def.source.canvasId !== replaced?.source?.canvasId) this.reachChanged(canvasId)
    /* its stylesheet is part of every render of a frame using it, and so is its markup: a
       frame stores a reference to it, not the markup (server/canvas/frames/styleVersion.ts, frameRest.ts) */
    if (replaced?.css !== def.css || replaced.head.join('\n') !== def.head.join('\n') || !rendersSame(replaced, def))
      bumpStyle(canvasId, componentDependency(def.id))
    recordUndo(() => {
      /* saved again since by someone else: theirs stands */
      const now = c.components?.indexOf(def) ?? -1
      if (now === -1) return
      if (replaced) c.components![now] = replaced
      else c.components!.splice(now, 1)
    })
    /* a definition replaced again before the commit was never the stored one */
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

  /** Upsert a design doc by name. New docs without a position are auto-placed
   *  as a card to the left of the frames, stacked downward. */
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

  /** Patch card position / display title; content and history stay untouched. */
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

  /** Upsert tokens by name: a new one lands at the end of its canvas's
   *  order, an existing one keeps its place unless the patch moves it. */
  setTokens(
    canvasId: string,
    inputs: (Pick<DesignToken, 'name' | 'type' | 'value'> & {
      themes?: Record<string, string>
      description?: string
      order?: number
    })[],
    by: string,
  ): DesignToken[] | undefined {
    const c = this.getCanvas(canvasId)
    if (!c) return undefined
    requireBoundary('store.setTokens')
    requireFeeder(canvasId, 'store.setTokens')
    /* renders naming one of these are stale (server/canvas/frames/styleVersion.ts) */
    for (const input of inputs) bumpStyle(canvasId, tokenDependency(input.name))
    this.remember(c, ['tokens', 'updatedAt'])
    const tokens = (c.tokens ??= [])
    const now = Date.now()
    const written = upsertTokens(tokens, inputs, by, now)
    for (const token of written) this.storeToken(c, token.name)
    c.updatedAt = now
    this.saveCanvasLater(c)
    return written
  }

  /** Rename a token in place: its order and description ride along. */
  renameToken(canvasId: string, name: string, newName: string, by: string): DesignToken | undefined {
    const c = this.getCanvas(canvasId)
    const token = c?.tokens?.find((t) => t.name === name)
    if (!c || !token) return undefined
    requireBoundary('store.renameToken')
    requireFeeder(canvasId, 'store.renameToken')
    bumpStyle(canvasId, tokenDependency(name))
    bumpStyle(canvasId, tokenDependency(newName))
    /* the whole list, as setTokens keeps it: an undo of a later setTokens in the same
       transaction puts back a copy of the list, which an undo of this token alone would miss */
    this.remember(c, ['tokens', 'updatedAt'])
    token.name = newName
    token.updatedAt = Date.now()
    token.updatedBy = by
    this.storeToken(c, name)
    this.storeToken(c, newName)
    c.updatedAt = token.updatedAt
    this.saveCanvasLater(c)
    return token
  }

  getTokenThemes(canvasId: string): string[] {
    return this.getCanvas(canvasId)?.tokenThemes ?? []
  }

  /** Replace the theme list; tokens drop the values of themes that left. */
  setTokenThemes(canvasId: string, themes: string[], by: string): string[] | undefined {
    const c = this.getCanvas(canvasId)
    if (!c) return undefined
    requireBoundary('store.setTokenThemes')
    requireFeeder(canvasId, 'store.setTokenThemes')
    bumpStyle(canvasId, THEMES_DEPENDENCY)
    this.remember(c, ['tokens', 'tokenThemes', 'updatedAt'])
    c.tokenThemes = themes.length ? [...themes] : undefined
    const now = Date.now()
    for (const token of keepThemes(c.tokens ?? [], themes, by, now)) this.storeToken(c, token.name)
    c.updatedAt = now
    this.saveCanvasLater(c)
    return themes
  }

  /** Rename a theme: the list entry and every token's value under it. */
  renameTokenTheme(canvasId: string, from: string, to: string, by: string): boolean {
    const c = this.getCanvas(canvasId)
    if (!c || !c.tokenThemes?.includes(from)) return false
    requireBoundary('store.renameTokenTheme')
    requireFeeder(canvasId, 'store.renameTokenTheme')
    bumpStyle(canvasId, THEMES_DEPENDENCY)
    this.remember(c, ['tokens', 'tokenThemes', 'updatedAt'])
    c.tokenThemes = c.tokenThemes.map((theme) => (theme === from ? to : theme))
    const now = Date.now()
    for (const token of moveTheme(c.tokens ?? [], from, to, by, now)) this.storeToken(c, token.name)
    c.updatedAt = now
    this.saveCanvasLater(c)
    return true
  }

  deleteToken(canvasId: string, name: string): boolean {
    const c = this.getCanvas(canvasId)
    const idx = c?.tokens?.findIndex((t) => t.name === name) ?? -1
    if (!c || idx === -1) return false
    requireBoundary('store.deleteToken')
    requireFeeder(canvasId, 'store.deleteToken')
    bumpStyle(canvasId, tokenDependency(name))
    this.remember(c, ['tokens', 'updatedAt'])
    c.tokens!.splice(idx, 1)
    c.updatedAt = Date.now()
    this.storeToken(c, name)
    this.saveCanvasLater(c)
    return true
  }

  /** canvas-actors: an actor canvas's tokens and themes as its actor committed them, taken
   *  whole: the feeder only (server/canvas/actor/actorHost.ts). Renders naming a token that changed, came or
   *  went are stale (server/canvas/frames/styleVersion.ts); the rows follow at the commit, as for any write. */
  adoptTokens(canvasId: string, tokens: readonly DesignToken[], themes: readonly string[]): boolean {
    const c = this.getCanvas(canvasId)
    if (!c) return false
    requireBoundary('store.adoptTokens')
    requireFeeder(canvasId, 'store.adoptTokens')
    const held = new Map((c.tokens ?? []).map((token) => [token.name, token]))
    const next = new Map(tokens.map((token) => [token.name, token]))
    const changed = [...next.values()].filter((token) => JSON.stringify(held.get(token.name)) !== JSON.stringify(token))
    const removed = [...held.keys()].filter((name) => !next.has(name))
    const themesChanged = JSON.stringify(c.tokenThemes ?? []) !== JSON.stringify(themes)
    if (!changed.length && !removed.length && !themesChanged) return false
    for (const token of changed) bumpStyle(canvasId, tokenDependency(token.name))
    for (const name of removed) bumpStyle(canvasId, tokenDependency(name))
    if (themesChanged) bumpStyle(canvasId, THEMES_DEPENDENCY)
    this.remember(c, ['tokens', 'tokenThemes', 'updatedAt'])
    c.tokens = [...tokens]
      .map((token) => ({ ...token }))
      .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name))
    c.tokenThemes = themes.length ? [...themes] : undefined
    for (const name of [...removed, ...changed.map((token) => token.name)]) this.storeToken(c, name)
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
    input: {
      /** the id to make it under; a fresh one by default */
      id?: string
      name: string
      pageId?: string
      x?: number
      y?: number
      width?: number
      height?: number
      html?: string
      demo?: boolean
      hidden?: boolean
      locked?: boolean
      /** where it stacks (undo brings a deleted frame back to its place);
       *  in front of everything on the page when unset */
      z?: number
      rotation?: number
    },
    by: string,
  ): Frame | undefined {
    const c = this.getCanvas(canvasId)
    if (!c) return undefined
    /* an id given is never one a frame has already: nothing is overwritten */
    if (input.id !== undefined && this.frameIndex.has(input.id)) return undefined
    const pageId = input.pageId ?? canvasPages(c)[0]!.id
    if (!canvasPages(c).some((page) => page.id === pageId)) return undefined
    const now = Date.now()
    const { x, y, z } = placeNewFrame(input, pageFrames(c, pageId), now)
    const frame: Frame = {
      id: input.id ?? nanoid(10),
      canvasId,
      pageId,
      name: input.name,
      x,
      y,
      width: input.width ?? 640,
      height: input.height ?? 480,
      html: input.html ?? '',
      createdAt: now,
      updatedAt: now,
      updatedBy: by,
      z,
    }
    if (input.demo) frame.demo = true
    if (input.hidden) frame.hidden = true
    if (input.locked) frame.locked = true
    if (input.rotation) frame.rotation = input.rotation
    requireBoundary('store.createFrame')
    requireFeeder(canvasId, 'store.createFrame')
    c.frames.push(frame)
    c.frames.sort(byStack)
    this.frameIndex.set(frame.id, canvasId)
    recordUndo(() => {
      const at = c.frames.indexOf(frame)
      if (at !== -1) c.frames.splice(at, 1)
      if (this.frameIndex.get(frame.id) === canvasId) this.frameIndex.delete(frame.id)
    })
    this.touchCanvas(c, now)
    this.saveFrameLater(frame, true)
    this.saveCanvasLater(c)
    return frame
  }

  /** canvas-actors: a frame its canvas's actor made, taken into memory as the actor committed
   *  it (place, stack, stamps and all): the feeder of an actor canvas only
   *  (server/canvas/actor/actorHost.ts). Its row (no HTML) is kept like any other. */
  adoptFrame(canvasId: string, made: Frame): Frame | undefined {
    const c = this.getCanvas(canvasId)
    if (!c || this.frameIndex.has(made.id)) return undefined
    requireBoundary('store.adoptFrame')
    requireFeeder(canvasId, 'store.adoptFrame')
    const frame: Frame = { ...made, canvasId }
    c.frames.push(frame)
    c.frames.sort(byStack)
    this.frameIndex.set(frame.id, canvasId)
    recordUndo(() => {
      const at = c.frames.indexOf(frame)
      if (at !== -1) c.frames.splice(at, 1)
      if (this.frameIndex.get(frame.id) === canvasId) this.frameIndex.delete(frame.id)
    })
    this.touchCanvas(c, frame.updatedAt)
    this.saveFrameLater(frame, true)
    this.saveCanvasLater(c)
    return frame
  }

  updateFrame(
    frameId: string,
    patch: Partial<
      Pick<
        Frame,
        | 'name'
        | 'pageId'
        | 'x'
        | 'y'
        | 'width'
        | 'height'
        | 'html'
        | 'hidden'
        | 'locked'
        | 'z'
        | 'rotation'
        | 'approval'
      >
    >,
    by: string,
    opts: {
      /** the html change only marks elements up (a `data-doop-id` stamp):
       *  nothing a reviewer signed off on moved, so sign-off stands */
      annotation?: boolean
      /** Take the committed stamp. A server property edit also stored the complete row, which no undo takes back. */
      adopted?: { updatedAt: number; stored?: boolean }
      /** The HTML says what it said (server/canvas/frames/contentVersion.ts): a commit that left it alone, an id for a text someone
       *  opens. Without it, a commit whose patch names no HTML (it is not in memory) counts as having changed it. */
      sameContent?: boolean
      /** who is writing, as they know their own writes (`authorOf`, server/canvas/frames/contentVersion.ts) */
      author?: string
    } = {},
  ): Frame | undefined {
    const frame = this.getFrame(frameId)
    if (!frame) return undefined
    if (
      patch.pageId !== undefined &&
      !canvasPages(this.canvases.get(frame.canvasId)!).some((p) => p.id === patch.pageId)
    )
      return undefined
    const designChanged = !opts.annotation && isDesignChange(patch, frame)
    const c = this.canvases.get(frame.canvasId)!
    requireBoundary('store.updateFrame')
    checkPropertyCommit(frame.canvasId)
    requireFeeder(frame.canvasId, 'store.updateFrame')
    const content = contentOf(frame)
    /* a frame moved to another page lands in front there, as Figma does */
    if (patch.pageId !== undefined && patch.pageId !== frame.pageId && patch.z === undefined)
      patch = { ...patch, z: pageMoveZ(pageFrames(c, patch.pageId), frame.z) }
    const takeBack = rememberFields(frame, [...Object.keys(patch), 'approval', 'updatedAt', 'updatedBy'])
    if (patch.html !== undefined) forgetView(frame)
    Object.assign(frame, patch)
    if (patch.z !== undefined) c.frames.sort(byStack)
    // All writers (including streams, sync and restores) invalidate sign-off.
    if (designChanged && frame.approval) frame.approval = approvalAfterDesignChange(frame.approval)
    // Also serves as the optimistic-save version, including writes in the same millisecond.
    // An annotation moves the version a step and leaves the author: nobody edited the design.
    frame.updatedAt = opts.adopted
      ? nextVersion(opts.adopted.updatedAt, frame.updatedAt)
      : opts.annotation
        ? annotationVersion(content.last)
        : nextVersion(Date.now(), content.last)
    if (!opts.annotation) frame.updatedBy = by
    const contentChanged = !opts.sameContent && (patch.html !== undefined || !!opts.adopted)
    noteContent(frame, content, contentChanged ? { writer: by, author: opts.author } : undefined)
    const { updatedAt: stamp, rendered } = frame
    if (!opts.adopted?.stored)
      recordUndo(({ yielded, repair }) => {
        if (this.getFrame(frame.id) !== frame) return
        /* by someone else, while this one awaited: the room heard of this change with theirs */
        const writtenSince = frame.updatedAt !== stamp || frame.rendered !== rendered
        const shown = contentOf(frame)
        if (patch.html !== undefined) forgetView(frame)
        takeBack()
        if (patch.z !== undefined) c.frames.sort(byStack)
        if (writtenSince) frame.updatedAt = nextVersion(Date.now(), shown.last)
        noteUndone(frame, shown, content, stamp)
        /* a write already on its debounce may have stored this frame while the operation
           awaited: the row goes back to what the frame is again, once every undo has run,
           and only if the frame is still there (one this transaction created is not) */
        if (!yielded || !htmlLoaded(frame)) return
        repair(`frame:${frame.id}`, () => {
          if (this.getFrame(frame.id) !== frame) return
          persist.saveFrame(frame)
          if (!writtenSince) return
          const actor = resolveActor({ name: frame.updatedBy, kind: 'user' })
          broadcast(frame.canvasId, { type: 'frame:updated', frame, actor })
        })
      })
    /* an annotation changed nothing anyone sees: the canvas is no more recent for it */
    if (!opts.annotation) this.touchCanvas(c, stamp)
    if (!opts.adopted?.stored) this.saveFrameLater(frame) // debounced: streaming appends land as one write per burst
    this.saveCanvasLater(c)
    return frame
  }

  /** A loaded frame rendered again from the source it has: a component it uses changed its
   *  markup, and what the frame stores (a reference to that component) did not. Memory
   *  only: no row is written and `updatedAt` stays, since nothing a save could conflict
   *  with moved. `rendered` moves instead, so a browser can tell this rendering from an
   *  older one of the same version (src/lib/store.ts `upsertFrame`), and a cached image of
   *  the older one is retired (server/canvas/frames/styleVersion.ts). */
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
    /* it lined up the rendering this one replaces, from definitions that have changed */
    keepFrameMap(frame, undefined)
    frame.rendered = mark
    recordUndo(() => {
      /* written or rendered again since, dropped from memory, or gone: that state stands */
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

/** Give the frame the HTML a worker read for it (`wakeOnWorker`). */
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

/** A copy is previewed by the copy of the frame its source was. */
function copiedPreview(source: Canvas, frameIds: ReadonlyMap<string, string>): Partial<Canvas> {
  const thumbnail = source.thumbnailFrameId && frameIds.get(source.thumbnailFrameId)
  const preview = source.previewFrameId ? frameIds.get(source.previewFrameId) : source.previewFrameId
  return {
    ...(thumbnail ? { thumbnailFrameId: thumbnail } : {}),
    ...(preview !== undefined ? { previewFrameId: preview } : {}),
  }
}
