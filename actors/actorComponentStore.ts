import { ActorUsage } from './actorUsage.ts'
import { isApproved } from '../shared/frameStatuses.ts'
import {
  idSource,
  instanceCounts,
  type CommandIds,
  type ComponentCommandStore,
  type ComponentUsage,
  type IdSource,
} from '../shared/componentCommands.ts'
import { isDeleted, type ComponentDef, type ComponentIssue } from '../shared/components.ts'
import { FRAME_ID_ALPHABET, randomId } from '../shared/elementId.ts'
import {
  applyWrite,
  refusesUnclosed,
  runFrameCommand,
  type FrameCommandOutcome,
  type NewFrameFields,
  type WrittenHtml,
} from '../shared/frameCommands.ts'
import type { FrameFields } from '../shared/frameFields.ts'
import { restingHtml } from '../shared/frameRest.ts'
import { ParseBudgetError } from '../shared/parseBudget.ts'
import type { Frame } from '../shared/types.ts'
import {
  restoreRows,
  snapshotRows,
  storedFrame,
  updateFrameRow,
  frameRowOf,
  type RowsSnapshot,
  type SqlDatabase,
} from './actor-db/rows.ts'
import { ActorCommandStore, type CommandSettings, type LibraryFields } from './actorCommandStore.ts'
import { carryLibraryTokensIn } from './actorLibraryTokens.ts'
import { noteActivity, unsayActivity } from './actorRuns.ts'
import type { WriteMark, WriteStoreOptions } from './actorWriteStore.ts'

/**
 * One store per command. A refused batch entry must undo both its SQLite rows and its in-memory changes without
 * rolling back successful siblings.
 */
export class ActorComponentStore extends ActorCommandStore implements ComponentCommandStore {
  readonly wroteFrames = new Map<string, WrittenFrame>()
  readonly addedPages: string[] = []
  readonly adopted: ComponentDef[] = []
  readonly carried: string[] = []
  readonly queued = new Set<string>()
  private readonly frameIssues = new Map<string, ComponentIssue[]>()
  /** the frames `usage` had to render, since their text alone could not say */
  readonly renderedForUsage: string[] = []
  readonly ids: IdSource
  private readonly undo: Undo[] = []
  private readonly uses: ActorUsage
  private readonly touched = new Set<string>()

  protected override forgetFrame(id: string) {
    super.forgetFrame(id)
    this.touched.add(id)
  }

  readonly now: () => number

  constructor(
    db: SqlDatabase,
    canvasId: string,
    settings: CommandSettings,
    command: { by: string; ids?: CommandIds; agent?: boolean } & LibraryFields,
    options: WriteStoreOptions & { usage?: ActorUsage } = {},
    now: () => number = Date.now,
  ) {
    super(db, canvasId, settings, options, command, now)
    this.uses = options.usage ?? new ActorUsage()
    this.now = now

    this.by = command.by
    this.agent = command.agent === true
    this.ids = idSource(command.ids, {
      component: () => `c${randomId(9, 'abcdefghijklmnopqrstuvwxyz0123456789')}`,
      frame: () => randomId(10, FRAME_ID_ALPHABET),
    })
  }

  readonly by: string
  /** the command came from an agent: its templates and override markup are held to their
   *  `<doop-use>` tags (shared/writeRefusal.ts) */
  readonly agent: boolean

  override pages(): readonly string[] {
    return [...super.pages(), ...this.addedPages]
  }

  frameIds(): readonly string[] {
    return this.stackedFrameIds()
  }

  /** Stored markers can miss nested instances or overcount empty definitions. Render when the count is ambiguous. */
  usage(componentId: string): ComponentUsage {
    const usage: ComponentUsage = { instances: 0, frames: [] }
    const ids = this.frameIds()
    const counts = this.uses.counts(ids, this.components(), componentId, this.touched, (id) => this.storedText(id))
    for (const id of ids) {
      let instances = counts.get(id)
      if (instances === null) {
        this.renderedForUsage.push(id)
        instances = instanceCounts(this.lookInto(id) ?? '').get(componentId) ?? 0
      }
      if (!instances) continue
      const fields = this.frame(id)
      if (!fields) continue
      usage.instances += instances
      usage.frames.push({
        id,
        name: fields.name,
        instances,
        approved: isApproved(fields.approval),
      })
    }
    return usage
  }

