import { referenceChange, type ReferenceChange } from '../shared/componentPropertyCommand.ts'
import type { ConversionBackup, MaintenanceResult } from '../shared/componentMaintenanceTypes.ts'
import { checkConversion, validBackup } from '../shared/componentMaintenance.ts'
import { commitActorPropertyEdit } from './actorPropertyEdit.ts'
import { WriteRefusedError } from '../shared/writeRefusal.ts'
import { and, desc, eq, inArray, sql } from 'drizzle-orm'
import { Actor, Compute, Emittable, Ephemeral, Persisted, type ActorContext, type ActorSocketOf } from 'durable-actors'
import { drizzle, migrate, type DurableActorsDatabase } from 'durable-actors/drizzle'
import migrations from './actor-db/migrations/migrations.js'
import * as schema from './actor-db/schema.js'
import { setEngineParsers } from '../shared/componentEngine.ts'
import { withIdStream } from '../shared/elementId.ts'
import type { ComponentDef } from '../shared/components.ts'
import { RENDERED_ANSWER_CHARS, logWake, readStored, type WakeNotify } from '../shared/frameWake.ts'
import { runFrameCommand, type FrameCommandOutcome } from '../shared/frameCommands.ts'
import {
  isFrameMetaCommand,
  refusalOf,
  runFrameMetaCommand,
  type FrameMetaOutcome,
} from '../shared/frameMetaCommands.ts'
import { approvalAfterDesignChange, nextVersion, normalizeFrameFields } from '../shared/frameFields.ts'
import { restingHtml } from '../shared/frameRest.ts'
import { ACTOR_EDIT_FIELDS, onlyFields } from '../shared/actorEdits.ts'
import { normalizeRotation } from '../shared/frameRotation.ts'
import { parseBudget, parseLimits, type ParseLimits } from '../shared/parseBudget.ts'
import {
  STATEMENT_ROWS,
  FRAME_FIELDS,
  chunks,
  designTokenTexts,
  frameRowOf,
  insertFrameRow,
  writeCanvasSetting,
  writeComponent,
  writeFrameDigest,
  writeRevisions,
  writeTokenRow,
  type FrameDigestRow,
  type SqlDatabase,
} from './actor-db/rows.ts'
import { ActorDefinitions } from './actorDefinitions.ts'
import { ActorCommandStore, checkCommandSettings, checkDryRun } from './actorCommandStore.ts'
import { ActorUsage } from './actorUsage.ts'
import { VIEWS_ANSWER_CHARS, viewReader } from './actorViews.ts'
import type { WriteStoreOptions } from './actorWriteStore.ts'
import {
  asLibraryFields,
  dryComponentRun,
  isDryComponentCommand,
  dryTokenRun,
  isDryLibraryCommand,
  isDryTokenCommand,
  needsAnswer,
} from './actorDryRuns.ts'
import { frameViewLimit } from '../shared/frameViews.ts'
import { baseDigest, isStreamCommand, runStreamCommand, type StreamCommandOutcome } from '../shared/streamCommands.ts'
import { ActorStreamStore } from './actorStreamStore.ts'
import type { LibraryFields } from './actorCommandStore.ts'
import { carryLibraryTokensIn } from './actorLibraryTokens.ts'
import { slimRun, withRunEffects, type Versioning } from './actorRuns.ts'

/**
 * The frames of one canvas whose owner has the canvas-actors feature flag
 * (server/canvas/actor/actorFrames.ts), and their only writer: every write of the canvas's frames,
 * components and tokens is a command the actor runs and commits here (`run`; a browser's
 * edit, `editAsCommand`). The Doop server stays the hub: it keeps the canvas in memory as
 * the actor commits it, and owns pages, history and activity. Browsers on the canvas send
 * their frame edits straight here.
 *
 * It also keeps what the frames are rendered from: the canvas's components, their
 * earlier revisions and its design tokens (`content`). A frame here holds its component
 * instances as references, so a frame and the definitions it refers to are written in one
 * transaction. It reads them in one place: `renderedFrames`, which
 * answers frames with their references written out, by the engine the server reads
 * them with (shared/componentEngine.ts, shared/frameWake.ts).
 */
/* Awake for 60 s after its last call: an agent writes every 20 to 45 s, and each wake is
   a cold start (0.6-1.6 s against 0.1-0.2 s warm on a 22 MB canvas), so a shorter wait makes most agent writes cold.
   1024 MiB: a token rename rewrites every frame
   and grows with the canvas, past 512 MiB at about 70 MB of frames */
@Compute({ idleTimeoutMs: 60_000, memoryMiB: 1024 })
export class CanvasActor extends Actor<
  SocketMetadata,
  FrameCommand,
  FramesIndex | FramesRead | ViewsRead | EditError | EditAnswer
