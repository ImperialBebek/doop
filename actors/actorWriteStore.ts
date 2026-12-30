import { HostFault, MAX_COMPONENT_HISTORY, markRenderRev, type ComponentDef } from '../shared/components.ts'
import { usedComponentIds } from '../shared/frameCompose.ts'
import type { FrameWriteStore } from '../shared/framePipeline.ts'
import { needsWaking, readStored, type StoredRead } from '../shared/frameWake.ts'
import { ParseBudgetError, type ParseBudget, type ParseLimits } from '../shared/parseBudget.ts'
import { storedFrame, writeComponent, type SqlDatabase } from './actor-db/rows.ts'
import { ActorDefinitions } from './actorDefinitions.ts'
import { DOOP_ATTR } from '../shared/doopAttrs.ts'

export interface WriteSettings {
  /** component stylesheets are not stored in frames (the server's `DOOP_LEAN_FRAME_STORAGE`) */
  leanFrames: boolean
  /** Store instances as references. */
  compactFrames: boolean
}

export interface WriteStoreOptions {
  definitions?: ActorDefinitions
  budget?: ParseBudget
  /** Inspected frames share a separate budget so a large main cannot exhaust the write's own budget. */
  otherLimits?: ParseLimits
}

/** Never derive a write from a placeholder returned after a render failure. */
export class UnrenderableFrameError extends Error {
  readonly frameId: string

  constructor(frameId: string, why: string) {
    super(`frame ${frameId} cannot be rendered whole (${why}), so nothing can be derived from it`)
    this.frameId = frameId

    this.name = 'UnrenderableFrameError'
  }
}

export class OtherFrameBudgetError extends Error {
  readonly frameId: string

  constructor(frameId: string, cause: ParseBudgetError) {
    super(
      `frame ${frameId}, which this write had to look into for a component's main, could not be read: ${cause.message}`,
      {
        cause,
      },
    )
    this.frameId = frameId

    this.name = 'OtherFrameBudgetError'
  }
}

export interface WriteMark {
  definitions: ComponentDef[]
  saved: ComponentDef[]
  written: Set<string>
}

/** What came of reading a frame for the write, kept for the write: the frame, with the
 *  components it was rendered from (every one of them where a reference in it found
 *  nothing, since any definition saved could be the one), or the refusal it ended in. */
type Outcome = { read: StoredRead; from: ReadonlySet<string> | 'any' } | { refused: unknown }

const quiet = () => {}

/**
 * Replace definitions in a private list until commit. Mutating cached objects would leak rolled-back changes to
 * later commands. The caller owns the transaction covering both definitions and frames.
 */
export class ActorWriteStore implements FrameWriteStore {
  readonly saved: ComponentDef[] = []
  private readonly held: ActorDefinitions
  private readonly definitions: ComponentDef[]
  private readonly began: number
  private readonly apart: (<T>(work: () => T) => T) | undefined
  private readonly written = new Set<string>()
  private readonly stored = new Map<string, { html: string; updatedAt: number } | undefined>()
  private readonly outcomes = new Map<string, Outcome>()

  protected readonly db: SqlDatabase
  readonly canvasId: string
  private readonly settings: WriteSettings

  constructor(
    db: SqlDatabase,
    canvasId: string,
    settings: WriteSettings,
    { definitions = new ActorDefinitions(db), budget, otherLimits }: WriteStoreOptions = {},
  ) {
    this.db = db
    this.canvasId = canvasId
    this.settings = settings

    this.held = definitions
    this.definitions = definitions.read()
    this.began = definitions.revision()
    this.apart = budget?.separate(otherLimits)
  }

  get leanFrames(): boolean {
    return this.settings.leanFrames
  }

  get compactFrames(): boolean {
    return this.settings.compactFrames
  }

  components(): readonly ComponentDef[] {
    return this.definitions
  }

  /**
   * A main marker always contains its component ID. A missing ID safely rules it out. A match still requires
   * rendering, on the shared inspection budget.
   */
  frameHoldsMain(frameId: string, componentId: string): boolean {
    const stored = this.storedFrame(frameId)
    if (!stored || !stored.html.includes(componentId)) return false
    const read = this.once(`looked into ${frameId}`, () => this.other(frameId, stored))
    return read.html.includes(`${DOOP_ATTR.component}="${componentId}"`)
  }

  /** Require a complete render before deriving a write from this frame. */
  frameHtml(frameId: string): string | undefined {
    const read = this.own(frameId)
    if (!read) return undefined
    if (read.failure !== undefined) throw new UnrenderableFrameError(frameId, read.failure)
    if (read.lost) throw new UnrenderableFrameError(frameId, `${read.lost} of its component references are lost`)
    return read.html
  }

  /** Inspection tolerates placeholders, but budget exhaustion still aborts the command. */
  readHtml(frameId: string): string | undefined {
    return this.own(frameId)?.html
  }