  protected override tookUp(defs: readonly ComponentDef[]): void {
    const length = this.adoptedInWrites.length
    this.change(() => this.adoptedInWrites.splice(length))
    super.tookUp(defs)
    this.noteAdopted(defs)
  }

  /** Explicit imports carry their tokens immediately. */
  announceAdopted(defs: readonly ComponentDef[]): void {
    if (!defs.length) return
    this.noteAdopted(defs)
    this.carryLibraryTokens(defs)
  }

  /** Include token restyles in the same rollback scope as the imported definitions. */
  carryLibraryTokens(defs: readonly ComponentDef[]): void {
    const { created, restyled } = carryLibraryTokensIn(
      this.db,
      this.canvasId,
      this.commandSettings,
      this.by,
      this.writeOptions,
      this.supplies().tokens,
      defs,
      this.library,
      this.now,
      (kind, id) => this.before(kind, id),
    )
    for (const { frame, html, stored } of restyled) {
      this.forgetFrame(frame.id)
      this.keep({ frame, ...(html === undefined ? {} : { html }), ...(stored === undefined ? {} : { stored }) })
    }
    if (!created.length) return
    this.forgetSupplies()
    const length = this.carried.length
    this.change(() => this.carried.splice(length))
    this.carried.push(...created)
  }

  carryPending(): void {
    const pending = this.adoptedInWrites.splice(0)
    this.carryLibraryTokens(pending)
  }

  private noteAdopted(defs: readonly ComponentDef[]) {
    const length = this.adopted.length
    this.change(() => this.adopted.splice(length))
    this.adopted.push(...defs)
  }

  override saveComponent(def: ComponentDef): void {
    this.before('component', def.id)
    super.saveComponent(def)
  }

  override insertFrame(frame: FrameFields, html: WrittenHtml): void {
    this.before('frame', frame.id)
    super.insertFrame(frame, html)
  }

  override updateFrame(frame: FrameFields, html?: WrittenHtml): void {
    this.before('frame', frame.id)
    super.updateFrame(frame, html)
  }

  writeFrame(frameId: string, patch: { html?: string; name?: string }): Frame | undefined {
    const { by, agent } = this
    const before = this.frame(frameId)
    if (!before) return undefined
    const refuseUnclosed = patch.html !== undefined && refusesUnclosed(this, { frameId, by, agent }, this.now())
    return this.wrote(frameId, applyWrite(this, before, patch, by, this.now, { refuseUnclosed }))
  }

  createFrame(frameId: string, input: NewFrameFields): Frame | undefined {
    const { by, agent } = this
    return this.wrote(frameId, runFrameCommand(this, { type: 'create-frame', frameId, input, by, agent }, this.now))
  }

  storedText(frameId: string): string | undefined {
    return storedFrame(this.db, frameId)?.html
  }

  componentsPage(): string {
    const known = this.commandSettings.componentsPage ?? this.addedPages[0]
    if (known) return known
    const id = this.ids.page ?? `page-${this.now().toString(36)}`
    this.change(() => this.addedPages.pop())
    this.addedPages.push(id)
    return id
  }

  issuesOf(frameId: string): readonly ComponentIssue[] {
    return this.frameIssues.get(frameId) ?? []
  }

  issue(frameId: string, issue: ComponentIssue): void {
    this.setIssues(frameId, [...this.issuesOf(frameId), issue])
  }

  /** Persist deleted instances as expanded markup to freeze them. */
  storeAgain(frameIds: readonly string[]): void {
    for (const frameId of frameIds) {
      const fields = this.frame(frameId)
      const html = fields && this.readHtml(frameId)
      if (!fields || html === undefined) continue
      const stored = this.compactFrames ? restingHtml(html, this.components()) : html
      this.before('frame', frameId)
      updateFrameRow(this.db, { ...frameRowOf(fields), html: stored })
      this.forgetFrame(frameId)
      this.keep({ frame: fields, html, stored })
    }
  }