> {
  @Persisted private revision = 0
  @Persisted private accessRevision = 0
  @Ephemeral private orm: Orm
  @Persisted @Emittable committed: FramesEvent | null = null
  /* the canvas's definitions as the engine reads them, kept while the actor is awake
     (actors/actorDefinitions.ts); a write of a component drops that one */
  @Ephemeral private definitions: ActorDefinitions
  @Ephemeral private usage = new ActorUsage()
  /* a frame rendered for an answer it then did not fit, kept for the call that asks for it
     next, so it is not rendered twice; any write of a frame or a component drops it */
  @Ephemeral private overflow: Rendered | null = null
  /* What a browser's edit is run with (`configure`): the server's settings as it last sent them.
     None until a server sends them; an actor stored before this field wakes with none. */
  @Persisted private editSettings: HeldEditSettings | null = null
  /* the seed whose parts the actor holds while it is filled (`seed`); none once it is done */
  @Persisted private seeding: string | null = null

  constructor(context: ActorContext) {
    super(context)
    migrate(this.db, migrations)
    this.orm = drizzle(this.db, { schema })
    this.definitions = new ActorDefinitions(this.db)
  }

  override async onConnect(socket: ActorSocketOf<CanvasActor>) {
    if (socket.metadata.accessVersion !== this.accessRevision) return socket.reject(4003, 'Access changed')
    socket.send(await this.index())
  }

  override async onMessage(socket: ActorSocketOf<CanvasActor>, command: FrameCommand) {
    if (socket.metadata.accessVersion !== this.accessRevision) return socket.close(4003, 'Access changed')
    if (command.type === 'index') return socket.send(await this.index())
    /* a browser reading frames (step 7a): any socket may, a read-only one included */
    if (command.type === 'read') return socket.send(await this.readForSocket(command))
    if (command.type === 'views') return this.answerViews(socket, command)
    /* a browser's edit is run as a command (.context/plans/actor-owns-writes.md, step 5b) */
    return socket.send(await this.runBrowserEdit(socket.metadata, command))
  }

  /** Which frames the canvas holds, at which version and how large, without
   *  their HTML: small at any canvas size. The reader then fetches the HTML in
   *  bounded batches (`frames`), since one answer carrying every frame whole
   *  stopped coming back once a canvas held tens of megabytes. How large is the
   *  stored HTML's size in bytes (`octet_length`), which SQLite takes from the
   *  row's header without loading the HTML: `length()` reads every frame whole
   *  to count its characters, most of a second on the largest canvases. A size in
   *  bytes is never below the length in characters (UTF-8 against UTF-16), so a
   *  read sized by it stays within its bound. */
  async index(): Promise<FramesIndex> {
    const rows = await this.orm
      .select({ id: frames.id, updatedAt: frames.updatedAt, htmlLength: sql<number>`octet_length(${frames.html})` })
      .from(frames)
      .orderBy(sql`rowid`)
    return { type: 'frames-index', revision: this.revision, frames: rows }
  }

  /** For a room opening without documents. Only rows that differ from the server
   * copy need a read. Do not select the HTML column, even for a missing row. */
  async frameMetadata(ids: string[]): Promise<Omit<ActorFrame, 'html'>[]> {
    const found = new Map<string, Omit<ActorFrame, 'html'>>()
    for (const group of chunks(ids, STATEMENT_ROWS)) {
      const rows = await this.orm.select(FRAME_FIELDS).from(frames).where(inArray(frames.id, group))
      for (const row of rows) found.set(row.id, normalizeFrameFields(row))
    }
    return ids.flatMap((id) => found.get(id) ?? [])
  }

  /** The durable stream index survives a server restart. Check its
   * revision against the loaded documents before claiming full coverage. */
  async frameStreams(ids: string[]): Promise<{ revision: number; streaming: string[] }> {
    if (ids.length > MAX_SOCKET_READ_IDS) throw new Error('Invalid frame ids')
    const streaming: string[] = []
    for (const some of chunks(ids, INDEX_ROWS)) {
      const open = await this.orm
        .select({ frameId: streams.frameId })
        .from(streams)
        .where(inArray(streams.frameId, some))
      streaming.push(...open.map((row) => row.frameId))
    }
    return { revision: this.revision, streaming }
  }

  /** These frames whole, in the order asked; a frame that is gone is left out. */
  async frames(ids: string[]): Promise<ActorFrame[]> {
    if (!ids.length) return []
    const rows = await this.orm.select().from(frames).where(inArray(frames.id, ids))
    const byId = new Map(rows.map((row) => [row.id, toFrame(row)]))
    return ids.flatMap((id) => byId.get(id) ?? [])
  }

  /**
   * These frames rendered: every component reference written out from the definitions
   * kept here, and instances stored written out brought up to their component's current
   * markup. The same HTML the server makes of the same stored frame and definitions when
   * it reads a page (`store.wakeHtml`): a reference that cannot be rendered stays in the
   * frame as a visible placeholder, never dropped. In the order asked, each id once; a
   * frame that is gone is left out. Nothing is written: a frame brought up to date is
   * stored as it was.
   *
   * An answer is bounded by what it carries, not by what is stored (a frame of references
   * is several times larger written out): at most `RENDERED_ANSWER_CHARS` of HTML, counted
   * as the answer's strings are (UTF-16 units), and always the first frame asked for,
   * however large. The frames that did not fit come back in `remaining`, in order, to ask
   * for again. Rows are read a small step at a time until the answer is full, a step sized
   * by the stored HTML's size in bytes (`octet_length`, as `index` gives it: an estimate
   * at or above its length), so little is read that is then not answered; a frame that is rendered
   * and then does not fit is kept for the call that asks for it next.
   *
   * A frame is rendered per turn of the event loop, and on a parse budget of its own (the
   * server's defaults, or `options`: shared/parseBudget.ts), so a read is never one long
   * synchronous stretch here. No other call runs meanwhile (calls to an actor run one at a
   * time, and this is not marked to interleave); should the actor's revision move between
   * turns all the same, the read stops there, keeps nothing, and hands the rest back in
   * `remaining`. A frame that cannot be rendered in full (it throws, or needs more than its
   * budget) does not fail the call: it is answered as the server reads such a frame, its
   * references as placeholders, and named in `failed`.
   *
   * A reference to a component this actor does not hold is a placeholder too, and whether
   * that is a component that is gone or an actor without its copy of the canvas's
   * components, only the caller can tell: `lost` names the frames answered with such
   * placeholders, and `components` says how many definitions they were rendered from.
   */
  async renderedFrames(ids: string[], options: RenderOptions = {}): Promise<RenderedFrames> {
    const limits = parseLimits(options)
    const revision = this.revision
    const defs = this.definitions.read()
    const answer: RenderedFrames = {
      revision,
      components: defs.length,
      frames: [],
      remaining: [],
      failed: [],
      lost: [],
    }
    const held = await this.frameSizes(ids)
    const present = [...new Set(ids)].filter((id) => held.has(id))
    /* the frame a call before this rendered and could not fit, when this one asks for it
       (one the parse budget stopped is not kept, and any other render is the same on any
       budget); every write drops it, and its version is checked all the same */
    let ready = this.overflow && held.has(this.overflow.frame.id) ? this.overflow : null
    if (ready && held.get(ready.frame.id)?.updatedAt !== ready.frame.updatedAt) ready = this.overflow = null
    const sizeOf = (id: string) => (ready?.frame.id === id ? ready.frame.html.length : (held.get(id)?.length ?? 0))
    let chars = 0
    let at = 0
    reading: while (at < present.length) {
      /* the next step: the frames after the last one answered, a few hundred thousand
         characters of them as stored, never a frame that is already too large to fit */
      const step: string[] = []
      let stepChars = 0
      for (const id of present.slice(at)) {
        const size = sizeOf(id)
        const full = answer.frames.length + step.length > 0 && chars + stepChars + size > RENDERED_ANSWER_CHARS
        if (full || (step.length && stepChars + size > READ_STEP_CHARS)) break
        step.push(id)
        stepChars += size
      }
      if (!step.length) break
      const stored = await this.storedFrames(step.filter((id) => id !== ready?.frame.id))
      for (const id of step) {
        if (at) {
          await nextTurn()
          /* nothing can have run in that turn; were it to, what was read is not what is held */
          if (this.revision !== revision) {
            this.overflow = null
            break reading
          }
        }
        const frame = stored.get(id)
        const rendered = ready?.frame.id === id ? ready : frame && render(frame, defs, limits)
        if (rendered) {
          if (answer.frames.length && chars + rendered.frame.html.length > RENDERED_ANSWER_CHARS) {
            /* kept for the call that asks for it next, unless the parse budget stopped it:
               a call with more room renders that one. Any other failure is the frame's and
               the definitions', the same every time until one of them is written */
            this.overflow = rendered.overBudget ? null : rendered
            break reading
          }
          if (rendered === ready) this.overflow = null
          answer.frames.push(rendered.frame)
          if (rendered.failure !== undefined) answer.failed.push({ id, message: rendered.failure })
          if (rendered.lost) answer.lost.push(id)
          chars += rendered.frame.html.length
        }
        at++
      }
    }
    answer.remaining = present.slice(at)
    return answer
  }

  /**
   * A dry run of one of the canvas write entry's commands (server/canvas/canvasWrites.ts): what it
   * would commit here, worked out over this actor's own SQLite and then undone. The command
   * runs in a transaction that is rolled back, so nothing is written, and the definitions
   * held here are as they were (the write replaced them in a list of its own). No part of the
   * app calls it: tests read what a command answers here without committing it (`run`
   * commits the same code).
   *
   * The frame HTML commands run as shared/frameCommands.ts runs them, over
   * actors/actorCommandStore.ts: the write pipeline, escaped markup repaired, what the canvas
   * supplies (the tokens and themes kept here, the library fonts in `settings`) and lean
   * storage's stripping, the frame's fields and sign-off as the server's store writes them.
   * The design token commands run as shared/tokenCommands.ts runs them, over
   * actors/actorTokenStore.ts: the tokens and themes kept here, and every frame a rename or a
   * change of what the canvas supplies restyles (in this one call, on its parse budget).
   * The commands beyond a frame's HTML (its metadata, stack, sign-off, deletion, a version
   * restored, element ids stamped) run as shared/frameMetaCommands.ts runs them, over
   * actors/actorCommandStore.ts, and answer the frames they would write (`DryRunFramesAnswer`).
   * The component commands (components made, changed, deleted and restored, instances placed
   * and changed) run as shared/componentCommands.ts runs
   * them, over actors/actorComponentStore.ts, and answer what the server's entry answers of them,
   * the definitions they would save and the frames they would write
   * (`DryRunComponentsAnswer`). A changed main writes no other frame here: frames are rendered
   * from the definitions when read.
   * The stream commands (a chunk appended, an idle stream settled or closed) run as
   * shared/streamCommands.ts runs them, over actors/actorStreamStore.ts: the stream is kept in
   * its row beside the frame (`streams`), and a command may carry the stream as the server
   * holds it (`stream`), which is kept in place of the row first (`DryRunStreamAnswer`).
   * The library commands (`DryRunLibraryCommand`) run as shared/libraryCommands.ts runs
   * them, over actors/actorComponentStore.ts, with what they read of other canvases attached by
   * the server (server/canvas/components/libraryAttachment.ts).
   *
   * A command whose writes name a component the canvas does not have is refused (`needs`),
   * unless it says its sender resolved what the workspace libraries publish (`libraryChecked`:
   * the name is unknown) or attaches what they resolve to (`library`): the server resolves, the
   * actor applies (.context/plans/actor-owns-writes.md, section 4). Applied, the publication and
   * what it is built from are taken up in this transaction as the server takes them up, and
   * the library tokens they name created (`library` in the answer). The whole command is one
   * piece of work on one parse budget, and the frames it looks into for a component's main
   * share a second budget of the same limits: one that needs more is refused by rejecting
   * the call. A command refused for anything else is answered (`refusal`). What it answers is
   * bounded: the documents and definitions themselves only while they fit an answer
   * (`tooLarge` otherwise), their sizes always.
   */
  async dryRun(command: DryRunCommand, settings: DryRunSettings): Promise<DryRunAnswer> {
    const checked = validDryRun(command, settings)
    let answer: DryRunAnswer | undefined
    try {
      await this.db.transaction(async () => {
        answer = answerCommand(
          this.db,
          this.id,
          this.revision,
          checked,
          settings,
          this.definitions,
          this.usage.at(this.revision),
        )
        throw new DryRun()
      })
    } catch (error) {
      if (!(error instanceof DryRun)) throw error
    }
    if (!answer) throw new Error('The command was not run')
    return answer
  }

  /**
   * One of the canvas write entry's commands run for real (.context/plans/actor-owns-writes.md,
   * step 5): the very code `dryRun` runs, committed.
   *
   * One command, one transaction. An answer that is not `ok` (a refusal of the command's own,
   * or `needs`: names a workspace library may publish, which the server resolves and sends the
   * command again with attached) commits nothing; neither does a call that rejects (the parse
   * budget, a frame it cannot render whole, the storage). An `ok` answer commits everything the
   * command wrote (frames, definitions and their revisions, tokens and themes, a stream's row);
   * once its request id is kept the revision moves on, and every socket hears a small
   * `committed-write` event (the revision, the request id, each frame's version and whether its
   * HTML changed, the frames whose design changed, the activity lines; never a document).
   *
   * `requestId` names the command: a repeat of a committed one (its answer lost on the way) is
   * answered `repeated`, as it was the first time but without its documents (the HTML, the
   * definitions, the HTML replaced: a repeat reads its frames with `renderedFrames`), and not
   * run again while the id is kept (`write_requests`, which keeps only that slim answer so the
   * window of ids stays wide); the same id
   * with another command or other settings is refused (`request`). An answer that committed
   * nothing is not kept: a repeat runs again, as it would write nothing either.
   *
   * Beside the answer, what the server files from it (`RunEffects`, actors/actorRuns.ts): the
   * frames the command created, changed or deleted, each with its fields before and after and,
   * where a version is filed (a write of the HTML; for a stream only its close), the stored HTML
   * it replaced while one answer has room for it with everything else (by length only past
   * that); the frames whose design changed, whose sign-off the server withdraws in Postgres; and
   * the activity lines the command's own code said. The server files them best effort
   * (Decisions): nothing of them is kept here.
   */
  async run(command: DryRunCommand, settings: DryRunSettings, options: RunOptions): Promise<RunResult> {
    const requestId = validRequestId(options?.requestId)
    if (requestId === undefined) throw new Error('A command needs a request id')
    const commandHash = hashOf(`run:${canonicalJson([command, settings])}`)
    /* only a committed answer is ever kept under a request id */
    const repeat = await this.remembered<Extract<RunResult, { committed: true }>>(requestId)
    if (repeat && repeat.writesHash !== commandHash) return { revision: this.revision, refused: { kind: 'request' } }
    if (repeat) return { ...repeat.answer, repeated: true }
    const checked = validDryRun(command, settings)
    const next = this.revision + 1
    let result: RunResult | undefined
    try {
      await this.db.transaction(async () => {
        const ran = withRunEffects(
          this.db,
          versioningOf(checked),
          () =>
            answerCommand(this.db, this.id, next, checked, settings, this.definitions, this.usage.at(this.revision)),
          /* a stream's base at rest, as a frame write stores (shared/framePipeline.ts) */
          (html) => (settings.compactFrames ? restingHtml(html, this.definitions.read()) : html),
        )
        if (!ran.answer.ok) {
          result = { revision: this.revision, answer: { ...ran.answer, revision: this.revision }, committed: false }
          throw new DryRun()
        }
        result = { revision: next, answer: ran.answer, committed: true, effects: ran.effects }
        /* in the same transaction: an id is kept exactly when its command landed */
        await this.remember(requestId, commandHash, slimRun(result))
      })
    } catch (error) {
      if (!(error instanceof DryRun)) throw error
    }
    if (!result) throw new Error('The command was not run')
    if ('committed' in result && result.committed) {
      /* landed and kept: only now does the revision move, and the followers hear of it */
      this.revision = next
      this.committed = committedEvent(next, { kind: 'command', requestId }, result.effects)
      this.usage.committed(this.committed)
      /* what the command wrote is read again when next asked for (rolled back, it wrote
         nothing: the definitions held are as they were, as after a dry run) */
      this.overflow = null
      this.definitions.forgetAll()
      this.definitions.forgetFrames()
    }
    return result
  }

  /** Which of these frames are held, at which version, and about how long their stored HTML
   *  is: its size in bytes, read without loading it (`octet_length`, as in `index`). */
  private async frameSizes(ids: string[]): Promise<Map<string, { updatedAt: number; length: number }>> {
    const held = new Map<string, { updatedAt: number; length: number }>()
    for (const some of chunks(ids, INDEX_ROWS)) {
      const rows = await this.orm
        .select({ id: frames.id, updatedAt: frames.updatedAt, length: sql<number>`octet_length(${frames.html})` })
        .from(frames)
        .where(inArray(frames.id, some))
      for (const row of rows) held.set(row.id, { updatedAt: row.updatedAt, length: row.length })
    }
    return held
  }

  /** These frames as stored, a bounded few rows a statement. The caller has sized what it asks for. */
  private async storedFrames(ids: string[]): Promise<Map<string, ActorFrame>> {
    const stored = new Map<string, ActorFrame>()
    for (const some of chunks(ids, STATEMENT_ROWS)) {
      const rows = await this.orm.select().from(frames).where(inArray(frames.id, some))
      for (const row of rows) stored.set(row.id, toFrame(row))
    }
    return stored
  }

  /** The first of these frames as stored, about `VIEWS_ANSWER_CHARS` of them or one larger frame; `later` where one
   *  is held and left for the next read. */
  private async firstFrames(ids: string[]): Promise<Map<string, ActorFrame | 'later'>> {
    const sizes = await this.frameSizes(ids)
    let bytes = 0
    const held = ids.filter((id) => sizes.has(id))
    const first = held.filter((id, at) => (bytes += sizes.get(id)!.length) <= VIEWS_ANSWER_CHARS || at === 0)
    const stored = await this.storedFrames(first)
    return new Map(held.map((id) => [id, stored.get(id) ?? 'later']))
  }

  /**
   * A browser's read of frames on its socket (.context/plans/actor-owns-writes.md, step 7a): the
   * frames as `renderedFrames` answers them (each one's source with its instances written out,
   * the form the room sends a browser that composes), at most one bounded answer, the rest named
   * in `remaining` to ask for again. `streaming` names the frames among them with a stream open,
   * whose HTML is a partial document the browser heals before it shows it; `failed` and `lost`
   * name the frames answered with placeholders, which the browser does not show. A read that fails is
   * answered with its `error`, so the browser asks again rather than waits.
   */
  private async readForSocket(command: Extract<FrameCommand, { type: 'read' }>): Promise<FramesRead> {
    const readId = typeof command.readId === 'string' ? command.readId.slice(0, 200) : ''
    try {
      if (!Array.isArray(command.ids) || command.ids.length > MAX_SOCKET_READ_IDS) throw new Error('Invalid frame ids')
      const ids = command.ids.filter((id): id is string => typeof id === 'string' && id.length <= 200)
      const read = await this.renderedFrames(ids)
      const { streaming } = await this.frameStreams(read.frames.map((frame) => frame.id))
      return {
        type: 'frames-read',
        readId,
        revision: read.revision,
        frames: read.frames,
        remaining: read.remaining,
        streaming,
        failed: read.failed.map((failure) => failure.id),
        lost: read.lost,
        components: read.components,
      }
    } catch (error) {
      return {
        type: 'frames-read',
        readId,
        revision: this.revision,
        frames: [],
        remaining: [],
        streaming: [],
        failed: [],
        lost: [],
        components: 0,
        error: error instanceof Error ? error.message : 'The frames could not be read',
      }
    }
  }

  /**
   * A browser's read of frames to show, in the order it wants them (src/lib/actorViews.ts): each as actors/actorViews.ts
   * has it, as many as one answer carries. One frame is rendered per turn of the event loop, and the read ends where
   * the canvas moves on between turns, so every frame in it is of one revision. The digests it worked out are kept
   * once it is answered.
   */
  private async answerViews(
    socket: ActorSocketOf<CanvasActor>,
    { readId, ids, whole }: Extract<FrameCommand, { type: 'views' }>,
  ) {
    const answer: ViewsRead = { type: 'views-read', readId: String(readId).slice(0, 200), views: [] }
    const digests: FrameDigestRow[] = []
    try {
      if (!Array.isArray(ids) || ids.length > frameViewLimit || !ids.every((id) => typeof id === 'string'))
        throw new Error('Invalid frame ids')
      const { revision, streaming } = await this.frameStreams(ids)
      const read = viewReader(this.db, ids, () => this.definitions.read(), { budget, notify: sayOnce, whole: !!whole })
      const stored = await this.firstFrames(ids.filter((id) => !streaming.includes(id)))
      let chars = 0
      for (const id of ids) {
        const frame = stored.get(id)
        if (frame === 'later') break
        const { view, digest, rendered, ...size } = frame
          ? read(frame)
          : {
              view: { frameId: id, kind: streaming.includes(id) ? 'unavailable' : 'missing' } as const,
              chars: 0,
              rendered: false,
            }
        if (digest) digests.push(digest)
        chars += size.chars
        if (answer.views.length && chars > VIEWS_ANSWER_CHARS) break
        answer.views.push(view)
        if (!rendered) continue
        await nextTurn()
        if (this.revision !== revision) break
      }
      socket.send(answer)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'The frames could not be read'
      return socket.send({ ...answer, views: [], error: message })
    }
    if (digests.length)
      await this.db.transaction(async () => {
        for (const digest of digests) writeFrameDigest(this.db, digest)
      })
  }

  async frame(id: string): Promise<ActorFrame | null> {
    const row = await this.orm.select().from(frames).where(eq(frames.id, id)).get()
    return row ? toFrame(row) : null
  }

  /** What the canvas's frames are rendered from, small at any canvas size: which components
   *  it keeps and which of their earlier revisions, each with its size in bytes (read whole, a
   *  bounded few at a time, with `componentsOf` and `revisionsOf`), every token, and the
   *  canvas's settings. One call runs at a time here, so the four reads are of one state. */
  async content(): Promise<CanvasContent> {
    const kept = await this.orm
      .select({
        id: components.id,
        rev: components.rev,
        updatedAt: components.updatedAt,
        length: sql<number>`octet_length(${components.def})`,
      })
      .from(components)
      .orderBy(sql`rowid`)
    const revisions = await this.orm
      .select({
        componentId: componentRevisions.componentId,
        rev: componentRevisions.rev,
        length: sql<number>`octet_length(${componentRevisions.snapshot})`,
      })
      .from(componentRevisions)
      .orderBy(componentRevisions.componentId, componentRevisions.rev)
    const tokens = await this.orm.select().from(designTokens).orderBy(designTokens.order, designTokens.name)
    const settings = await this.orm.select().from(canvasSettings)
    return {
      type: 'canvas-content',
      revision: this.revision,
      components: kept,
      revisions,
      tokens,
      settings: Object.fromEntries(settings.map((row) => [row.key, row.value])),
    }
  }

  /** These components whole, in the order asked; one that is gone is left out. */
  async componentsOf(ids: string[]): Promise<ActorComponent[]> {
    const found = new Map<string, ActorComponent>()
    for (const some of chunks(ids, STATEMENT_ROWS)) {
      const rows = await this.orm.select().from(components).where(inArray(components.id, some))
      for (const row of rows) found.set(row.id, row)
    }
    return ids.flatMap((id) => found.get(id) ?? [])
  }

  /** These kept revisions, in the order asked; one that is gone is left out. A caller
   *  sizes what it asks for by the lengths `content` gives: one component's revisions
   *  can be more than one answer carries. */
  async revisionsOf(keys: RevisionKey[]): Promise<ActorRevision[]> {
    const revsOf = new Map<string, number[]>()
    for (const key of keys) {
      const revs = revsOf.get(key.componentId)
      if (revs) revs.push(key.rev)
      else revsOf.set(key.componentId, [key.rev])
    }
    const found = new Map<string, ActorRevision>()
    for (const [componentId, revs] of revsOf) {
      for (const some of chunks(revs, STATEMENT_ROWS)) {
        const rows = await this.orm
          .select()
          .from(componentRevisions)
          .where(and(eq(componentRevisions.componentId, componentId), inArray(componentRevisions.rev, some)))
        for (const row of rows) found.set(`${row.componentId}\u0000${row.rev}`, row)
      }
    }
    return keys.flatMap((key) => found.get(`${key.componentId}\u0000${key.rev}`) ?? [])
  }

  async accessVersion(): Promise<number> {
    return this.accessRevision
  }

  /**
   * Fill an empty actor (a new canvas, with nothing; a copied canvas, server/canvas/actor/actorFrames.ts
   * `seedActorCanvas`): frames as stored, components with their earlier revisions, tokens and
   * canvas settings. A copy larger than one request comes in parts under one `seedId`, each part
   * one transaction; the last (`done`) commits the seed as revision 1. Until then the actor has
   * committed nothing and nobody reads it (the copy is not handed out before its seed is done).
   * Refused, with nothing written, unless the actor holds nothing and has committed nothing, or
   * holds only this seed's earlier parts, so a seed never writes over a canvas.
   */
  async seed(part: ActorSeed, options: SeedOptions): Promise<SeedResult> {
    const { seedId, done } = options ?? {}
    if (typeof seedId !== 'string' || !seedId) throw new Error('A seed needs an id')
    const frameRows = part.frames.map((frame) => toRow(validFrame(frame)))
    const kept = part.components.map(validComponent)
    const revisions = part.revisions.map((revision) => {
      if (typeof revision?.componentId !== 'string' || !revision.componentId)
        throw new Error('A revision of no component')
      return validRevision(revision, revision.componentId)
    })
    const tokens = part.tokens.map(validToken)
    const held = async () =>
      this.revision > 0 ||
      !!(await this.orm.select({ id: frames.id }).from(frames).limit(1).get()) ||
      !!(await this.orm.select({ id: components.id }).from(components).limit(1).get()) ||
      !!(await this.orm.select({ rev: componentRevisions.rev }).from(componentRevisions).limit(1).get()) ||
      !!(await this.orm.select({ name: designTokens.name }).from(designTokens).limit(1).get()) ||
      !!(await this.orm.select({ key: canvasSettings.key }).from(canvasSettings).limit(1).get())
    const seeded = await this.db.transaction(async () => {
      /* a later part of this seed finds its earlier parts, and nothing else */
      if (this.seeding !== seedId && (await held())) return false
      /* the row writers every other write goes through (actors/actor-db/rows.ts) */
      for (const row of frameRows) insertFrameRow(this.db, row)
      for (const component of kept) writeComponent(this.db, component, [])
      writeRevisions(this.db, revisions)
      for (const token of tokens) writeTokenRow(this.db, token)
      for (const [key, value] of Object.entries(part.settings)) writeCanvasSetting(this.db, key, value)
      if (!done) {
        this.seeding = seedId
        return true
      }
      this.seeding = null
      ++this.revision
      return true
    })
    if (!seeded) return { refused: 'not-empty', revision: this.revision }
    this.overflow = null
    this.definitions.forgetAll()
    return { revision: this.revision }
  }

  /**
   * The settings a browser's edit is run with (.context/plans/actor-owns-writes.md, step 5b):
   * what `run` takes from the server with each command, which a browser's socket message cannot
   * carry. The server sends them when it opens the canvas and whenever they change (the font
   * library, the page list, a move to another workspace; server/canvas/actor/actorEditSettings.ts). Until
   * they come a browser's edit is answered `unconfigured` and saved through the app API. The
   * higher `version` wins, so settings arriving out of order never replace newer ones; the
   * server derives its next version from the one held (`kept`, `editSettingsHeld`). `streams`
   * and `seed` are not kept: the actor's own streams are the canvas's, and a browser's edit mints
   * its ids at random, as the server's own saves do.
   */
  async configure(settings: DryRunSettings, options: ConfigureOptions): Promise<ConfigureResult> {
    checkCommandSettings(settings)
    const { version } = options ?? {}
    if (!Number.isFinite(version)) throw new Error('Settings need a version')
    const held = this.editSettings
    if (held && held.version >= version) return { version: held.version, kept: false }
    const { streams: _streams, seed: _seed, ...rest } = settings
    this.editSettings = { version, settings: rest }
    return { version, kept: true }
  }

  /** The settings a browser's edit would run with now, with the version they were sent at; none
   *  when none were sent. */
  async editSettingsHeld(): Promise<HeldEditSettings | null> {
    /* only these two: settings stored by an earlier deploy also hold an epoch, read by nothing */
    return this.editSettings && { version: this.editSettings.version, settings: this.editSettings.settings }
  }

  /** Close every socket and void tickets issued before (an access change). */
  async revokeAccess(): Promise<void> {
    this.accessRevision++
    for (const socket of await this.getConnections()) socket.close(4003, 'Access changed')
  }

  /** The answer a command under this request id committed with, and a hash of the command,
   *  while it is kept. */
  private async remembered<Answer>(requestId: string): Promise<{ answer: Answer; writesHash: string } | undefined> {
    const row = await this.orm
      .select({ answer: writeRequests.answer, writesHash: writeRequests.writesHash, at: writeRequests.at })
      .from(writeRequests)
      .where(eq(writeRequests.requestId, requestId))
      .get()
    if (!row || row.at < Date.now() - KEPT_REQUEST_MS) return undefined
    return { answer: JSON.parse(row.answer) as Answer, writesHash: row.writesHash }
  }

  /** Keep a committed command's answer under its request id, then drop what is past the bounds,
   *  newest first: an id older than `KEPT_REQUEST_MS`, then any past the first `KEPT_REQUESTS`
   *  kept or past `KEPT_REQUEST_CHARS` of kept answers. Only what is kept counts towards those
   *  two, and the newest is always kept, however large. */
  private async remember(requestId: string, writesHash: string, answer: { revision: number }) {
    const now = Date.now()
    /* serialised once: what is stored is what is measured */
    const json = JSON.stringify(answer)
    const row = { revision: answer.revision, at: now, chars: json.length, writesHash, answer: json }
    await this.orm
      .insert(writeRequests)
      .values({ requestId, ...row })
      .onConflictDoUpdate({ target: writeRequests.requestId, set: row })
    const held = await this.orm
      .select({ requestId: writeRequests.requestId, at: writeRequests.at, chars: writeRequests.chars })
      .from(writeRequests)
      .orderBy(desc(writeRequests.revision))
    let count = 0
    let total = 0
    const drop: typeof held = []
    for (const entry of held) {
      const newest = count === 0
      const kept =
        newest ||
        (entry.at >= now - KEPT_REQUEST_MS && count < KEPT_REQUESTS && total + entry.chars <= KEPT_REQUEST_CHARS)
      if (!kept) {
        drop.push(entry)
        continue
      }
      count++
      total += entry.chars
    }
    for (const some of chunks(
      drop.map((entry) => entry.requestId),
      STATEMENT_ROWS,
    ))
      await this.orm.delete(writeRequests).where(inArray(writeRequests.requestId, some))
  }

  /** Delete everything the canvas keeps here (the canvas was deleted) and close every socket. */
  async destroy(): Promise<void> {
    this.overflow = null
    this.definitions.forgetFrames()
    await this.db.transaction(async () => {
      await this.orm.delete(frames)
      await this.orm.delete(frameDigests)
      this.definitions.forgetAll()
      await this.orm.delete(components)
      await this.orm.delete(componentRevisions)
      await this.orm.delete(designTokens)
      await this.orm.delete(canvasSettings)
      /* remembered answers go with the rest */
      await this.orm.delete(writeRequests)
      /* browsers' edits kept by request id (they carry frames) and the HTML they replaced */
      await this.orm.delete(browserEdits)
      await this.orm.delete(propertyEdits)
      await this.orm.delete(propertyHistory)
      await this.orm.delete(replacedHtml)
      await this.orm.delete(streams)
      ++this.revision
      this.seeding = null
    })
    await this.revokeAccess()
  }

  /** Maintenance RPC for an offline writer. Never exposed as a socket
   * command. No history, approval or user attribution changes. */
  async maintainComponentFrame(backup: ConversionBackup, action: 'apply' | 'restore'): Promise<MaintenanceResult> {
    if (!validBackup(backup) || backup.owner !== 'actor' || backup.canvasId !== this.id) return 'invalid'
    if (this.seeding) return 'busy'
    const result: MaintenanceResult = await this.db.transaction(async (): Promise<MaintenanceResult> => {
      const id = backup.frameId
      if ((await this.frameStreams([id])).streaming.length || (await this.pendingPropertyVersion(id))) return 'busy'
      const row = await this.frame(id)
      if (!row) return 'conflict'
      const patch = budget.run(() => checkConversion('actor', row, this.definitions.read(), backup, action))
      if (typeof patch === 'string') return patch
      await this.orm.update(frames).set(patch).where(eq(frames.id, id))
      ++this.revision
      return action === 'apply' ? 'applied' : 'restored'
    })
    if (result === 'applied' || result === 'restored') {
      this.overflow = null
      this.usage = new ActorUsage()
      this.definitions.forgetFrames()
    }
    return result
  }

  /** Server RPC only. A socket cannot supply its own principal or attribution.
   * The same transaction keeps the exact compact version for the history writer. */
  async propertyEdit(frameId: string, principal: string, command: Json, by: Attribution): Promise<ActorPropertyResult> {
    if (this.seeding) return { kind: 'pending' }
    const revision = this.revision + 1
    let event: CommittedWrite | undefined
    let reference: ReferenceChange | undefined
    const answer = await commitActorPropertyEdit(
      this.db,
      this.id,
      principal,
      command,
      async (patch) => {
        const prior = await this.orm.select().from(frames).where(eq(frames.id, frameId)).get()
        if (!prior) throw new Error('Missing property target')
        const { html, ...fields } = toFrame(prior)
        reference = referenceChange(patch)
        const updatedAt = nextVersion(Date.now(), patch.baseVersion)
        const change = { updatedAt, updatedBy: by.name, approval: approvalAfterDesignChange(fields.approval) ?? null }
        await this.orm
          .update(frames)
          .set({ ...change, html: patch.source })
          .where(eq(frames.id, frameId))
        event = {
          type: 'committed-write',
          revision,
          source: { kind: 'browser', requestId: patch.requestId, by, property: true },
          frames: [{ id: frameId, change: 'updated', updatedAt, htmlChanged: true, after: { ...fields, ...change } }],
          designChanged: [frameId],
          activity: [],
        }
        const { width, height, updatedBy } = fields
        await this.orm.insert(propertyHistory).values({
          frameId,
          requestId: patch.requestId,
          html,
          width,
          height,
          updatedAt: fields.updatedAt,
          updatedBy,
          event: JSON.stringify(event),
        })
        return updatedAt
      },
      { frameId, budget },
    )
    if (answer.kind === 'committed' && event) {
      this.revision = revision
      this.committed = event
      this.usage.committed(event)
      this.overflow = null
      this.definitions.forgetFrames()
      return { ...answer, event, reference }
    }
    if (answer.kind === 'repeated' && answer.changed) {
      const row = await this.orm
        .select({ event: propertyHistory.event, requestId: propertyHistory.requestId })
        .from(propertyHistory)
        .where(eq(propertyHistory.frameId, frameId))
        .get()
      if (row && row.requestId === command.requestId)
        return { ...answer, event: JSON.parse(row.event) as CommittedWrite }
    }
    return answer
  }

  /** Recover one history write after a lost reply, even past receipt expiry.
   * Only an acknowledgement for this exact edit may release its predecessor. */
  async pendingPropertyVersion(frameId: string): Promise<PendingPropertyVersion | null> {
    const row = await this.orm.select().from(propertyHistory).where(eq(propertyHistory.frameId, frameId)).get()
    if (!row) return null
    const { event: _event, ...version } = row
    return version
  }

  async acknowledgePropertyVersion(frameId: string, requestId: string): Promise<void> {
    await this.orm
      .delete(propertyHistory)
      .where(and(eq(propertyHistory.frameId, frameId), eq(propertyHistory.requestId, requestId)))
  }

  /**
   * A browser's edit the server forwards (step 5b): one the browser could not see answered on
   * the socket (it timed out, or the socket closed) and sent through the app API under the same
   * request id. Run as the socket's edit is (`editAsCommand`), with the server's settings: an
   * edit already committed under that id is answered as committed (`repeated`) and not run
   * again, so a lost answer never makes a second write. Beside the answer, the event it
   * committed as (the first time's, for a repeat), for the server to file through its feeder,
   * which files a revision once.
   */
  async browserEdit(request: BrowserEditRequest, settings: DryRunSettings): Promise<BrowserEditResult> {
    checkCommandSettings(settings)
    const prepared = preparedEdit(request)
    if ('reply' in prepared) return prepared
    /* a repeat of an edit committed under this id is answered as it was, as `run` answers a
       repeated command */
    const repeat = await this.repeatOf(prepared, settings)
    if (repeat) return repeat
    return this.editAsCommand(request, settings, prepared)
  }

  /** A browser's edit on its socket, with the settings the server last sent (`configure`):
   *  `editAsCommand`, answered to that browser alone. */
  private async runBrowserEdit(
    metadata: SocketMetadata,
    command: Extract<FrameCommand, { type: 'edit' }>,
  ): Promise<EditError | EditAnswer> {
    const { requestId } = command
    if (metadata.readOnly) return { type: 'error', requestId, code: 'refused', message: 'This connection is read only' }
    const held = this.editSettings
    if (!held)
      return { type: 'error', requestId, code: 'unconfigured', message: 'The canvas is not ready for direct edits yet' }
    const { frameId, patch, ifUpdatedAt } = command
    const request = {
      frameId,
      patch,
      requestId,
      by: metadata.by,
      ...(ifUpdatedAt === undefined ? {} : { ifUpdatedAt }),
    }
    return (await this.editAsCommand(request, held.settings)).reply
  }

  /**
   * A browser's edit: run as the `write-frame` command the app
   * API's frame save runs, through the code `run` runs (`answerCommand`), in one transaction,
   * with the browser's `ifUpdatedAt` as the version check, and kept under its request id in the
   * same transaction (`browser_edits`, apart from the server's `write_requests`). An id already
   * kept is answered `edited` and `repeated`, not run again (another edit under it is refused).
   * Answered `edited` with the frame as memory holds it (its fields and version alone when the
   * edit left its HTML alone, which renders nothing, or when it cannot be read back: the browser
   * then keeps its own copy), or with an error whose `code`
   * says what the browser does (`EditErrorCode`: a `conflict` carries the frame as it stands).
   * Pushed to every socket as a `committed-write` from the browser, which the server's
   * follower hands to its feeder.
   *
   * Two kinds of edit go to the app API instead: one naming a component the canvas lacks
   * (`needs`: only the server resolves the workspace library), and one that would save a
   * component definition (`definitions`: a main edited by hand), whose filing is the server's
   * command path's. Nothing is kept under the id of either, so the app API runs it.
   */
  private async editAsCommand(
    request: BrowserEditRequest,
    settings: DryRunSettings,
    given?: PreparedEdit,
  ): Promise<BrowserEditDone> {
    const prepared = given ?? preparedEdit(request)
    if ('reply' in prepared) return prepared
    const { id, frameId, patch, ifUpdatedAt, editHash } = prepared
    const refuse = (code: EditErrorCode, message: string, more: Partial<EditError> = {}): BrowserEditDone => ({
      reply: { type: 'error', requestId: id, code, message, ...more },
    })
    if (!given) {
      const repeat = await this.repeatOf(prepared, settings)
      if (repeat) return repeat
    }
    let checked: DryRunCommand
    try {
      checked = validDryRun(
        {
          type: 'write-frame',
          frameId,
          patch,
          by: request.by.name,
          ...(ifUpdatedAt === undefined ? {} : { ifUpdatedAt }),
        },
        settings,
      )
    } catch (error) {
      return refuse('refused', error instanceof Error ? error.message : 'Invalid edit')
    }
    const next = this.revision + 1
    let refused: BrowserEditDone | undefined
    let ran: { answer: DryRunAnswer; effects: RunEffects; event: CommittedWrite } | undefined
    try {
      await this.db.transaction(async () => {
        /* the stored HTML the edit replaces, kept for the version the server files (an effect
           carries it only while an answer has room, and the event never does): read only for
           an edit that carries HTML, the only one that can change it */
        const prior =
          patch.html === undefined
            ? undefined
            : await this.orm.select().from(frames).where(eq(frames.id, frameId)).get()
        const result = withRunEffects(this.db, { kind: 'write' }, () =>
          answerCommand(this.db, this.id, next, checked, settings, this.definitions, this.usage.at(this.revision)),
        )
        const { answer } = result
        if (!answer.ok) {
          refused = { reply: browserRefusal(id, answer.refusal) }
          throw new DryRun()
        }
        if ('savedIds' in answer && answer.savedIds?.length) {
          refused = refuse('definitions', 'The edit changes a component, which the app saves')
          throw new DryRun()
        }
        /* the event, built once: kept with the id, pushed once the transaction lands */
        const event = browserCommitted(next, id, request.by, result.effects)
        ran = { ...result, event }
        /* in the same transaction: an id is kept exactly when its edit landed, and the HTML it
           replaced with it */
        await this.keepBrowserEdit(id, frameId, editHash, next, event)
        const changed = result.effects.frames.find((effect) => effect.id === frameId && effect.htmlChanged)
        if (changed && prior) await this.keepReplaced(next, toFrame(prior))
      })
    } catch (error) {
      if (!(error instanceof DryRun)) return refuse('refused', error instanceof Error ? error.message : 'Edit failed')
    }
    if (refused) {
      const { reply } = refused
      if (reply.type !== 'error' || reply.code !== 'conflict') return refused
      const current = await this.frameAsHeld(frameId, settings)
      return current ? { reply: { ...reply, frame: current } } : refuse('refused', 'Frame not found')
    }
    if (!ran) return refuse('refused', 'The edit was not run')
    /* landed and kept: only now do the revision and the followers move */
    const { event, effects } = ran
    this.revision = next
    this.committed = event
    this.usage.committed(event)
    /* what the command wrote is read again when next asked for */
    this.overflow = null
    const { answer } = ran as { answer: DryRunAnswer }
    const htmlChanged = effects.frames.some((effect) => effect.id === frameId && effect.htmlChanged)
    /* the HTML left alone (a move, a rename, a resize): nothing it is rendered from changed, so
       nothing held is forgotten and nothing rendered; the frame's fields and version answer it,
       and the browser keeps its own copy of the document */
    if (!htmlChanged) {
      const fields = answer.ok && 'frame' in answer ? answer.frame : undefined
      return {
        reply: { type: 'edited', requestId: id, revision: next, ...(fields ? { frame: { ...fields } } : {}) },
        event,
      }
    }
    this.definitions.forgetAll()
    this.definitions.forgetFrames()
    const html = answer.ok && 'html' in answer ? answer.html : undefined
    const held = html === undefined ? await this.frameAsHeld(frameId, settings) : undefined
    const fields = answer.ok && 'frame' in answer ? answer.frame : held
    const frame = fields && {
      ...fields,
      ...(html !== undefined ? { html } : held?.html !== undefined ? { html: held.html } : {}),
    }
    return { reply: { type: 'edited', requestId: id, revision: next, ...(frame ? { frame } : {}) }, event }
  }

  /** The answer to a repeat of a browser edit kept under its request id (the first time's event,
   *  the frame as it now stands), a refusal for another edit under that id, or none. */
  private async repeatOf(prepared: PreparedEditOk, settings: DryRunSettings): Promise<BrowserEditDone | undefined> {
    const kept = await this.orm.select().from(browserEdits).where(eq(browserEdits.requestId, prepared.id)).get()
    if (!kept) return undefined
    if (kept.editHash !== prepared.editHash)
      return {
        reply: {
          type: 'error',
          requestId: prepared.id,
          code: 'refused',
          message: 'This request id was used for another edit',
        },
      }
    const frame = await this.frameAsHeld(kept.frameId, settings)
    return {
      reply: {
        type: 'edited',
        requestId: prepared.id,
        revision: kept.revision,
        repeated: true,
        ...(frame ? { frame } : {}),
      },
      event: JSON.parse(kept.event) as CommittedWrite,
    }
  }

  /** One frame as memory holds it (its references written out), on the server's parse budget;
   *  its fields alone when it cannot be rendered, nothing when it is gone. Never throws: an edit
   *  already committed is answered whatever this read does. */
  private async frameAsHeld(frameId: string, settings: DryRunSettings): Promise<EditedFrame | undefined> {
    try {
      const read = await this.renderedFrames([frameId], { parseMb: settings.parseMb, parseMs: settings.parseMs })
      const frame = read.frames.find((candidate) => candidate.id === frameId)
      if (frame && !read.failed.some((failure) => failure.id === frameId)) return frame
    } catch (error) {
      console.error('[canvas actor] could not read an edited frame back', frameId, error)
    }
    try {
      const row = await this.orm.select().from(frames).where(eq(frames.id, frameId)).get()
      if (!row) return undefined
      const { html: _html, ...fields } = toFrame(row)
      return fields
    } catch {
      return undefined
    }
  }

  /** Keep a committed browser edit under its request id, then drop what is past the bounds:
   *  older than `KEPT_REQUEST_MS`, or past the newest `KEPT_BROWSER_EDITS`. */
  private async keepBrowserEdit(
    requestId: string,
    frameId: string,
    editHash: string,
    revision: number,
    event: CommittedWrite,
  ) {
    const now = Date.now()
    await this.orm
      .insert(browserEdits)
      .values({ requestId, frameId, editHash, revision, at: now, event: JSON.stringify(event) })
    const held = await this.orm
      .select({ requestId: browserEdits.requestId, at: browserEdits.at })
      .from(browserEdits)
      .orderBy(desc(browserEdits.revision))
    const drop = held
      .filter((entry, at) => at >= KEPT_BROWSER_EDITS || entry.at < now - KEPT_REQUEST_MS)
      .map((entry) => entry.requestId)
    for (const some of chunks(drop, STATEMENT_ROWS))
      await this.orm.delete(browserEdits).where(inArray(browserEdits.requestId, some))
  }

  /** Keep the frame as a browser edit at `revision` replaced it (its stored HTML and the fields
   *  a version records), then drop what is past the bounds, oldest first (`KEPT_REPLACED`,
   *  `KEPT_REPLACED_CHARS`). One larger than all of them is not kept: its version is not filed,
   *  which the server logs. */
  private async keepReplaced(revision: number, before: ActorFrame) {
    const { id: frameId, html } = before
    if (html.length > KEPT_REPLACED_CHARS) return
    const row = {
      html,
      chars: html.length,
      width: before.width,
      height: before.height,
      updatedAt: before.updatedAt,
      updatedBy: before.updatedBy,
    }
    await this.orm
      .insert(replacedHtml)
      .values({ revision, frameId, ...row })
      .onConflictDoUpdate({ target: [replacedHtml.revision, replacedHtml.frameId], set: row })
    const held = await this.orm
      .select({ revision: replacedHtml.revision, frameId: replacedHtml.frameId, chars: replacedHtml.chars })
      .from(replacedHtml)
      .orderBy(desc(replacedHtml.revision))
    let total = 0
    for (const [at, entry] of held.entries()) {
      total += entry.chars
      if (at < KEPT_REPLACED && total <= KEPT_REPLACED_CHARS) continue
      await this.orm
        .delete(replacedHtml)
        .where(and(eq(replacedHtml.revision, entry.revision), eq(replacedHtml.frameId, entry.frameId)))
    }
  }

  /**
   * The stored HTML a browser's edit at `revision` replaced in each of these frames, while it is
   * kept (`keepReplaced`): what the server files a version from when the frame's HTML is not in
   * its memory (the `committed-write` event carries no document). A frame left out of the
   * answer has none kept: its version is not filed.
   */
  async replacedHtml(revision: number, frameIds: string[]): Promise<ReplacedHtml[]> {
    if (!Number.isInteger(revision) || !Array.isArray(frameIds) || !frameIds.length) return []
    const rows = await this.orm
      .select({
        frameId: replacedHtml.frameId,
        html: replacedHtml.html,
        width: replacedHtml.width,
        height: replacedHtml.height,
        updatedAt: replacedHtml.updatedAt,
        updatedBy: replacedHtml.updatedBy,
      })
      .from(replacedHtml)
      .where(and(eq(replacedHtml.revision, revision), inArray(replacedHtml.frameId, frameIds.slice(0, STATEMENT_ROWS))))
    return rows
  }
}

