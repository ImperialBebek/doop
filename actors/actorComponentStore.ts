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
 * A canvas actor's SQLite as the component commands of the canvas write entry read and write
 * it (shared/componentCommands.ts): the definitions and frames as the frame commands keep them
 * (actors/actorCommandStore.ts), every frame a command writes written as a frame command writes
 * one (`applyWrite`, `create-frame`), so the pipeline, sign-off and versions are those of any
 * write. Made for one command and thrown away; it opens no transaction, whoever runs the
 * command does.
 *
 * What only the server does is answered here as data or left out: the room, activity and the
 * propagation queue are not the actor's (a frame here is rendered from the definitions when it
 * is read, so a changed main writes no other frame); which components the server would queue
 * is kept (`queued`), so the command answers what the server's does. The Components page a
 * command makes is the server's to keep (pages are its): the page is added to this command's
 * list and answered (`addedPages`).
 *
 * A name the canvas does not have is one its workspace library may publish, which only the
 * server can resolve: unless the command says it has resolved those (`libraryChecked`) or
 * attaches what they resolve to (`library`), each such name is kept (`needs`) and whoever runs
 * the command refuses it, as nothing it wrote can stand (.context/plans/actor-owns-writes.md,
 * section 4; actors/actorCommandStore.ts `missingComponent`). What a command takes up is linked
 * as the server links it, and the library tokens it names are created in the same transaction
 * (`announceAdopted`, `carryLibraryTokens`): the ones its frame writes took up once the command
 * has run (`carryPending`), as the server carries them once such a write lands.
 *
 * `unit` undoes a part of a command and goes on (one entry of `create-components` refused):
 * the rows that part wrote are put back from what they were before it first wrote them, and so
 * is what this store keeps, without a savepoint (the command's transaction is the actor's one
 * unit).
 */
export class ActorComponentStore extends ActorCommandStore implements ComponentCommandStore {
  /** the frames this command wrote, each as it last left them (its documents as memory would
   *  hold them and as they would be stored, where it wrote them) */
  readonly wroteFrames = new Map<string, WrittenFrame>()
  /** pages the command would add (a Components page), by id */
  readonly addedPages: string[] = []
  /** every definition the command took up from a library, and the library tokens it created */
  readonly adopted: ComponentDef[] = []
  readonly carried: string[] = []
  /** the components whose frames the server would queue to follow them */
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
    /* minted only where the command brought none, shaped as the server mints them (nanoid) */
    this.ids = idSource(command.ids, {
      component: () => `c${randomId(9, 'abcdefghijklmnopqrstuvwxyz0123456789')}`,
      frame: () => randomId(10, FRAME_ID_ALPHABET),
    })
  }

  readonly by: string
  /** the command came from an agent: its templates and override markup are held to their
   *  `<doop-use>` tags (shared/writeRefusal.ts) */
  readonly agent: boolean

  /* ---- the canvas ---- */

  override pages(): readonly string[] {
    return [...super.pages(), ...this.addedPages]
  }

  frameIds(): readonly string[] {
    return this.stackedFrameIds()
  }

  /**
   * Where a component is used, as the server's index counts it (the instance markers of the frames
   * as memory holds them), read from the text each frame is stored in: an instance written out
   * carries its marker there, a reference names the component. A frame is rendered only where its
   * text cannot say: it holds a component that nests this one (its instances are then in the
   * rendered form alone), or a reference to this one that renders nothing (a hollow definition).
   */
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

  /* ---- the workspace library ---- */

  protected override tookUp(defs: readonly ComponentDef[]): void {
    const length = this.adoptedInWrites.length
    this.change(() => this.adoptedInWrites.splice(length))
    super.tookUp(defs)
    this.noteAdopted(defs)
  }

  /** Taken up on request (an import, a pull): the tokens they name come now, as the server's do. */
  announceAdopted(defs: readonly ComponentDef[]): void {
    if (!defs.length) return
    this.noteAdopted(defs)
    this.carryLibraryTokens(defs)
  }

  /** The tokens are created, and the frames their restyle rewrites written, as part of this
   *  command: a part undone puts those rows back (`before`), and a restyled frame is one the
   *  command wrote (`wroteFrames`), as it last left it. */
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

  /** The tokens of what the command's frame writes took up, carried once it has run. */
  carryPending(): void {
    const pending = this.adoptedInWrites.splice(0)
    this.carryLibraryTokens(pending)
  }

  private noteAdopted(defs: readonly ComponentDef[]) {
    const length = this.adopted.length
    this.change(() => this.adopted.splice(length))
    this.adopted.push(...defs)
  }

  /* ---- writes ---- */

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

  /** The frame's row as stored: references and all, nothing rendered. */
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

  /** Each frame's row written again at rest from the frame as it is held, its fields as they
   *  are: a deleted component's instances are then stored written out (shared/frameRest.ts). */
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

  /* ---- a part undone ---- */

  unit<T>(work: () => T): T {
    const undo: Undo = { mark: this.mark(), snapshots: new Map(), changes: [] }
    this.undo.push(undo)
    try {
      const result = work()
      this.undo.pop()
      /* the part around this one undoes what this one did, should it be undone */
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

  /** Nothing to keep apart: the command is one transaction, committed whole or not at all. */
  checkpoint(): undefined {}

  optional<T>(work: () => T): T | undefined {
    try {
      return work()
    } catch (error) {
      if (!(error instanceof ParseBudgetError)) throw error
      return undefined
    }
  }

  /* ---- what the server tells besides ---- */

  /** As the server's queue is asked: the definitions that are not deleted, when the canvas has
   *  a frame besides the one the change came from. */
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

  /** The server's switch to defer propagation is its own; a canvas actor's frames follow a
   *  changed component whenever they are read. */
  readonly deferPropagation = false

  broadcast(): void {}

  /** A line for the activity feed: answered by a committed run (actors/actorRuns.ts), which the
   *  server files; taken back with the part of the command it was said in. */
  log(line: string): void {
    noteActivity(this.db, line)
    this.change(() => unsayActivity(this.db))
  }

  /* ---- what this store keeps ---- */

  /** A frame write's outcome: the frame as it left it, with what it had to say and the
   *  components it changed queued as the server's write queues them. */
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

  /** A change to what this store keeps, undone with the part it was made in. */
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

/** A frame a command wrote: its fields, and the HTML as memory would hold it and as it would
 *  be stored, where it wrote the HTML. */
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