  newComponentId(): string {
    return this.ids.component()
  }

  unit<T>(work: () => T): T {
    const undo: Undo = { mark: this.mark(), snapshots: new Map(), changes: [] }
    this.undo.push(undo)
    try {
      const result = work()
      this.undo.pop()
      /* A parent rollback must also undo successful nested work. */
      const outer = this.undo.at(-1)
      if (outer) {
        for (const [key, snapshot] of undo.snapshots) if (!outer.snapshots.has(key)) outer.snapshots.set(key, snapshot)
        outer.changes.push(...undo.changes)
      }
      return result
    } catch (error) {
      this.undo.pop()
      for (const snapshot of undo.snapshots.values()) restoreRows(this.db, snapshot)
      for (const change of undo.changes.reverse()) change()
      this.rewind(undo.mark)
      throw error
    }
  }

  /** Only the outer transaction commits on the actor. */
  checkpoint(): undefined {}

  optional<T>(work: () => T): T | undefined {
    try {
      return work()
    } catch (error) {
      if (!(error instanceof ParseBudgetError)) throw error
      return undefined
    }
  }

  /** Report what the server would queue so both hosts return the same result. */
  queuePropagation(changed: readonly ComponentDef[], origin?: string): void {
    if (!this.frameIds().some((id) => id !== origin)) return
    for (const def of changed) {
      if (isDeleted(def) || this.queued.has(def.id)) continue
      this.change(() => this.queued.delete(def.id))
      this.queued.add(def.id)
    }
  }

  propagationPending(componentId: string): boolean {
    return this.queued.has(componentId)
  }

  /** Actor frames pick up changes on read. */
  readonly deferPropagation = false

  broadcast(): void {}

  /** A rolled-back batch entry must also retract its activity. */
  log(line: string): void {
    noteActivity(this.db, line)
    this.change(() => unsayActivity(this.db))
  }

  private wrote(frameId: string, outcome: FrameCommandOutcome): Frame | undefined {
    if (!outcome.ok) return undefined
    const { html = this.readHtml(frameId) ?? '', ...fields } = outcome.frame
    if (outcome.stored !== null) {
      this.setIssues(frameId, [...outcome.issues])
      this.keep({ frame: fields, html, stored: outcome.stored })
    } else this.keep({ ...this.wroteFrames.get(frameId), frame: fields })
    if (outcome.changed.length) this.queuePropagation(outcome.changed, frameId)
    return { ...fields, html }
  }

  private keep(entry: WrittenFrame) {
    const id = entry.frame.id
    const previous = this.wroteFrames.get(id)
    this.change(() => (previous ? this.wroteFrames.set(id, previous) : this.wroteFrames.delete(id)))
    this.wroteFrames.set(id, entry)
  }

  private setIssues(frameId: string, issues: ComponentIssue[]) {
    const previous = this.frameIssues.get(frameId)
    this.change(() => (previous ? this.frameIssues.set(frameId, previous) : this.frameIssues.delete(frameId)))
    this.frameIssues.set(frameId, issues)
  }

  private change(undo: () => unknown) {
    this.undo.at(-1)?.changes.push(undo)
  }

  /** The rows of a component or a frame, kept before the part being run first writes them. */
  private before(kind: RowsSnapshot['kind'], id: string) {
    const undo = this.undo.at(-1)
    const key = `${kind}:${id}`
    if (undo && !undo.snapshots.has(key)) undo.snapshots.set(key, snapshotRows(this.db, kind, id))
  }
}

export interface WrittenFrame {
  frame: FrameFields
  html?: string
  stored?: string
}

interface Undo {
  mark: WriteMark
  snapshots: Map<string, RowsSnapshot>
  changes: (() => unknown)[]
}