/** A frame as the actor keeps it: shared/types.ts `Frame`, field for field (kept here so the actor deploys alone). */
export type ActorFrame = {
  id: string
  canvasId: string
  pageId?: string
  name: string
  x: number
  y: number
  width: number
  height: number
  html: string
  createdAt: number
  updatedAt: number
  updatedBy: string
  demo?: boolean
  hidden?: boolean
  locked?: boolean
  z?: number
  rotation?: number
  approval?: FrameApproval | null
}

export type FrameApproval = {
  status: 'ready_for_dev' | 'needs_review' | 'draft'
  statusId?: string
  category?: 'draft' | 'review' | 'approved' | 'done'
  reopened?: boolean
  approvedVia?: string
  approvedBy: string
  approvedByUserId: string
  approvedAt: number
  approvedFrameUpdatedAt: number
}

/** Who made a change: shared/types.ts `Actor`. */
export type Attribution = { name: string; kind: 'user' | 'agent'; color: string; clientId?: string; tab?: string }

/** Anything JSON: the actor keeps it as given and reads nothing in it. */
export type Json = { [key: string]: unknown }

/** A component definition without its earlier revisions (shared/components.ts `ComponentDef`). */
export type ActorComponent = { id: string; rev: number; updatedAt: number; def: Json }