  saveComponent(def: ComponentDef): void {
    const defs = this.definitions
    const at = defs.findIndex((candidate) => candidate.id === def.id)
    const replaced = at === -1 ? undefined : defs[at]
    markRenderRev(def, replaced)
    if (at === -1) defs.push(def)
    else defs[at] = def
    const listed = this.saved.findIndex((candidate) => candidate.id === def.id)
    if (listed !== -1) this.saved.splice(listed, 1)
    this.saved.push(def)
    /* Invalidate renders that depended on the replaced definition. */
    for (const [key, outcome] of this.outcomes) {
      const stands = 'read' in outcome && outcome.from !== 'any' && !outcome.from.has(def.id)
      if (!stands) this.outcomes.delete(key)
    }

    const { history, ...definition } = def
    /* the earlier states this save adds: the one before it had the rest, and they are kept */
    const had = new Set(replaced?.history.map((snapshot) => snapshot.rev))
    const added = history.filter((snapshot) => !had.has(snapshot.rev))
    writeComponent(
      this.db,
      { id: def.id, rev: def.rev, updatedAt: def.updatedAt, def: definition },
      added.map((snapshot) => ({ componentId: def.id, rev: snapshot.rev, snapshot: { ...snapshot } })),
      added.length ? { keep: MAX_COMPONENT_HISTORY } : {},
    )
    this.written.add(def.id)
  }

  /**
   * Invalidate explicitly after commit. Two saves can share both a timestamp and a revision. Rollback leaves the
   * cache valid.
   */
  committed(): void {
    for (const id of this.written) this.held.forget(id)
  }

  protected lookInto(frameId: string): string | undefined {
    const stored = this.storedFrame(frameId)
    if (!stored) return undefined
    return this.once(`looked into ${frameId}`, () => this.other(frameId, stored)).html
  }

  protected mark(): WriteMark {
    return { definitions: [...this.definitions], saved: [...this.saved], written: new Set(this.written) }
  }

  /** Restore the rows first, then discard reads that may depend on rolled-back definitions. */
  protected rewind(mark: WriteMark): void {
    this.definitions.splice(0, this.definitions.length, ...mark.definitions)
    this.saved.splice(0, this.saved.length, ...mark.saved)
    this.written.clear()
    for (const id of mark.written) this.written.add(id)
    this.stored.clear()
    this.outcomes.clear()
  }

  protected forgetFrame(frameId: string): void {
    this.stored.delete(frameId)
    this.outcomes.delete(`own ${frameId}`)
    this.outcomes.delete(`looked into ${frameId}`)
  }

  private own(frameId: string): StoredRead | undefined {
    const stored = this.storedFrame(frameId)
    if (!stored) return undefined
    return this.once(`own ${frameId}`, () => this.render(frameId, stored.html, true))
  }

  /** Reuse a previous render only while the frame and its dependencies are unchanged. */
  private other(frameId: string, stored: { html: string; updatedAt: number }): StoredRead {
    /* a frame with nothing to render is its stored text: nothing to work out, or to keep */
    if (!needsWaking(stored.html, this.definitions)) return { html: stored.html }
    /* until this write saves a definition, it renders from the ones the actor holds */
    const shared = this.saved.length === 0
    const before = shared ? this.held.renderedFrame(frameId, stored.updatedAt) : undefined
    if (before) return before
    let read: StoredRead
    try {
      const render = () => this.render(frameId, stored.html, 'budget')
      read = this.apart ? this.apart(render) : render()
    } catch (error) {
      if (error instanceof ParseBudgetError) throw new OtherFrameBudgetError(frameId, error)
      throw error
    }
    /* kept whole, with what the read said of it; a read that failed is not kept */
    if (shared) this.held.keepRenderedFrame(frameId, stored.updatedAt, read, this.began)
    return read
  }

  /** `strict`: everything a reader would be shown in place of the frame refuses the write
   *  (the write's own frame), or the parse budget alone does (a frame it looks into). */
  private render(frameId: string, stored: string, strict: true | 'budget'): StoredRead {
    return readStored(stored, this.definitions, `canvas ${this.canvasId} frame ${frameId}`, {
      notify: quiet,
      strict,
    })
  }

  private once(key: string, read: () => StoredRead): StoredRead {
    const kept = this.outcomes.get(key)
    if (kept) {
      if ('refused' in kept) throw kept.refused
      return kept.read
    }
    try {
      const fresh = read()
      const from = fresh.html.includes(DOOP_ATTR.lostUse) ? 'any' : usedComponentIds(fresh.html)
      this.outcomes.set(key, { read: fresh, from })
      return fresh
    } catch (error) {
      if (!(error instanceof HostFault)) this.outcomes.set(key, { refused: error })
      throw error
    }
  }

  private storedFrame(frameId: string): { html: string; updatedAt: number } | undefined {
    if (!this.stored.has(frameId)) this.stored.set(frameId, storedFrame(this.db, frameId))
    return this.stored.get(frameId)
  }
}