/** An earlier revision of a component (shared/components.ts `ComponentSnapshot`). */
export type ActorRevision = { componentId: string; rev: number; snapshot: Json }

/** A design token (shared/designTokens.ts). */
export type ActorToken = { name: string; order: number; updatedAt: number; token: Json }

/** Which kept revision. */
export type RevisionKey = { componentId: string; rev: number }

/** One kept revision in `content`: its size in bytes (never below its length), for sizing reads. */
export type RevisionEntry = RevisionKey & { length: number }

/** One kept component in `content`: its version, and its definition's size in bytes (never below its length). */
export type ComponentEntry = { id: string; rev: number; updatedAt: number; length: number }

export type CanvasContent = {
  type: 'canvas-content'
  revision: number
  components: ComponentEntry[]
  revisions: RevisionEntry[]
  tokens: ActorToken[]
  settings: Record<string, unknown>
}

/** Where an agent's write came from (shared/inlineData.ts `Surface`). */
export type InlineSurface = 'mcp' | 'resident'

/** A new frame (shared/frameCommands.ts `NewFrameFields`): on the canvas's first page unless
 *  `pageId` names one of `DryRunSettings.pages`. */
export type DryRunNewFrame = {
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
  z?: number
  rotation?: number
}

/** What a write may change of a frame (shared/frameCommands.ts `FramePatchFields`). */
export type DryRunFramePatch = Partial<
  Pick<ActorFrame, 'name' | 'pageId' | 'x' | 'y' | 'width' | 'height' | 'html' | 'hidden' | 'locked' | 'z' | 'rotation'>
>

/** A command of the canvas write entry, as `dryRun` takes it (shared/frameCommands.ts
 *  `FrameHtmlCommand`, field for field: a type an operation takes is declared in this file
 *  for the actor compiler). `by` is the writer's name. */
export type DryRunCommand =
  | ({
      type: 'create-frame'
      frameId: string
      input: DryRunNewFrame
      by: string
      agent?: boolean
      inline?: InlineSurface
      keepInline?: boolean
    } & DryRunLibraryFields)
  | ({
      type: 'write-frame'
      frameId: string
      patch: DryRunFramePatch
      by: string
      agent?: boolean
      replace?: boolean
      ifUpdatedAt?: number
      inline?: InlineSurface
      keepInline?: boolean
    } & DryRunLibraryFields)
  | ({
      type: 'edit-frame-html'
      frameId: string
      find: string
      replace: string
      by: string
      agent?: boolean
      inline: InlineSurface
    } & DryRunLibraryFields)
  | ({
      type: 'edit-element'
      frameId: string
      element: string
      html: string
      was?: string
      by: string
      agent?: boolean
    } & DryRunLibraryFields)
  | DryRunTokenCommand
  | DryRunFrameMetaCommand
  | DryRunComponentCommand
  | DryRunStreamCommand
  | DryRunLibraryCommand

/* ------------------------------------------------------------------ */
/* What a command takes from the workspace library (shared/libraryCommands.ts) */
/* ------------------------------------------------------------------ */

/** A published snapshot, by its library canvas and id. */
export type DryRunSnapshotKey = { canvasId: string; id: string }

/**
 * What the server resolved of the workspace libraries for a command (shared/libraryCommands.ts
 * `LibraryAttachment`, field for field; snapshots, definitions and tokens as the JSON the server
 * holds them as): the published snapshots, which never change, what each name the command needs
 * resolves to (or the issue it is), the publication each linked definition follows, which
 * snapshots their library has deleted since, the library tokens they name, and the definitions
 * of a canvas a copy comes from. Built by server/canvas/components/libraryAttachment.ts.
 */
export type DryRunLibrary = {
  snapshots?: Json[]
  names?: { ref: string; closure?: DryRunSnapshotKey[]; issue?: { code: string; message: string } }[]
  origins?: { component: string; closure: DryRunSnapshotKey[] | null }[]
  deleted?: { canvasId: string; id: string; deletedAt?: number; deletedBy?: string }[]
  tokens?: { canvasId: string; tokens: Json[] }[]
  source?: { canvasId: string; components: Json[] }
}

/** What a command that may name a component the canvas lacks says of the libraries: that the
 *  server resolved the names it needs (`libraryChecked`: one the canvas lacks is unknown), or
 *  what they resolve to (`library`). Without either, such a name refuses it (`needs`). */
export type DryRunLibraryFields = { libraryChecked?: boolean; library?: DryRunLibrary }

/** The library commands of the canvas write entry (shared/libraryCommands.ts `LibraryCommand`):
 *  each with what the server attached, since what a library publishes and which canvases a
 *  copy may come from are the server's to know. `from` is the canvas a component is imported
 *  from or the library pulled (`fromName` its name, for the activity line). */
export type DryRunLibraryCommand =
  | {
      type: 'import-component'
      from: string
      component: string
      by: string
      ids?: DryRunCommandIds
      library: DryRunLibrary
    }
  | { type: 'sync-component'; component: string; by: string; ids?: DryRunCommandIds; library: DryRunLibrary }
  | { type: 'sync-library-updates'; by: string; ids?: DryRunCommandIds; library: DryRunLibrary }
  | { type: 'pull-library'; from: string; fromName: string; by: string; ids?: DryRunCommandIds; library: DryRunLibrary }
  | { type: 'carry-library-tokens'; components: string[]; by: string; library: DryRunLibrary }

/** What a command took from the libraries: the definitions it took up (in `saved` too) and the
 *  tokens it created for them, by name. */
export type DryRunLibraryEffects = {
  adopted: string[]
  carried: string[]
  /** the frames the new tokens restyled (with lean storage off a frame holds its token block),
   *  as they would be left; the command's own frame among them is answered as left, too */
  restyled?: DryRunRestyledFrame[]
  /** every token of the canvas once the carried ones were created (with `carried`): what the
   *  server takes into memory without asking again */
  tokens?: Json[]
}

/** What a metadata write may change of a frame (shared/frameFields.ts `FrameMetaPatch`). */
export type DryRunFrameMetaPatch = Partial<
  Pick<ActorFrame, 'name' | 'pageId' | 'x' | 'y' | 'width' | 'height' | 'locked' | 'rotation'>
>

/** Who signs a frame off (an account's id and name). */
export type DryRunUser = { id: string; name: string }

/** The commands beyond a frame's HTML (shared/frameMetaCommands.ts `FrameMetaCommand`, field
 *  for field). What only the server knows comes with them: whether an agent is streaming into
 *  the frame (`streaming`), and a version to restore as design history stores it (`version`:
 *  versions stay in Postgres). */
export type DryStatus = { id: string; name: string; color: string; category: 'draft' | 'review' | 'approved' | 'done' }
export type DryRunFrameMetaCommand =
  | { type: 'frame-meta'; frameId: string; patch: DryRunFrameMetaPatch; by: string }
  | { type: 'restack-frames'; frames: { id: string; z: number }[]; by: string }
  | {
      type: 'set-approval'
      frameId: string
      ready: boolean
      statuses?: DryStatus[]
      targetId?: string
      user: DryRunUser
      by: string
      ifUpdatedAt?: number
    }
  | {
      type: 'agent-approval'
      frameId: string
      status: 'ready_for_dev' | 'draft'
      statuses?: DryStatus[]
      targetId?: string
      user: DryRunUser
      by: string
      streaming: boolean
    }
  | { type: 'delete-frame'; frameId: string; by: string; ifUpdatedAt?: number }
  /* the commands below write a frame's HTML through the pipeline, which may meet a name the
     canvas lacks (`DryRunLibraryFields`) */
  | ({
      type: 'restore-version'
      frameId: string
      version: { html: string; width: number; height: number }
      by: string
    } & DryRunLibraryFields)
  /** `elementId`, `ids`: the ids to write where an element has none, minted by the server so
   *  both hosts write the same; minted here only when none are given */
  | ({
      type: 'stamp-element-id'
      frameId: string
      selector: string
      by: string
      like?: string
      streaming: boolean
      elementId?: string
      ifUpdatedAt?: number
    } & DryRunLibraryFields)
  | ({
      type: 'stamp-element-ids'
      frameId: string
      selectors: string[]
      streaming: boolean
      ids?: string[]
    } & DryRunLibraryFields)
  /** a page's frames copied onto `pageId`, a page the server adds to its own list once this has
   *  landed: each `from` as stored, under the id `to` the server minted */
  | { type: 'copy-frames'; copies: DryRunFrameCopy[]; pageId: string; by: string }

/** One frame of a page copy (shared/frameMetaCommands.ts `FrameCopy`). */
export type DryRunFrameCopy = { from: string; to: string }

/** A face of the canvas's font library (shared/fonts.ts `CustomFont`). */
export type ActorFont = {
  id: string
  family: string
  weight: string
  style: 'normal' | 'italic'
  format: 'woff2' | 'woff' | 'truetype' | 'opentype'
  url: string
  fileName: string
  size: number
  createdAt: number
}

/** What a dry run needs that the actor does not keep: how the canvas stores its frames (the
 *  server's switches, actors/actorWriteStore.ts `WriteSettings`), the parse budget in place of
 *  the defaults (as `RenderOptions`), the fonts of the library the canvas designs with
 *  (server/assets/fonts.ts `fontsForCanvas`) and its pages. server/canvas/actor/actorDryRun.ts builds them. */
export type DryRunSettings = {
  leanFrames: boolean
  compactFrames: boolean
  parseMb?: number
  parseMs?: number
  fonts: ActorFont[]
  /** the canvas's page ids, in order: the page list is the server's. A frame with no page of
   *  its own is on the first; a create or a move to a page not listed is refused (`missing`) */
  pages: string[]
  /** the canvas's Components page (one of `pages`), where a new main goes, when it has one;
   *  a component command that needs one without it adds one (`DryRunComponentsAnswer.pages`) */
  componentsPage?: string
  /** the streams open into the canvas's frames as the server holds them (server/canvas/actions.ts
   *  `openStreams`, without their bases): kept in place of this actor's before the command
   *  runs, every other one dropped, so a command whose outcome depends on them (a token
   *  restyle defers a frame being streamed into; an HTML write closes its stream) runs from
   *  the server's state. Left out, the actor's own are read. */
  streams?: DryRunCarriedStream[]
  /** the seed every element id and part key the command mints is drawn from
   *  (shared/elementId.ts `withIdStream`): the server mints it, so a repeat of the command
   *  mints the same ids. Left out, they are random */
  seed?: string
}

/** Why a command would write nothing: no such frame or page (`missing`), a create of an id
 *  already held (`exists`), the frame moved past `ifUpdatedAt`
 *  (with the version it is at), the HTML adds inline data (what, for the server to word for
 *  the surface: server/canvas/frames/inlineData.ts `describeInlineData`), or the edit's text is not there,
 *  is there more than once, or is only in what the canvas supplies. A metadata patch that
 *  changes nothing, names a page not in `DryRunSettings.pages` or turns by no finite angle
 *  (for the server to word with its page names: server/canvas/pageTools.ts `frameMetaError`); an
 *  agent streaming into the frame; a selector that names no element there. */
export type DryRunRefusal =
  | { kind: 'missing' }
  | { kind: 'exists' }
  | { kind: 'conflict'; updatedAt: number }
  /** `completes`: a chunk that adds none alone, but completes what its stream's earlier
   *  chunks began */
  | { kind: 'inline'; found: { mime: string; bytes: number }[]; completes?: boolean }
  | { kind: 'not_found' }
  | { kind: 'ambiguous'; count: number }
  | { kind: 'supplied' }
  /** an element edit (shared/elementEdit.ts `ElementLeft`) */
  | { kind: 'element'; left: 'gone' | 'changed' | 'malformed' }
  /** a token theme list (or its renames) refused as asked, nothing written */
  | { kind: 'themes'; message: string }
  | { kind: 'nothing' }
  | { kind: 'unknown_page'; pageId: string }
  | { kind: 'bad_rotation' }
  | { kind: 'streaming' }
  | { kind: 'unresolved' }
  /** a component command refused as asked (shared/componentCommands.ts `ComponentError`) */
  | { kind: 'component'; message: string }
  /** an agent's write refused for what it would leave behind, or for a stream open into the frame: `abandoned`,
   *  where that is all that stands in its way (shared/writeRefusal.ts) */
  | { kind: 'refused'; message: string; abandoned?: { frameId: string; lastActivity: number } }
  /** names the canvas does not have that a workspace library may publish: the server resolves
   *  them (server/canvas/components/libraryAttachment.ts) and sends the command again with what they resolve to
   *  attached (`library`), or with `libraryChecked` */
  | { kind: 'needs'; names: string[] }

/** What `dryRun` answers for a command beyond a frame's HTML (`DryRunFrameMetaCommand`), with
 *  the actor's revision it ran at. */
export type DryRunFramesAnswer = {
  ok: true
  kind: 'frames'
  revision: number
  /** the frames the command would write, as it would leave them; when it would write nothing
   *  (`wrote: false`), the frame it names as it stands. None for a deletion */
  frames: Omit<ActorFrame, 'html'>[]
  wrote: boolean
  /** the frame it would delete */
  deleted?: Omit<ActorFrame, 'html'>
  /** the HTML it would write (a restore, a stamp), as memory would hold it and as it would be
   *  stored: their lengths always, themselves unless `tooLarge` */
  htmlLength?: number
  storedLength?: number
  html?: string
  stored?: string
  issues: { code: string; message: string }[]
  changed: string[]
  moved: string[]
  /** the definitions it would save (a deletion releases the mains it held), by id, and
   *  themselves unless `tooLarge` */
  savedIds: string[]
  saved?: Json[]
  /** `stamp-element-id`: the element's id */
  elementId?: string
  /** `stamp-element-ids`: each selector's id, `lost` where it names nothing, or the error */
  stamps?: ({ id: string } | { lost: true } | { error: string })[]
  /** `restore-version`: the size and HTML the restore replaces (the HTML unless `tooLarge`).
   *  Whether an agent wrote it is the server's to know, and stays there */
  replaced?: { width: number; height: number; htmlLength: number; html?: string }
  /** what it took from the workspace libraries, when anything */
  library?: DryRunLibraryEffects
  tooLarge: boolean
}

/** What `dryRun` answers, with the actor's revision it ran at. */
export type DryRunAnswer =
  | {
      ok: true
      revision: number
      /** the frame's fields as the command would leave them */
      frame: Omit<ActorFrame, 'html'>
      /** its HTML as memory would hold it (every instance written out) and as it would be
       *  stored (null: the command left the HTML alone): their lengths always, themselves
       *  unless `tooLarge` */
      htmlLength: number
      storedLength: number | null
      html?: string
      stored?: string | null
      issues: { code: string; message: string }[]
      /** components whose main this command changed, and whose main only moved */
      changed: string[]
      moved: string[]
      /** the definitions it would save, by id, and themselves with their earlier revisions
       *  (`ComponentDef`) unless `tooLarge` */
      savedIds: string[]
      saved?: Json[]
      /** the HTML arrived escaped, and was decoded */
      repaired: boolean
      /** what it took from the workspace libraries, when anything */
      library?: DryRunLibraryEffects
      /** the documents and definitions together are more than one answer carries
       *  (`RENDERED_ANSWER_CHARS`): only their sizes and ids are answered */
      tooLarge: boolean
    }
  | DryRunTokenAnswer
  | DryRunFramesAnswer
  | DryRunComponentsAnswer
  | DryRunStreamAnswer
  | { ok: false; revision: number; refusal: DryRunRefusal }

/* ------------------------------------------------------------------ */
/* Design token commands in a dry run (shared/tokenCommands.ts)        */
/* ------------------------------------------------------------------ */

/** A token type (shared/designTokens.ts `TokenType`). */
export type DryRunTokenType =
  | 'color'
  | 'opacity'
  | 'radius'
  | 'spacing'
  | 'container'
  | 'breakpoint'
  | 'fontFamily'
  | 'fontWeight'
  | 'fontSize'
  | 'lineHeight'
  | 'letterSpacing'

/** One entry of a `set-tokens` batch (shared/designTokens.ts `TokenEdit`). */
export type DryRunTokenEdit = {
  name: string
  newName?: string
  type?: DryRunTokenType
  value?: string | number
  themes?: Record<string, string | number | null>
  description?: string
  order?: number
  delete?: boolean
}

/** The design token commands (shared/tokenCommands.ts `TokenCommand`): entries and theme
 *  lists as an agent or the panel sent them, checked by the command. */
export type DryRunTokenCommand =
  | { type: 'create-tokens'; tokens: unknown[]; by: string }
  | { type: 'set-tokens'; edits: DryRunTokenEdit[]; by: string }
  | { type: 'set-token-themes'; themes: unknown; renames?: unknown; by: string }

/** What one entry of a token batch came to (shared/designTokens.ts `TokenResult`). */
export type DryRunTokenResult =
  | { name: string; result: 'created' | 'updated' | 'deleted' }
  | { name: string; result: 'error'; message: string }

/** A frame a token command would restyle, as it would leave it: its fields, and its HTML as
 *  memory would hold it and as it would be stored, themselves unless the answer is `tooLarge`. */
export type DryRunRestyledFrame = {
  frame: Omit<ActorFrame, 'html'>
  htmlLength: number
  storedLength: number
  html?: string
  stored?: string
}

/** What a token command would commit: what the server's entry answers (`results` for a
 *  batch), the tokens and themes it would leave, and the frames it would restyle.
 *  `restyled` counts rewrites as the server's activity line does: a frame a rename rewrote
 *  and the restyle after it rewrote again counts twice, and is one entry of `frames`. */
export type DryRunTokenAnswer = {
  ok: true
  kind: 'tokens'
  revision: number
  results?: DryRunTokenResult[]
  themes: string[]
  tokens: Json[]
  restyled: number
  /** the definitions a rename gave a new revision (shared/tokenCommands.ts
   *  `renameInComponents`), by id, and themselves with their earlier revisions (`ComponentDef`;
   *  absent from a run answered as a repeat, which keeps no documents: `slimRun`) */
  savedIds: string[]
  saved?: Json[]
  frames: DryRunRestyledFrame[]
  /** how many restyled frames were left off the end of `frames` for size (the answer would
   *  have been over `RENDERED_ANSWER_CHARS` with their fields alone) */
  omitted: number
  /** everything the answer carries (results, tokens, themes, frames and their documents)
   *  together is more than one answer carries (`RENDERED_ANSWER_CHARS`): the frames' documents
   *  are left out, their fields and sizes answered, and `omitted` says how many frames more */
  tooLarge: boolean
}

/* ------------------------------------------------------------------ */
/* Component commands in a dry run (shared/componentCommands.ts)       */
/* ------------------------------------------------------------------ */

/** The ids a component command writes under, minted by the server (shared/componentCommands.ts
 *  `CommandIds`): definitions and frames in the order it makes them, and a Components page. */
export type DryRunCommandIds = { components?: string[]; frames?: string[]; page?: string; seed?: string }

/** Where a component lives in code (shared/components.ts `ComponentCode`). */
export type DryRunComponentCode = { path?: string; name?: string; snippet?: string }

/** A component made from new markup (shared/componentCommands.ts `CreateFromHtml`); props as
 *  an agent sent them, checked by the command. */
export type DryRunComponentFromHtml = {
  name: string
  description?: string
  props?: unknown[]
  code?: DryRunComponentCode
  html: string
  css?: string
  width?: number
  height?: number
  autoProps?: boolean
}

/** A component made from an element in a frame (shared/componentCommands.ts `CreateFromElement`). */
export type DryRunComponentFromElement = {
  name: string
  description?: string
  props?: unknown[]
  code?: DryRunComponentCode
  frameId: string
  element: string
  autoProps?: boolean
}

/** A component changed (shared/componentCommands.ts `UpdateInput`). */
export type DryRunComponentUpdate = {
  name?: string
  description?: string
  props?: unknown[]
  code?: DryRunComponentCode | null
  html?: string
  css?: string
  head?: string[]
  find?: string
  replace?: string
  expectedRev?: number
  expectedName?: string
  expectedDescription?: string
}

/** One instance changed (shared/componentCommands.ts `InstanceChange`): overrides per part as
 *  an agent sent them. */
export type DryRunInstanceChange = {
  instanceId: string
  props?: Record<string, string>
  overrides?: Record<string, Json>
  reset?: boolean | string[]
  detach?: boolean
}

/** The component commands (shared/componentCommands.ts `ComponentCommand`, field for field).
 *  `by` is the writer's name, `ids` what the command writes under, `libraryChecked` that the
 *  server resolved what the canvas's workspace libraries publish of the names it needs. */
export type DryRunComponentCommand =
  | {
      type: 'create-component'
      from: ({ kind: 'html' } & DryRunComponentFromHtml) | ({ kind: 'element' } & DryRunComponentFromElement)
      by: string
      ids?: DryRunCommandIds
      libraryChecked?: boolean
      library?: DryRunLibrary
    }
  | {
      type: 'create-components'
      entries: DryRunComponentFromHtml[]
      by: string
      ids?: DryRunCommandIds
      libraryChecked?: boolean
      library?: DryRunLibrary
    }
  | {
      type: 'update-component'
      component: string
      input: DryRunComponentUpdate
      by: string
      ids?: DryRunCommandIds
      libraryChecked?: boolean
      library?: DryRunLibrary
    }
  | {
      type: 'delete-component'
      component: string
      by: string
      ids?: DryRunCommandIds
      libraryChecked?: boolean
      library?: DryRunLibrary
    }
  | {
      type: 'restore-component'
      component: string
      by: string
      ids?: DryRunCommandIds
      libraryChecked?: boolean
      library?: DryRunLibrary
    }
  | {
      type: 'restore-component-version'
      component: string
      rev: number
      by: string
      ids?: DryRunCommandIds
      libraryChecked?: boolean
      library?: DryRunLibrary
    }
  | {
      type: 'insert-instance'
      input: {
        frameId: string
        component: string
        props?: Record<string, string>
        target?: string
        position?: 'append' | 'prepend' | 'before' | 'after'
      }
      by: string
      ids?: DryRunCommandIds
      libraryChecked?: boolean
      library?: DryRunLibrary
    }
  | {
      type: 'change-instances'
      frameId: string
      changes: DryRunInstanceChange[]
      /** every instance of these components in the frame cut loose first, ids or not */
      detachComponents?: string[]
      by: string
      ids?: DryRunCommandIds
      libraryChecked?: boolean
      library?: DryRunLibrary
    }

/** What an update reaches (shared/componentCommands.ts `UpdateResult.impact`). */
export type DryRunComponentImpact = {
  instances: number
  frames: { id: string; name: string; instances: number; approved: boolean }[]
  approvals_affected: number
}

/** What the server's entry answers of a component command, with definitions by id (they are
 *  in `DryRunComponentsAnswer.saved`). */
export type DryRunComponentResult =
  | {
      type: 'create-component'
      component: string
      inferred: string[]
    }
  | {
      type: 'create-components'
      entries: ({ ok: true; component: string; inferred: string[] } | { ok: false; name: string; error: string })[]
    }
  | {
      type: 'update-component'
      component: string
      impact: DryRunComponentImpact
      propagation?: { status: 'queued' | 'deferred' | 'none'; frames: number }
    }
  | { type: 'delete-component'; component: string; deleted: string; instancesKept: number; frames: number }
  | { type: 'restore-component'; component: string; main: 'kept' | 'written' | 'none' }
  | { type: 'insert-instance'; frameId: string; instanceId: string }
  | { type: 'change-instances'; frameId: string; missing: string[]; detached?: number }
  /* the library commands (`DryRunLibraryCommand`) */
  | { type: 'import-component'; component: string }
  | { type: 'sync-component'; component: string; updated: boolean }
  | { type: 'sync-library-updates'; waiting: number; updated: string[] }
  /** what moved, how many frames follow and how many of those lose sign-off, and the refusal a
   *  pull met part of the way (what was pulled before it stands) */
  | { type: 'pull-library'; updated: string[]; framesChanged: number; approvalsWithdrawn: number; refusal?: string }
  | { type: 'carry-library-tokens'; created: string[] }

/** A frame a component command would write, as it would leave it: its fields, and where it
 *  would write the HTML, that as memory would hold it and as it would be stored (their
 *  lengths always, themselves unless the answer is `tooLarge`). */
export type DryRunWrittenFrame = {
  frame: Omit<ActorFrame, 'html'>
  htmlLength?: number
  storedLength?: number
  html?: string
  stored?: string
}

/** What a component command would commit. */
export type DryRunComponentsAnswer = {
  ok: true
  kind: 'components'
  revision: number
  result: DryRunComponentResult
  /** the frames it would write: a new main's, an edited main's, the frames instances were
   *  placed, changed or linked in, frames a deletion stores again */
  frames: DryRunWrittenFrame[]
  /** what each frame's last write would have to say about its components */
  issues: Record<string, { code: string; message: string }[]>
  /** pages it would add to the canvas (a Components page), which the server keeps */
  pages: string[]
  /** the components whose frames the server would queue to follow them (on this canvas a
   *  frame follows when it is read) */
  queued: string[]
  /** the definitions it would save, by id, and themselves unless `tooLarge` */
  savedIds: string[]
  saved?: Json[]
  /** what it took from the workspace libraries, when anything */
  library?: DryRunLibraryEffects
  /** how many written frames were left off the end of `frames` for size */
  omitted: number
  /** everything together is more than one answer carries (`RENDERED_ANSWER_CHARS`): the
   *  documents and definitions are left out, their sizes and ids answered */
  tooLarge: boolean
}

function libraryFieldsOf(command: DryRunCommand): LibraryFields {
  const { libraryChecked, library } = command as DryRunLibraryFields
  return { ...(libraryChecked === undefined ? {} : { libraryChecked }), ...asLibraryFields({ by: '', library }) }
}

/** Who a frame command writes as: a stamp of several element ids names nobody, as on the server. */
function writerOf(command: DryRunFrameMetaCommand): string {
  return 'by' in command ? command.by : ''
}

/** After a frame command, the tokens of what its writes took up from a library, created in the
 *  same transaction: what it took and created, when anything. */
function carryAfterWrites(
  db: SqlDatabase,
  store: ActorCommandStore,
  settings: DryRunSettings,
  options: WriteStoreOptions,
  by: string,
): DryRunLibraryEffects | undefined {
  const adopted = store.adoptedInWrites.map((def) => def.id)
  if (!adopted.length) return undefined
  const { created, restyled } = carryLibraryTokensIn(
    db,
    store.canvasId,
    settings,
    by,
    options,
    store.supplies().tokens,
    store.adoptedInWrites,
    store.library,
    Date.now,
  )
  return { adopted, carried: created, ...(restyled.length ? { restyled } : {}) }
}

/** What a frame's documents come to once the carry's restyle has run: the restyled frame where
 *  it rewrote this one, as it left it. */
function afterCarry(frameId: string, library: DryRunLibraryEffects | undefined): DryRunRestyledFrame | undefined {
  return library?.restyled?.find((entry) => entry.frame.id === frameId)
}

/** The carry's effects without the restyled frames' documents: what an answer too large for
 *  them carries. */
function sizesOnly(library: DryRunLibraryEffects | undefined): DryRunLibraryEffects | undefined {
  if (!library?.restyled) return library
  return {
    ...library,
    restyled: library.restyled.map(({ frame, htmlLength, storedLength }) => ({ frame, htmlLength, storedLength })),
  }
}

/* ------------------------------------------------------------------ */
/* Stream commands in a dry run (shared/streamCommands.ts)             */
/* ------------------------------------------------------------------ */

/** Who streams (shared/types.ts `Actor`): the room's attribution, a name at least. */
export type DryRunStreamWriter = {
  name: string
  kind?: 'user' | 'agent'
  color?: string
  clientId?: string
  owner?: string
  brand?: string
}

/** What a component issue is about (shared/components.ts `ComponentIssueCode`, the same list:
 *  actors/actorCommandStore.ts fails type-checking when they part). */
export type DryRunIssueCode =
  | 'unknown_component'
  | 'deleted_component'
  | 'unknown_prop'
  | 'invalid_prop_value'
  | 'nesting_cycle'
  | 'unknown_main'
  | 'instance_removed'
  | 'too_deep'
  | 'library_ambiguous'
  | 'ignored_attribute'
  | 'css_not_kept'
  | 'css_unmatched'
  | 'css_not_read'
  | 'empty_template'
  | 'unclosed_use'
  | 'binding_carried'
  | 'prop_unbound'

/** A stream as the server holds it (shared/streamCommands.ts `StreamRecord`). */
export type DryRunStream = {
  actor: DryRunStreamWriter
  escaped: boolean
  lastActivity: number
  /** the design the stream replaced: only a chunk's inline-data guard reads it, so it may be
   *  left out once the actor holds the stream (then the actor's is kept) */
  base?: string
  tail: string
  issues: { code: DryRunIssueCode; message: string }[]
  renames: { kind: 'token' | 'theme'; from: string; to: string }[]
}

/** The stream commands (shared/streamCommands.ts `StreamCommand`, field for field). `stream`:
 *  the frame's stream as the server holds it, kept in place of this actor's row before the
 *  command runs (null: none is open); left out, the row is read. */
/** A stream the server holds, by the frame it is open into (`DryRunSettings.streams`). */
export type DryRunCarriedStream = DryRunStream & { frameId: string }

export type DryRunStreamCommand =
  | ({
      type: 'append-frame-html'
      frameId: string
      chunk: string
      actor: DryRunStreamWriter
      start?: boolean
      done?: boolean
      ifUpdatedAt?: number
      inline?: InlineSurface
      stream?: DryRunStream | null
    } & DryRunLibraryFields)
  | ({
      type: 'settle-stream'
      frameId: string
      lastActivity: number
      stream?: DryRunStream | null
    } & DryRunLibraryFields)
  | ({
      type: 'close-stream'
      frameId: string
      lastActivity: number
      stream?: DryRunStream | null
    } & DryRunLibraryFields)

/** What a stream command would commit. `applied: false`: a settle or close of a stream that
 *  is not the one found idle, which writes nothing (the server's entry answers false). */
export type DryRunStreamAnswer = {
  ok: true
  kind: 'stream'
  revision: number
  applied: boolean
  /** the frame's fields as the command would leave them; absent when the frame is gone */
  frame?: Omit<ActorFrame, 'html'>
  /** how many times it would write the frame (a chunk, then its close) */
  writes: number
  /** its HTML as memory would hold it and as stored (null: not written): their lengths
   *  always, themselves unless `tooLarge` */
  htmlLength?: number
  storedLength: number | null
  html?: string
  stored?: string | null
  issues: { code: string; message: string }[]
  changed: string[]
  moved: string[]
  /** components the chunk took up from the workspace library (what the server attached) */
  adopted: string[]
  savedIds: string[]
  saved?: Json[]
  /** what it took from the workspace libraries and the tokens it created, when anything */
  library?: DryRunLibraryEffects
  /** the chunk opened the stream */
  started: boolean
  /** the stream as the command would leave it, null once closed; its `base` (the design it
   *  replaced, a whole document) as its length and a SHA-256 hash, never the text */
  stream: (Omit<DryRunStream, 'base'> & { baseLength: number; baseHash: string }) | null
  /** the documents and the definitions together are more than one answer carries
   *  (`RENDERED_ANSWER_CHARS`): only their sizes and ids are answered */
  tooLarge: boolean
}

function isDryStreamCommand(command: DryRunCommand): command is DryRunStreamCommand {
  return isStreamCommand(command)
}

/** A stream command run over the actor's rows, answered as the dry run answers it. */
function dryStreamRun(
  db: SqlDatabase,
  canvasId: string,
  revision: number,
  command: DryRunStreamCommand,
  settings: DryRunSettings,
  options: WriteStoreOptions,
): DryRunAnswer {
  const store = new ActorStreamStore(db, canvasId, settings, options, libraryFieldsOf(command))
  const outcome = runStreamCommand(store, command)
  if (store.needs.size) return needsAnswer(revision, store.needs)
  const by = command.type === 'append-frame-html' ? command.actor.name : (command.stream?.actor.name ?? '')
  const library = outcome.ok ? carryAfterWrites(db, store, settings, options, by) : undefined
  return streamAnswer(revision, outcome, store.saved, library)
}

/** A stream command's outcome as the dry run answers it. Everything it carries counts toward
 *  `tooLarge`; past an answer, the documents, the stream's base and the definitions are left
 *  out and only their sizes and ids answered. The rest is small (the stream's tail is a few
 *  thousand characters at most). */
function streamAnswer(
  revision: number,
  outcome: StreamCommandOutcome,
  saved: readonly ComponentDef[],
  library?: DryRunLibraryEffects,
): DryRunAnswer {
  if (!outcome.ok) {
    if ('missing' in outcome) return { ok: false, revision, refusal: { kind: 'missing' } }
    if ('conflict' in outcome)
      return { ok: false, revision, refusal: { kind: 'conflict', updatedAt: outcome.conflict.updatedAt } }
    const found = outcome.inline.map(({ mime, bytes }) => ({ mime, bytes }))
    return { ok: false, revision, refusal: { kind: 'inline', found, completes: outcome.completes } }
  }
  const ids = (defs: readonly ComponentDef[]) => defs.map((def) => def.id)
  const definitions = saved.map((def) => ({ ...def }) as unknown as Json)
  const { frame, stream } = outcome
  const fields = frame && (({ html: _html, rendered: _rendered, ...rest }) => rest)(frame)
  const kept = stream && {
    actor: { ...stream.actor },
    escaped: stream.escaped,
    lastActivity: stream.lastActivity,
    tail: stream.tail,
    issues: stream.issues.map(({ code, message }) => ({ code, message })),
    renames: stream.renames.map((rename) => ({ ...rename })),
    ...baseDigest(stream.base),
  }
  const carried = {
    ok: true as const,
    kind: 'stream' as const,
    revision,
    applied: outcome.applied,
    ...(fields ? { frame: fields, htmlLength: frame.html.length } : {}),
    writes: outcome.writes,
    storedLength: outcome.stored?.length ?? null,
    issues: outcome.issues.map(({ code, message }) => ({ code, message })),
    changed: ids(outcome.changed),
    moved: ids(outcome.moved),
    adopted: ids(outcome.adopted),
    savedIds: ids(saved),
    ...(library ? { library } : {}),
    started: outcome.started,
    stream: kept,
  }
  const documents = (frame?.html.length ?? 0) + (outcome.stored?.length ?? 0) + JSON.stringify(definitions).length
  const tooLarge = JSON.stringify(carried).length + documents > RENDERED_ANSWER_CHARS
  if (tooLarge) return { ...carried, tooLarge }
  return {
    ...carried,
    ...(frame ? { html: frame.html } : {}),
    stored: outcome.stored,
    saved: definitions,
    tooLarge,
  }
}

/** How a dry run leaves its transaction: thrown, so everything in it is rolled back. */
class DryRun extends Error {}

/** What a caller may set for one `renderedFrames` call: the parse budget each frame is
 *  rendered on, in place of the defaults (shared/parseBudget.ts), so a server can hand over
 *  the limits its own environment sets. At most 1024 MB and 30000 ms: more, or 0 (the
 *  server's "no limit"), is that most. */
export type RenderOptions = { parseMb?: number; parseMs?: number }

/** What `renderedFrames` answers. */
export type RenderedFrames = {
  /** the actor's revision when the frames were read */
  revision: number
  /** how many component definitions the actor holds, which the frames were rendered from */
  components: number
  /** the frames that fitted, rendered, in the order asked */
  frames: ActorFrame[]
  /** ids asked for and not answered, since the answer was full: ask for them again */
  remaining: string[]
  /** frames in `frames` that could not be rendered in full, and why: one whose rendering
   *  threw or went over its parse budget is answered with its references as placeholders
   *  (as stored, should that fail too); one whose written-out instances could not be
   *  brought up to their components is answered with those as they were stored */
  failed: RenderFailure[]
  /** frames in `frames` answered with a reference kept as a placeholder, since no
   *  definition here renders it: the component is gone, or this actor does not have it */
  lost: string[]
}

export type RenderFailure = { id: string; message: string }

/** A frame rendered: why not in full when it was not (and whether that was the parse budget), and how many references it kept as placeholders. */
type Rendered = { frame: ActorFrame; failure?: string; overBudget?: true; lost?: number }

/** What an empty actor is filled with (`seed`): a copied canvas, whole or one part of it. */
export type ActorSeed = {
  frames: ActorFrame[]
  components: ActorComponent[]
  /** earlier revisions of components, theirs in this part or an earlier one */
  revisions: ActorRevision[]
  tokens: ActorToken[]
  /** canvas settings by key: the token themes */
  settings: Record<string, unknown>
}

/** Which seed a part belongs to, and whether it is the last. */
export type SeedOptions = { seedId: string; done: boolean }

/** What a seed part did: the revision it left (1 after the last part). `refused`: the actor
 *  already held something, and nothing was written. */
export type SeedResult = { revision: number; refused?: 'not-empty' }

/** Why a command was not run: its request id was already used for another command. */
export type WriteRefusal = { kind: 'request' }

/** A browser's socket messages: the index, a read, an edit (`ifUpdatedAt`: a version-checked
 *  save). */
export type FrameCommand =
  | { type: 'index' }
  | { type: 'read'; readId: string; ids: string[] }
  | { type: 'views'; readId: string; ids: string[]; whole?: true }
  | { type: 'edit'; frameId: string; patch: ActorEditPatch; requestId: string; ifUpdatedAt?: number }

/** What a browser may change directly (shared/actorEdits.ts `ACTOR_EDIT_FIELDS`). Pages, sign-off
 *  and everything else go through the app API, which holds the canvas's page list current. */
export type ActorEditPatch = Partial<
  Pick<ActorFrame, 'name' | 'x' | 'y' | 'width' | 'height' | 'html' | 'hidden' | 'locked' | 'z'>
> & { rotation?: number | null }

/** A frame as an edit left it: its HTML as memory holds it, left out when it could not be read
 *  back (the browser keeps its own copy). */
export type EditedFrame = Omit<ActorFrame, 'html'> & { html?: string }

/** A browser's edit the actor ran and committed, answered to that browser
 *  alone with the frame as memory holds it (its source, instances written out). `repeated`: the
 *  edit was committed under this request id before (its answer was lost), and not run again; the
 *  frame is as it now stands. `frame` is left out only when the frame is gone. */
export type EditAnswer = {
  type: 'edited'
  requestId: string
  revision: number
  repeated?: true
  frame?: EditedFrame
}

/** A browser's edit as the server forwards it (`browserEdit`): the edit, its request id, and who
 *  made it, as its socket would have said. */
export type BrowserEditRequest = {
  frameId: string
  patch: ActorEditPatch
  requestId: string
  ifUpdatedAt?: number
  by: Attribution
}

/** What `editAsCommand` answers: the reply, and the event the edit committed as (none for one
 *  that committed nothing). */
export type BrowserEditDone = { reply: EditAnswer | EditError; event?: CommittedWrite }

/** A frame as a browser's edit replaced it (`replacedHtml`): its stored HTML and what a version
 *  records of it. */
export type ReplacedHtml = {
  frameId: string
  html: string
  width: number
  height: number
  updatedAt: number
  updatedBy: string
}

/** What `browserEdit` answers. */
export type BrowserEditResult = BrowserEditDone

export type PendingPropertyVersion = ReplacedHtml & { requestId: string }

export type ActorPropertyResult =
  | { kind: 'invalid' | 'unsupported' | 'conflict' | 'pending'; reason?: string }
  | {
      kind: 'committed' | 'repeated'
      version: number
      changed: boolean
      event?: CommittedWrite
      reference?: { before: string; after: string; baseVersion: number }
    }

/** What a browser does with an edit the actor did not take: `conflict`,
 *  take the frame as it now stands (`EditError.frame`), as the app API's 409 answers; anything
 *  else, save it through the app API. `needs`: it names components a workspace library may
 *  publish (`names`), which the server resolves; `unconfigured`: the server has not sent its
 *  settings yet; `definitions`: it would save a component definition;
 *  `refused`: anything else. */
export type EditErrorCode = 'conflict' | 'needs' | 'unconfigured' | 'definitions' | 'refused'

/** What `configure` carries beside the settings: a version, larger for newer settings. */
export type ConfigureOptions = { version: number }

/** The version the actor now holds and whether it is the one sent (`kept`: false when it held
 *  that version or a newer one already, and the settings sent were not taken). A sender whose
 *  settings were not kept sends them again above the version held. */
export type ConfigureResult = { version: number; kept: boolean }

/** The settings a browser's edit runs with, as the server last sent them (`configure`). */
export type HeldEditSettings = { version: number; settings: DryRunSettings }

/** One frame in the index: its version, and its stored HTML's size in bytes (never below its
 *  length in characters), for sizing reads. */
export type FrameEntry = { id: string; updatedAt: number; htmlLength: number }

export type FramesIndex = { type: 'frames-index'; revision: number; frames: FrameEntry[] }

/** What a socket's `read` answers (step 7a): the frames rendered, in the order asked, those that
 *  did not fit to ask for again, and which of them have a stream open (a partial document). */
export type FramesRead = {
  type: 'frames-read'
  readId: string
  revision: number
  frames: ActorFrame[]
  remaining: string[]
  streaming: string[]
  /** of `frames`, those that could not be rendered in full (placeholders, or as stored) */
  failed: string[]
  /** of `frames`, those answered with a reference no definition here renders */
  lost: string[]
  /** how many definitions the frames were rendered from */
  components: number
  /** the read failed: nothing was answered, ask again */
  error?: string
}

/** A frame as a browser is sent it, in the form of the server's own views (shared/frameViews.ts `FrameView`): its
 *  source and the digest of what that renders, or its HTML. `unavailable`: only the server can show it (it has a
 *  stream open, or could not be rendered in full). */
export type ActorView =
  | { frameId: string; kind: 'missing' | 'unavailable' | 'too-large' }
  | { frameId: string; updatedAt: number; kind: 'source'; source: string; digest: string }
  | { frameId: string; updatedAt: number; kind: 'expanded'; html: string }

/** The answer to a browser's `views`: the first of the frames asked for, in that order. The rest are asked for again. */
export type ViewsRead = {
  type: 'views-read'
  readId: string
  views: ActorView[]
  /** the read failed: nothing was answered */
  error?: string
}

/**
 * A write the actor committed, pushed to every socket (`committed`), small at any size: the
 * revision, who wrote it (a command the server sent, by its request id, or a browser's edit the
 * actor ran as a command itself, step 5b), each frame it created, changed or deleted with its
 * version and whether its HTML changed, the frames whose design changed and the activity lines.
 * Never a document: for a command the server has `run`'s own answer; for a browser's edit, or a
 * command whose answer was lost, it reads the frames with `renderedFrames`. The server applies
 * it through the same feeder as a `run` answer, once per revision.
 */
export type CommittedWrite = {
  type: 'committed-write'
  revision: number
  source:
    | { kind: 'command'; requestId: string }
    | { kind: 'browser'; requestId: string; by: Attribution; property?: true }
  frames: CommittedFrame[]
  designChanged: string[]
  activity: string[]
}

/** A frame a committed write created, changed or deleted: its version after it (none when
 *  deleted), and whether its HTML changed. */
export type CommittedFrame = {
  id: string
  change: 'created' | 'updated' | 'deleted'
  updatedAt?: number
  /** A fields-only update keeps the HTML of exactly this preceding version. */
  previousUpdatedAt?: number
  htmlChanged: boolean
  /** a browser's edit (step 5b): the frame's fields after it, never its document, so the server
   *  reads the document only where the HTML changed */
  after?: Omit<ActorFrame, 'html'>
}

export type FramesEvent = CommittedWrite

/** What a command run for real carries beside the command (`run`). */
export type RunOptions = {
  /** names the command, so a repeat of it (its answer lost on the way) is not run twice */
  requestId: string
}

/** One frame a committed command created, changed or deleted, against its row before the
 *  command. `replaced`: the stored HTML its write replaced, while the answer had room
 *  (`replacedLength` always, where the HTML changed). */
export type RunFrameEffect = {
  id: string
  change: 'created' | 'updated' | 'deleted'
  before?: Omit<ActorFrame, 'html'>
  after?: Omit<ActorFrame, 'html'>
  htmlChanged: boolean
  replacedLength?: number
  replaced?: string
}

/** What the server files from a committed command (.context/plans/actor-owns-writes.md,
 *  Decisions: best effort, in Postgres). */
export type RunEffects = {
  frames: RunFrameEffect[]
  /** frames whose HTML or size changed: the server withdraws their sign-off */
  designChanged: string[]
  /** lines for the activity feed the command's own code said (a component made, …) */
  activity: string[]
  /** a replaced document was left out for size (`replacedLength` only) */
  replacedLeftOut: boolean
}

/** What `run` answers: refused, nothing written (its request id was used for another command); or the command's
 *  answer, as `dryRun` answers it, committed (`committed`, with what to file) or not (a refusal
 *  of the command's own, or `needs`), at the revision it left. `repeated`: the answer a command
 *  committed under this request id the first time, not run again. */
export type RunResult =
  | { revision: number; refused: WriteRefusal }
  | { revision: number; answer: DryRunAnswer; committed: false }
  | { revision: number; answer: DryRunAnswer; committed: true; effects: RunEffects; repeated?: true }

/** Who a socket is for and what it may do, fixed when its grant is made. Every socket opens on
 *  the index. */
export type SocketMetadata = { by: Attribution; readOnly: boolean; accessVersion: number }

/** A browser's edit not taken, with a `code` (`EditErrorCode`). */
export type EditError = {
  type: 'error'
  requestId: string
  message: string
  code?: EditErrorCode
  /** `conflict`: the frame as it now stands, as memory holds it (its fields alone when it could
   *  not be read back) */
  frame?: EditedFrame
  /** `needs`: the names the canvas lacks */
  names?: string[]
}
type Orm = DurableActorsDatabase<typeof schema>
const {
  frames,
  components,
  componentRevisions,
  designTokens,
  canvasSettings,
  writeRequests,
  streams,
  browserEdits,
  propertyEdits,
  propertyHistory,
  replacedHtml,
  frameDigests,
} = schema
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)

/* Content is checked like a frame (`validFrame`): what is wrong is said by name, where a
   constraint would fail the whole seed with a message about a column. */
function validComponent(component: ActorComponent): ActorComponent {
  if (typeof component?.id !== 'string' || !component.id) throw new Error('Invalid component id')
  if (!Number.isInteger(component.rev)) throw new Error('Invalid component revision')
  if (!Number.isFinite(component.updatedAt)) throw new Error('Invalid component version')
  if (!isObject(component.def)) throw new Error('Invalid component definition')
  return { id: component.id, rev: component.rev, updatedAt: component.updatedAt, def: component.def }
}

function validRevision(revision: ActorRevision, componentId: string): ActorRevision {
  if (revision?.componentId !== componentId) throw new Error('A revision of another component')
  if (!Number.isInteger(revision.rev)) throw new Error('Invalid revision number')
  if (!isObject(revision.snapshot)) throw new Error('Invalid revision')
  return { componentId, rev: revision.rev, snapshot: revision.snapshot }
}

function validToken(token: ActorToken): ActorToken {
  if (typeof token?.name !== 'string' || !token.name) throw new Error('Invalid token name')
  if (!Number.isFinite(token.order)) throw new Error('Invalid token order')
  if (!Number.isFinite(token.updatedAt)) throw new Error('Invalid token version')
  if (!isObject(token.token)) throw new Error('Invalid token')
  return { name: token.name, order: token.order, updatedAt: token.updatedAt, token: token.token }
}

/* How many commands' request ids are remembered at most, for how long, and how many characters
   of their answers in all (the newest is kept whatever its size). A repeat comes within
   seconds of its first try; the bounds only keep the table small. */
const KEPT_REQUESTS = 100
const KEPT_REQUEST_MS = 24 * 60 * 60 * 1000
const KEPT_REQUEST_CHARS = 8_000_000

/** A hash of a command or an edit, to tell a repeat of it from another under the same request
 *  id: cyrb53 twice with two seeds, 106 bits as hex. Not cryptographic, and not meant to be:
 *  it only tells a caller's own requests apart. Pure, since the actor's runtime is not Node. */
function hashOf(text: string): string {
  const cyrb53 = (seed: number) => {
    let h1 = 0xdeadbeef ^ seed
    let h2 = 0x41c6ce57 ^ seed
    for (let at = 0; at < text.length; at++) {
      const code = text.charCodeAt(at)
      h1 = Math.imul(h1 ^ code, 2654435761)
      h2 = Math.imul(h2 ^ code, 1597334677)
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, '0')
  }
  return `${cyrb53(0)}${cyrb53(0x9e3779b9)}`
}

/** JSON with every object's keys in order: the same text for the same value, however it was
 *  built, so a request's hash does not depend on the order its fields were set in. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    inner && typeof inner === 'object' && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner as Json).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : inner,
  )
}

/** How a command files design history: a stream's chunk none, its close from the stream's
 *  base, any other write from the HTML it replaced (actors/actorRuns.ts). */
function versioningOf(command: DryRunCommand): Versioning {
  if (command.type === 'append-frame-html')
    return command.done ? { kind: 'stream-close', frameId: command.frameId } : { kind: 'stream-chunk' }
  if (command.type === 'settle-stream' || command.type === 'close-stream')
    return { kind: 'stream-close', frameId: command.frameId }
  return { kind: 'write' }
}

/** The small event a committed write is pushed to every socket as. */
function committedEvent(revision: number, source: CommittedWrite['source'], effects: RunEffects): CommittedWrite {
  return {
    type: 'committed-write',
    revision,
    source,
    frames: effects.frames.map(({ id, change, before, after, htmlChanged }) => ({
      id,
      change,
      ...(after ? { updatedAt: after.updatedAt } : {}),
      ...(change === 'updated' && !htmlChanged && before ? { previousUpdatedAt: before.updatedAt } : {}),
      htmlChanged,
    })),
    designChanged: effects.designChanged,
    activity: effects.activity,
  }
}

function validRequestId(requestId: unknown): string | undefined {
  if (requestId === undefined) return undefined
  if (typeof requestId !== 'string' || !requestId || requestId.length > 200) throw new Error('Invalid request id')
  return requestId
}

/** most frames one socket `read` may name (a page's worth and then some) */
const MAX_SOCKET_READ_IDS = 1000

/** ids bound in one statement that reads no HTML */
const INDEX_ROWS = 200

/** about how much stored HTML one step of a rendered read takes from SQLite, in bytes */
const READ_STEP_CHARS = 500_000

/* `setTimeout`, which every runtime has: the actor used no other timer before this */
const nextTurn = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

/* What one piece of work here may hand the parser and spend in it (a frame rendered, a
   write prepared): the limits of one operation on the server by default
   (shared/parseBudget.ts: 96 MB, 2000 ms). The engine in this process parses through it;
   this module is an actor's entry and nothing else may load it beside another host's
   (`setEngineParsers` refuses a second one). */
const budget = parseBudget()
setEngineParsers(budget.parsers)

/* A read here writes nothing back, so the same stored frame says the same thing on every
   read: each is logged once while the actor is awake (a lost reference and a revived
   definition once per component, anything else once per frame). */
const said = new Set<string>()
const sayOnce: WakeNotify = (where, notice) => {
  const about = notice.kind === 'lost' || notice.kind === 'revived' ? notice.id : where
  const key = `${notice.kind} ${about}`
  if (said.has(key)) return
  if (said.size >= 1000) said.clear()
  said.add(key)
  logWake(where, notice)
}

/** One stored frame rendered, as the server reads it (`readStored`). */
function render(frame: ActorFrame, defs: readonly ComponentDef[], limits: ParseLimits): Rendered {
  const where = `canvas ${frame.canvasId} frame ${frame.id}`
  const read = readStored(frame.html, defs, where, { budget, limits, notify: sayOnce })
  return {
    frame: { ...frame, html: read.html },
    ...(read.failure === undefined ? {} : { failure: read.failure }),
    ...(read.overBudget ? { overBudget: true as const } : {}),
    ...(read.lost ? { lost: read.lost } : {}),
  }
}

/**
 * A command run over the actor's rows, inside the caller's transaction, and answered as
 * `dryRun` answers it (at `revision`): the one body `dryRun` and `run` share. The ids it mints
 * are drawn from the server's seed when it sent one, the whole command is one piece of work on
 * one parse budget, and the frames it only looks into are rendered apart from it on one more
 * budget of the same limits between them.
 */
function answerCommand(
  db: SqlDatabase,
  canvasId: string,
  revision: number,
  checked: DryRunCommand,
  settings: DryRunSettings,
  definitions: ActorDefinitions,
  usage: ActorUsage,
): DryRunAnswer {
  const limits = parseLimits(settings)
  const answer = withIdStream(settings.seed, () =>
    budget.run(
      () =>
        refusedAs(revision, () => {
          const options = { definitions, budget, otherLimits: limits }
          if (isDryTokenCommand(checked)) return dryTokenRun(db, canvasId, revision, checked, settings, options)
          if (isDryComponentCommand(checked) || isDryLibraryCommand(checked))
            return dryComponentRun(db, canvasId, revision, checked, settings, { ...options, usage })
          if (isDryStreamCommand(checked)) return dryStreamRun(db, canvasId, revision, checked, settings, options)
          const store = new ActorCommandStore(db, canvasId, settings, options, libraryFieldsOf(checked))
          if (isDryFrameMetaCommand(checked)) {
            const outcome = runFrameMetaCommand(store, checked)
            if (store.needs.size) return needsAnswer(revision, store.needs)
            const library = outcome.ok ? carryAfterWrites(db, store, settings, options, writerOf(checked)) : undefined
            return framesAnswer(revision, outcome, store.saved, library)
          }
          const outcome = runFrameCommand(store, checked)
          if (store.needs.size) return needsAnswer(revision, store.needs)
          const library = outcome.ok ? carryAfterWrites(db, store, settings, options, checked.by) : undefined
          return boundedAnswer(revision, outcome, store, library)
        }),
      limits,
    ),
  )
  return withCarriedTokens(db, answer)
}

/** An agent's write refused for what it would leave behind (shared/writeRefusal.ts): answered
 *  as a refusal, so the transaction rolls back and the server says the same to the agent. */
function refusedAs(revision: number, run: () => DryRunAnswer): DryRunAnswer {
  try {
    return run()
  } catch (error) {
    if (!(error instanceof WriteRefusedError)) throw error
    const { message, abandoned } = error
    return { ok: false, revision, refusal: { kind: 'refused', message, ...(abandoned ? { abandoned } : {}) } }
  }
}

/** An answer that carried a library's tokens along, with every token of the canvas as the
 *  command left them (`DryRunLibraryEffects.tokens`), so the server need not ask again. */
function withCarriedTokens(db: SqlDatabase, answer: DryRunAnswer): DryRunAnswer {
  if (!answer.ok || !('library' in answer) || !answer.library?.carried.length) return answer
  const tokens = designTokenTexts(db).map((text) => JSON.parse(text) as Json)
  return { ...answer, library: { ...answer.library, tokens } } as DryRunAnswer
}

/** A command and its settings as the server sends them: of their shape, or refused with an
 *  error saying what is wrong, before the transaction opens (shared/frameCommands.ts,
 *  actors/actorCommandStore.ts). */
function validDryRun(command: DryRunCommand, settings: DryRunSettings): DryRunCommand {
  checkDryRun(command, settings)
  return command
}

function isDryFrameMetaCommand(command: DryRunCommand): command is DryRunFrameMetaCommand {
  return isFrameMetaCommand(command)
}

/**
 * A command beyond a frame's HTML as the dry run answers it. Everything it carries counts
 * toward `tooLarge`: the frames, the deletion, the stamps, the issues and ids, and the
 * documents (the HTML written, the HTML a restore replaced) and definitions. When the whole
 * is more than one answer carries, the documents and definitions are left out and only their
 * sizes and ids answered. The rest is always carried: the command's own limits bound it
 * (`MAX_STACK_WRITES` frames, `MAX_STAMPS_PER_WRITE` stamps), well under an answer.
 */
function framesAnswer(
  revision: number,
  outcome: FrameMetaOutcome,
  saved: readonly ComponentDef[],
  library?: DryRunLibraryEffects,
): DryRunAnswer {
  if (!outcome.ok) return { ok: false, revision, refusal: refusalOf(outcome) }
  const definitions = saved.map((def) => ({ ...def }) as unknown as Json)
  const { replaced } = outcome
  /* the HTML it writes (a restore, a stamp), as the carry's restyle leaves it where it rewrote it */
  const own = outcome.html && outcome.frames[0] ? afterCarry(outcome.frames[0].id, library) : undefined
  const html =
    own?.html !== undefined && own.stored !== undefined ? { html: own.html, stored: own.stored } : outcome.html
  const ids = (defs: readonly ComponentDef[]) => defs.map((def) => def.id)
  const carried = {
    ok: true as const,
    kind: 'frames' as const,
    revision,
    /* each frame as the command leaves it, restyled by the carry where the carry rewrote it */
    frames: outcome.frames.map((frame) => {
      const restyled = afterCarry(frame.id, library)
      return restyled ? { ...frame, ...restyled.frame } : frame
    }),
    wrote: outcome.wrote,
    ...(outcome.deleted ? { deleted: outcome.deleted } : {}),
    ...(html ? { htmlLength: html.html.length, storedLength: html.stored.length } : {}),
    ...(replaced
      ? { replaced: { width: replaced.width, height: replaced.height, htmlLength: replaced.html.length } }
      : {}),
    issues: outcome.issues.map(({ code, message }) => ({ code, message })),
    changed: ids(outcome.changed),
    moved: ids(outcome.moved),
    savedIds: ids(saved),
    ...(library ? { library } : {}),
    ...(outcome.elementId === undefined ? {} : { elementId: outcome.elementId }),
    ...(outcome.stamps
      ? {
          stamps: outcome.stamps.map((stamp) =>
            'error' in stamp
              ? { error: stamp.error instanceof Error ? stamp.error.message : String(stamp.error) }
              : stamp,
          ),
        }
      : {}),
  }
  const documents =
    (html ? html.html.length + html.stored.length : 0) +
    (replaced?.html.length ?? 0) +
    JSON.stringify(definitions).length
  const tooLarge = JSON.stringify(carried).length + documents > RENDERED_ANSWER_CHARS
  if (tooLarge) return { ...carried, tooLarge }
  return {
    ...carried,
    ...(html ? { html: html.html, stored: html.stored } : {}),
    ...(replaced && carried.replaced ? { replaced: { ...carried.replaced, html: replaced.html } } : {}),
    saved: definitions,
    tooLarge,
  }
}

/** A command's outcome as the dry run answers it: whole while it fits an answer. */
function boundedAnswer(
  revision: number,
  outcome: FrameCommandOutcome,
  store: ActorCommandStore,
  library?: DryRunLibraryEffects,
): DryRunAnswer {
  if (!outcome.ok) return { ok: false, revision, refusal: refusalOf(outcome) }
  const { saved } = store
  const { html: written = store.readHtml(outcome.frame.id) ?? '', ...fields } = outcome.frame
  /* the frame as the command leaves it: restyled by the carry where the carry rewrote it */
  const restyled = afterCarry(fields.id, library)
  const frame = restyled ? { ...fields, ...restyled.frame } : fields
  const html = restyled ? restyled.html : written
  const stored = restyled ? restyled.stored : outcome.stored
  const htmlLength = restyled ? restyled.htmlLength : written.length
  const storedLength = restyled ? restyled.storedLength : (outcome.stored?.length ?? null)
  const definitions = saved.map((def) => ({ ...def }) as unknown as Json)
  const size =
    htmlLength + (storedLength ?? 0) + JSON.stringify(definitions).length + JSON.stringify(library ?? {}).length
  const tooLarge = html === undefined || size > RENDERED_ANSWER_CHARS
  const ids = (defs: readonly ComponentDef[]) => defs.map((def) => def.id)
  const effects = tooLarge ? sizesOnly(library) : library
  return {
    ok: true,
    revision,
    frame,
    htmlLength,
    storedLength,
    ...(tooLarge ? {} : { html, stored, saved: definitions }),
    issues: outcome.issues.map(({ code, message }) => ({ code, message })),
    changed: ids(outcome.changed),
    moved: ids(outcome.moved),
    savedIds: ids(saved),
    repaired: outcome.repaired,
    ...(effects ? { library: effects } : {}),
    tooLarge,
  }
}

/** A browser's edit the command refused, as that browser is answered (`editAsCommand`). */
function browserRefusal(requestId: string, refusal: DryRunRefusal): EditError {
  const refuse = (code: EditErrorCode, message: string, more: Partial<EditError> = {}): EditError => ({
    type: 'error',
    requestId,
    code,
    message,
    ...more,
  })
  if (refusal.kind === 'conflict') return refuse('conflict', 'The frame changed since it was read')
  if (refusal.kind === 'needs')
    return refuse('needs', 'The edit names components the canvas does not have', { names: refusal.names })
  if (refusal.kind === 'missing') return refuse('refused', 'Frame not found')
  return refuse('refused', `The edit was refused (${refusal.kind})`)
}

/** The event a committed browser edit is pushed to every socket as: small, never a document. */
function browserCommitted(revision: number, requestId: string, by: Attribution, effects: RunEffects): CommittedWrite {
  const event = committedEvent(revision, { kind: 'browser', requestId, by }, effects)
  /* a browser's edit has no reply the server reads: each frame's fields ride the event (never a
     document), so the server reads a document only where the HTML changed */
  const after = new Map(effects.frames.map((effect) => [effect.id, effect.after]))
  return {
    ...event,
    frames: event.frames.map((frame) => {
      const fields = after.get(frame.id)
      return fields ? { ...frame, after: fields } : frame
    }),
  }
}

/** A browser edit checked and brought to the form it is run and kept in: its request id, the
 *  patch with its rotation normalised (null or 0 straightens, as the app API's route takes it),
 *  and a hash of it; or the reply refusing it. */
type PreparedEditOk = {
  id: string
  frameId: string
  patch: DryRunFramePatch
  ifUpdatedAt?: number
  editHash: string
}
type PreparedEdit = PreparedEditOk | { reply: EditError }

function preparedEdit(request: BrowserEditRequest): PreparedEdit {
  const refuse = (message: string): PreparedEdit => ({
    reply: { type: 'error', requestId: String(request?.requestId), code: 'refused', message },
  })
  let id: string | undefined
  try {
    id = validRequestId(request?.requestId)
  } catch {
    id = undefined
  }
  if (!id) return refuse('An edit needs a request id')
  const given = isObject(request.patch) ? request.patch : {}
  if (!onlyFields(given, ACTOR_EDIT_FIELDS)) {
    const unknown = Object.keys(given).find((key) => !(ACTOR_EDIT_FIELDS as readonly string[]).includes(key))
    return refuse(`${unknown} changes go through the app API`)
  }
  const patch: DryRunFramePatch = { ...(given as DryRunFramePatch) }
  if ('rotation' in given) patch.rotation = normalizeRotation(given.rotation) ?? 0
  const { frameId, ifUpdatedAt } = request
  const editHash = hashOf(`edit:${canonicalJson([frameId, patch, ifUpdatedAt ?? null])}`)
  return { id, frameId, patch, editHash, ...(ifUpdatedAt === undefined ? {} : { ifUpdatedAt }) }
}

/* How many committed browser edits are kept by request id (for a day, `KEPT_REQUEST_MS`): a
   retry comes within seconds of the edit. */
const KEPT_BROWSER_EDITS = 500

/* The HTML browser edits replaced, kept by revision for the server to file their versions
   (`replacedHtml`): the newest entries up to this many, and up to this many characters in all.
   The follower asks within seconds of the commit; one past either bound files no version. */
const KEPT_REPLACED = 200
const KEPT_REPLACED_CHARS = 8_000_000

/** The checks the app's own frame routes make, and no more: a frame the app
 *  accepted and the actor refused would be retried forever and lost on restart. */
function validFrame(frame: ActorFrame): ActorFrame {
  if (typeof frame.html !== 'string') throw new Error('Invalid frame HTML')
  if (typeof frame.name !== 'string') throw new Error('Invalid frame name')
  if (![frame.x, frame.y, frame.width, frame.height].every(Number.isFinite)) throw new Error('Invalid frame geometry')
  if (frame.z != null && !Number.isFinite(frame.z)) throw new Error('Invalid frame stacking order')
  if (frame.rotation != null && !Number.isFinite(frame.rotation)) throw new Error('Invalid frame rotation')
  return frame
}

/** A frame's row, its fields stored as every frames table stores them (actors/actor-db/rows.ts). */
function toRow(frame: ActorFrame): typeof frames.$inferInsert {
  return { ...frameRowOf(frame), html: frame.html }
}

/** Frames leave out the flags they do not carry, as they do everywhere else. */
function toFrame(row: typeof frames.$inferSelect): ActorFrame {
  return normalizeFrameFields(row)
}
