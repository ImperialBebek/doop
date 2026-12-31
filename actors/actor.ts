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
  canvasSettingText,
  deleteCanvasSetting,
  fileFrameRefs,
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
 * Sole writer for this canvas's frames, components and tokens. A frame and the definitions it references must
 * commit together. The server owns pages, history and activity.
 */
/*
 * Stay warm between agent writes, often 20–45 seconds apart. A token rename can rewrite every frame and exceed
 * 512 MiB on a large canvas.
 */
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
  @Ephemeral private definitions: ActorDefinitions
  /* Save one overflow frame for the next batch. Frame or component writes invalidate it. */
  @Ephemeral private overflow: Rendered | null = null
  @Persisted private editSettings: HeldEditSettings | null = null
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
    /* a browser reading frames: any socket may, a read-only one included */
    if (command.type === 'read') return socket.send(await this.readForSocket(command))
    if (command.type === 'views') return this.answerViews(socket, command)
    return socket.send(await this.runBrowserEdit(socket.metadata, command))
  }

  /**
   * SQLite's octet_length reads the row header. Counting characters would scan each document.
   * UTF-8 bytes give a safe upper bound on UTF-16 units for batching.
   */
  async index(pages?: SectionCursor[]): Promise<FramesIndex> {
    const rows = await this.orm
      .select({ id: frames.id, updatedAt: frames.updatedAt, htmlLength: sql<number>`octet_length(${frames.html})` })
      .from(frames)
      .orderBy(sql`rowid`)
    const moves: SectionSnapshot[] = []
    if (pages?.length) {
      const held = new Map(pages.map(({ pageId, revision }) => [pageId, revision]))
      for (const { pageId, revision } of this.sectionPages()) {
        const current = held.get(pageId)
        if (current === undefined || current >= revision) continue
        const value = canvasSettingText(this.db, `sections:${pageId}`)
        if (value) moves.push(JSON.parse(value) as SectionSnapshot)
      }
    }
    return { type: 'frames-index', revision: this.revision, frames: rows, ...(moves.length && { moves }) }
  }

  private sectionPages() {
    return JSON.parse(canvasSettingText(this.db, 'sectionPages') ?? '[]') as SectionCursor[]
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
   * Budget expanded HTML in UTF-16 units. Always return the first available frame, even oversized, so callers
   * can make progress. Yield between frames and stop if the revision changes. Rendering never updates storage.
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
    /* Reuse only if the caller asks for the same version. */
    let ready = this.overflow && held.has(this.overflow.frame.id) ? this.overflow : null
    if (ready && held.get(ready.frame.id)?.updatedAt !== ready.frame.updatedAt) ready = this.overflow = null
    const sizeOf = (id: string) => (ready?.frame.id === id ? ready.frame.html.length : (held.get(id)?.length ?? 0))
    let chars = 0
    let at = 0
    reading: while (at < present.length) {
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
          if (this.revision !== revision) {
            this.overflow = null
            break reading
          }
        }
        const frame = stored.get(id)
        const rendered = ready?.frame.id === id ? ready : frame && render(frame, defs, limits)
        if (rendered) {
          if (answer.frames.length && chars + rendered.frame.html.length > RENDERED_ANSWER_CHARS) {
            /* A larger parse budget might succeed on retry, so never cache a budget failure. */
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

  /** Exercise the same transaction as run, then force a rollback. See .context/reference/actor-writes.md. */
  async dryRun(command: DryRunCommand, settings: DryRunSettings): Promise<DryRunAnswer> {
    const checked = validDryRun(command, settings)
    let answer: DryRunAnswer | undefined
    try {
      await this.db.transaction(async () => {
        answer = answerCommand(this.db, this.id, this.revision, checked, settings, this.definitions)
        throw new DryRun()
      })
    } catch (error) {
      if (!(error instanceof DryRun)) throw error
    }
    if (!answer) throw new Error('The command was not run')
    return answer
  }

  /**
   * Only successful commands commit. While a request ID is retained, a retry gets the original result without
   * documents. Reusing the ID with different inputs fails. Refusals leave the ID free for a corrected command.
   */
  async run(command: DryRunCommand, settings: DryRunSettings, options: RunOptions): Promise<RunResult> {
    const requestId = validRequestId(options?.requestId)
    if (requestId === undefined) throw new Error('A command needs a request id')
    const commandHash = hashOf(`run:${canonicalJson([command, settings])}`)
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
          () => answerCommand(this.db, this.id, next, checked, settings, this.definitions),
          (html) => (settings.compactFrames ? restingHtml(html, this.definitions.read()) : html),
        )
        if (!ran.answer.ok) {
          result = { revision: this.revision, answer: { ...ran.answer, revision: this.revision }, committed: false }
          throw new DryRun()
        }
        result = { revision: next, answer: ran.answer, committed: true, effects: ran.effects }
        if (checked.type === 'move-frames' && checked.sections !== undefined) {
          const { pageId, sections } = checked
          const kept: SectionCursor[] = [{ pageId, revision: next }]
          for (const cursor of this.sectionPages()) {
            if (!settings.pages.includes(cursor.pageId)) deleteCanvasSetting(this.db, `sections:${cursor.pageId}`)
            else if (cursor.pageId !== pageId) kept.push(cursor)
          }
          writeCanvasSetting(this.db, 'sectionPages', kept)
          writeCanvasSetting(this.db, `sections:${pageId}`, { pageId, revision: next, requestId, sections })
        }
        /* Commit the receipt with the write so a lost reply cannot cause a second write. */
        await this.remember(requestId, commandHash, slimRun(result))
      })
    } catch (error) {
      if (!(error instanceof DryRun)) throw error
    }
    if (!result) throw new Error('The command was not run')
    if ('committed' in result && result.committed) {
      this.revision = next
      const move = checked.type === 'move-frames' && checked.sections !== undefined
      this.committed = committedEvent(
        next,
        { kind: 'command', requestId, ...(move && { sectionMove: true }) },
        result.effects,
      )
      this.overflow = null
      this.definitions.forgetAll()
      this.definitions.forgetFrames()
    }
    return result
  }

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

  private async storedFrames(ids: string[]): Promise<Map<string, ActorFrame>> {
    const stored = new Map<string, ActorFrame>()
    for (const some of chunks(ids, STATEMENT_ROWS)) {
      const rows = await this.orm.select().from(frames).where(inArray(frames.id, some))
      for (const row of rows) stored.set(row.id, toFrame(row))
    }
    return stored
  }

  /** Return at least one frame even if it exceeds the budget. */
  private async firstFrames(ids: string[]): Promise<Map<string, ActorFrame | 'later'>> {
    const sizes = await this.frameSizes(ids)
    let bytes = 0
    const held = ids.filter((id) => sizes.has(id))
    const first = held.filter((id, at) => (bytes += sizes.get(id)!.length) <= VIEWS_ANSWER_CHARS || at === 0)
    const stored = await this.storedFrames(first)
    return new Map(held.map((id) => [id, stored.get(id) ?? 'later']))
  }

  /**
   * Browsers heal partial streams before display and skip frames with placeholders. Always reply on error so the
   * browser can retry.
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

  /** Stop at a revision boundary so a browser never mixes versions in one batch. */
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

  /**
   * Fetch definitions and revisions separately by size. Even one component's history can exceed the response
   * limit.
   */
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

  async componentsOf(ids: string[]): Promise<ActorComponent[]> {
    const found = new Map<string, ActorComponent>()
    for (const some of chunks(ids, STATEMENT_ROWS)) {
      const rows = await this.orm.select().from(components).where(inArray(components.id, some))
      for (const row of rows) found.set(row.id, row)
    }
    return ids.flatMap((id) => found.get(id) ?? [])
  }

  /** Missing revisions are skipped. Size requests using content(). */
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
   * Each part commits separately. Only the same seed may resume, and the server must keep the copy private until
   * the final part advances the revision.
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
      if (this.seeding !== seedId && (await held())) return false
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
   * Only the server supplies edit settings. Ignore out-of-order updates and send edits through the API until
   * configured.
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

  async editSettingsHeld(): Promise<HeldEditSettings | null> {
    /* only these two: settings stored by an earlier deploy also hold an epoch, read by nothing */
    return this.editSettings && { version: this.editSettings.version, settings: this.editSettings.settings }
  }

  /** Close every socket and void tickets issued before (an access change). */
  async revokeAccess(): Promise<void> {
    this.accessRevision++
    for (const socket of await this.getConnections()) socket.close(4003, 'Access changed')
  }

  private async remembered<Answer>(requestId: string): Promise<{ answer: Answer; writesHash: string } | undefined> {
    const row = await this.orm
      .select({ answer: writeRequests.answer, writesHash: writeRequests.writesHash, at: writeRequests.at })
      .from(writeRequests)
      .where(eq(writeRequests.requestId, requestId))
      .get()
    if (!row || row.at < Date.now() - KEPT_REQUEST_MS) return undefined
    return { answer: JSON.parse(row.answer) as Answer, writesHash: row.writesHash }
  }

  /** Keep the newest receipt even when it alone exceeds the size limit. */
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

  async destroy(): Promise<void> {
    this.overflow = null
    this.definitions.forgetFrames()
    await this.db.transaction(async () => {
      await this.orm.delete(schema.frameComponentRefs)
      await this.orm.delete(schema.componentDependencies)
      await this.orm.delete(frames)
      await this.orm.delete(frameDigests)
      this.definitions.forgetAll()
      await this.orm.delete(components)
      await this.orm.delete(componentRevisions)
      await this.orm.delete(designTokens)
      await this.orm.delete(canvasSettings)
      await this.orm.delete(writeRequests)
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
      fileFrameRefs(this.db, id, patch.html)
      ++this.revision
      return action === 'apply' ? 'applied' : 'restored'
    })
    if (result === 'applied' || result === 'restored') {
      this.overflow = null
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
        fileFrameRefs(this.db, frameId, patch.source)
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
   * The API retries a lost socket edit with the same ID. Return the original event so the server can file it
   * once by revision.
   */
  async browserEdit(request: BrowserEditRequest, settings: DryRunSettings): Promise<BrowserEditResult> {
    checkCommandSettings(settings)
    const prepared = preparedEdit(request)
    if ('reply' in prepared) return prepared
    const repeat = await this.repeatOf(prepared, settings)
    if (repeat) return repeat
    return this.editAsCommand(request, settings, prepared)
  }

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
   * Library lookups and definition changes require the server. Roll back those edits without recording a receipt
   * so the API can retry them.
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
        /* Only HTML edits need the previous document for history. The event never carries it. */
        const prior =
          patch.html === undefined
            ? undefined
            : await this.orm.select().from(frames).where(eq(frames.id, frameId)).get()
        const result = withRunEffects(this.db, { kind: 'write' }, () =>
          answerCommand(this.db, this.id, next, checked, settings, this.definitions),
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
        const event = browserCommitted(next, id, request.by, result.effects)
        ran = { ...result, event }
        /* Commit the receipt and previous HTML with the edit. */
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
    const { event, effects } = ran
    this.revision = next
    this.committed = event
    this.overflow = null
    const { answer } = ran as { answer: DryRunAnswer }
    const htmlChanged = effects.frames.some((effect) => effect.id === frameId && effect.htmlChanged)
    /* A metadata-only edit leaves the browser's copy of the HTML valid. */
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

  /** Replays pair the original event with the current frame. */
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

  /** Readback failure must never turn a committed edit into a failed save. */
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

  /** An oversized predecessor cannot be retained. The server logs the missing history entry. */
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
   * The server needs this for history when the previous HTML was absent from memory. Missing entries cannot be
   * filed.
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

/** The actor client generator requires wire types in this file. Keep ActorFrame in sync with shared/types.ts. */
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

export type Attribution = { name: string; kind: 'user' | 'agent'; color: string; clientId?: string; tab?: string }

export type Json = { [key: string]: unknown }

export type ActorComponent = { id: string; rev: number; updatedAt: number; def: Json }

export type ActorRevision = { componentId: string; rev: number; snapshot: Json }

export type ActorToken = { name: string; order: number; updatedAt: number; token: Json }

export type RevisionKey = { componentId: string; rev: number }

/** Size in bytes for batching reads. */
export type RevisionEntry = RevisionKey & { length: number }

/** Definition size in bytes for batching reads. */
export type ComponentEntry = { id: string; rev: number; updatedAt: number; length: number }

export type CanvasContent = {
  type: 'canvas-content'
  revision: number
  components: ComponentEntry[]
  revisions: RevisionEntry[]
  tokens: ActorToken[]
  settings: Record<string, unknown>
}

export type InlineSurface = 'mcp' | 'resident'

/** Defaults to the first page. */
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

export type DryRunFramePatch = Partial<
  Pick<ActorFrame, 'name' | 'pageId' | 'x' | 'y' | 'width' | 'height' | 'html' | 'hidden' | 'locked' | 'z' | 'rotation'>
>

/** Mirrors FrameHtmlCommand in shared/frameCommands.ts. */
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

export type DryRunSnapshotKey = { canvasId: string; id: string }

/**
 * Only the server can resolve workspace libraries. It attaches the snapshots and dependencies for this
 * transaction.
 */
export type DryRunLibrary = {
  snapshots?: Json[]
  names?: { ref: string; closure?: DryRunSnapshotKey[]; issue?: { code: string; message: string } }[]
  origins?: { component: string; closure: DryRunSnapshotKey[] | null }[]
  deleted?: { canvasId: string; id: string; deletedAt?: number; deletedBy?: string }[]
  tokens?: { canvasId: string; tokens: Json[] }[]
  source?: { canvasId: string; components: Json[] }
}

/** Without a lookup, a missing name returns needs. After libraryChecked it is genuinely unknown. */
export type DryRunLibraryFields = { libraryChecked?: boolean; library?: DryRunLibrary }

/** The server authorizes cross-canvas copies and resolves publications. */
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

/** Adopted definitions are also in saved. Carried tokens are listed by name. */
export type DryRunLibraryEffects = {
  adopted: string[]
  carried: string[]
  /** Includes the command's own frame if importing tokens restyled it. */
  restyled?: DryRunRestyledFrame[]
  /** Full canvas token set after the import. */
  tokens?: Json[]
}

export type DryRunFrameMetaPatch = Partial<
  Pick<ActorFrame, 'name' | 'pageId' | 'x' | 'y' | 'width' | 'height' | 'locked' | 'rotation'>
>

export type DryRunUser = { id: string; name: string }

/** The server supplies stream status and versions from Postgres. */
export type DryStatus = { id: string; name: string; color: string; category: 'draft' | 'review' | 'approved' | 'done' }
export type DryRunFrameMetaCommand =
  | { type: 'frame-meta'; frameId: string; patch: DryRunFrameMetaPatch; by: string }
  | {
      type: 'move-frames'
      pageId: string
      sections?: string
      frames: { id: string; before: { x: number; y: number }; after: { x: number; y: number } }[]
      by: string
    }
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
  | ({
      type: 'restore-version'
      frameId: string
      version: { html: string; width: number; height: number }
      by: string
    } & DryRunLibraryFields)
  /** Prefer server-minted IDs so both hosts stamp the same elements. */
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
  /** The server adds the destination page only after the copy commits. */
  | { type: 'copy-frames'; copies: DryRunFrameCopy[]; pageId: string; fromPageId?: string; by: string }

export type DryRunFrameCopy = { from: string; to: string }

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

export type DryRunSettings = {
  leanFrames: boolean
  compactFrames: boolean
  parseMb?: number
  parseMs?: number
  fonts: ActorFont[]
  /** Ordered page IDs. Unassigned frames belong to the first page. */
  pages: string[]
  /** If absent, a command that needs this page returns it in pages. */
  componentsPage?: string
  /** When present, replaces all actor streams before the command. Omit to use the actor's rows. */
  streams?: DryRunCarriedStream[]
  /** A server seed makes generated IDs and part keys repeatable on retry. */
  seed?: string
}

export type DryRunRefusal =
  | { kind: 'missing' }
  | { kind: 'exists' }
  | { kind: 'conflict'; updatedAt: number }
  /** `completes`: a chunk that adds none alone, but completes what its stream's earlier
   *  chunks began */
  | { kind: 'inline'; found: { mime: string; bytes: number }[]; completes?: boolean }
  | { kind: 'not_found'; excerpt?: string }
  | { kind: 'ambiguous'; count: number }
  | { kind: 'supplied' }
  | { kind: 'element'; left: 'gone' | 'changed' | 'malformed' }
  | { kind: 'themes'; message: string }
  | { kind: 'nothing' }
  | { kind: 'unknown_page'; pageId: string }
  | { kind: 'bad_rotation' }
  | { kind: 'streaming' }
  | { kind: 'unresolved' }
  | { kind: 'component'; message: string }
  /** Set abandoned only if settling the idle stream could unblock the write. */
  | { kind: 'refused'; message: string; abandoned?: { frameId: string; lastActivity: number } }
  /** Resolve the missing names on the server and retry with the library attachment. */
  | { kind: 'needs'; names: string[] }

export type DryRunFramesAnswer = {
  ok: true
  kind: 'frames'
  revision: number
  /** A no-op returns the current frame. A deletion returns none here. */
  frames: Omit<ActorFrame, 'html'>[]
  wrote: boolean
  deleted?: Omit<ActorFrame, 'html'>
  /** Lengths survive even when tooLarge excludes documents and definitions. */
  htmlLength?: number
  storedLength?: number
  html?: string
  stored?: string
  issues: { code: string; message: string }[]
  changed: string[]
  moved: string[]
  savedIds: string[]
  saved?: Json[]
  elementId?: string
  /** `stamp-element-ids`: each selector's id, `lost` where it names nothing, or the error */
  stamps?: ({ id: string } | { lost: true } | { error: string })[]
  /** Size and HTML before a restore. Large responses omit the HTML. */
  replaced?: { width: number; height: number; htmlLength: number; html?: string }
  library?: DryRunLibraryEffects
  tooLarge: boolean
}

export type DryRunAnswer =
  | {
      ok: true
      revision: number
      frame: Omit<ActorFrame, 'html'>
      /** Expanded and stored HTML. Null means the command left HTML untouched. */
      htmlLength: number
      storedLength: number | null
      html?: string
      stored?: string | null
      issues: { code: string; message: string }[]
      /** components whose main this command changed, and whose main only moved */
      changed: string[]
      moved: string[]
      savedIds: string[]
      saved?: Json[]
      /** the HTML arrived escaped, and was decoded */
      repaired: boolean
      library?: DryRunLibraryEffects
      /** Oversized responses retain lengths and IDs in place of documents and definitions. */
      tooLarge: boolean
    }
  | DryRunTokenAnswer
  | DryRunFramesAnswer
  | DryRunComponentsAnswer
  | DryRunStreamAnswer
  | { ok: false; revision: number; refusal: DryRunRefusal }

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

export type DryRunTokenCommand =
  | { type: 'create-tokens'; tokens: unknown[]; by: string }
  | { type: 'set-tokens'; edits: DryRunTokenEdit[]; by: string }
  | { type: 'set-token-themes'; themes: unknown; renames?: unknown; by: string }

export type DryRunTokenResult =
  | { name: string; result: 'created' | 'updated' | 'deleted' }
  | { name: string; result: 'error'; message: string }

export type DryRunRestyledFrame = {
  frame: Omit<ActorFrame, 'html'>
  htmlLength: number
  storedLength: number
  html?: string
  stored?: string
}

/** restyled counts writes. A rename followed by a restyle can count one frame twice, though frames lists it once. */
export type DryRunTokenAnswer = {
  ok: true
  kind: 'tokens'
  revision: number
  results?: DryRunTokenResult[]
  themes: string[]
  tokens: Json[]
  restyled: number
  /** Renaming a token can also create new component revisions. */
  savedIds: string[]
  saved?: Json[]
  frames: DryRunRestyledFrame[]
  /** Number of trailing frames excluded for size. */
  omitted: number
  /** Even listed frames may lack documents when the response is too large. */
  tooLarge: boolean
}

/** Server-minted IDs in creation order. */
export type DryRunCommandIds = { components?: string[]; frames?: string[]; page?: string; seed?: string }

export type DryRunComponentCode = { path?: string; name?: string; snippet?: string }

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

export type DryRunComponentFromElement = {
  name: string
  description?: string
  props?: unknown[]
  code?: DryRunComponentCode
  frameId: string
  element: string
  autoProps?: boolean
}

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

export type DryRunInstanceChange = {
  instanceId: string
  props?: Record<string, string>
  overrides?: Record<string, Json>
  reset?: boolean | string[]
  detach?: boolean
}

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

export type DryRunComponentImpact = {
  instances: number
  frames: { id: string; name: string; instances: number; approved: boolean }[]
  approvals_affected: number
}

/** Resolve definition IDs against DryRunComponentsAnswer.saved. */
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
  | { type: 'import-component'; component: string }
  | { type: 'sync-component'; component: string; updated: boolean }
  | { type: 'sync-library-updates'; waiting: number; updated: string[] }
  /** A partial pull keeps the changes made before the refusal. */
  | { type: 'pull-library'; updated: string[]; framesChanged: number; approvalsWithdrawn: number; refusal?: string }
  | { type: 'carry-library-tokens'; created: string[] }

export type DryRunWrittenFrame = {
  frame: Omit<ActorFrame, 'html'>
  htmlLength?: number
  storedLength?: number
  html?: string
  stored?: string
}

export type DryRunComponentsAnswer = {
  ok: true
  kind: 'components'
  revision: number
  result: DryRunComponentResult
  frames: DryRunWrittenFrame[]
  /** what each frame's last write would have to say about its components */
  issues: Record<string, { code: string; message: string }[]>
  /** pages it would add to the canvas (a Components page), which the server keeps */
  pages: string[]
  /** The server queues propagation. Actor frames resolve changes on read. */
  queued: string[]
  savedIds: string[]
  saved?: Json[]
  library?: DryRunLibraryEffects
  /** how many written frames were left off the end of `frames` for size */
  omitted: number
  /** Oversized responses retain lengths and IDs in place of documents and definitions. */
  tooLarge: boolean
}

function libraryFieldsOf(command: DryRunCommand): LibraryFields {
  const { libraryChecked, library } = command as DryRunLibraryFields
  return { ...(libraryChecked === undefined ? {} : { libraryChecked }), ...asLibraryFields({ by: '', library }) }
}

function writerOf(command: DryRunFrameMetaCommand): string {
  return 'by' in command ? command.by : ''
}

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

/** Importing tokens may have restyled the frame after the command wrote it. */
function afterCarry(frameId: string, library: DryRunLibraryEffects | undefined): DryRunRestyledFrame | undefined {
  return library?.restyled?.find((entry) => entry.frame.id === frameId)
}

function sizesOnly(library: DryRunLibraryEffects | undefined): DryRunLibraryEffects | undefined {
  if (!library?.restyled) return library
  return {
    ...library,
    restyled: library.restyled.map(({ frame, htmlLength, storedLength }) => ({ frame, htmlLength, storedLength })),
  }
}

export type DryRunStreamWriter = {
  name: string
  kind?: 'user' | 'agent'
  color?: string
  clientId?: string
  owner?: string
  brand?: string
}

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

export type DryRunStream = {
  actor: DryRunStreamWriter
  escaped: boolean
  lastActivity: number
  /** The inline-data check needs the original design. Omit only when the actor already holds it. */
  base?: string
  tail: string
  issues: { code: DryRunIssueCode; message: string }[]
  renames: { kind: 'token' | 'theme'; from: string; to: string }[]
}

export type DryRunCarriedStream = DryRunStream & { frameId: string }

/** Omit stream to use the actor row. Null clears it, and a value replaces it before the command runs. */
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

/** A stale idle check leaves the stream untouched and returns applied=false. */
export type DryRunStreamAnswer = {
  ok: true
  kind: 'stream'
  revision: number
  applied: boolean
  /** the frame's fields as the command would leave them; absent when the frame is gone */
  frame?: Omit<ActorFrame, 'html'>
  /** how many times it would write the frame (a chunk, then its close) */
  writes: number
  /** Null means no HTML write. Oversized responses retain only lengths. */
  htmlLength?: number
  storedLength: number | null
  html?: string
  stored?: string | null
  issues: { code: string; message: string }[]
  changed: string[]
  moved: string[]
  adopted: string[]
  savedIds: string[]
  saved?: Json[]
  library?: DryRunLibraryEffects
  started: boolean
  /** Null once closed. Identify the previous design by length and digest to avoid sending it. */
  stream: (Omit<DryRunStream, 'base'> & { baseLength: number; baseHash: string }) | null
  tooLarge: boolean
}

function isDryStreamCommand(command: DryRunCommand): command is DryRunStreamCommand {
  return isStreamCommand(command)
}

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
  const definitions = saved.map((def) => ({ ...def }))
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

/** Throw to force a rollback even on success. */
class DryRun extends Error {}

export type RenderOptions = { parseMb?: number; parseMs?: number }

export type RenderedFrames = {
  revision: number
  components: number
  frames: ActorFrame[]
  /** ids asked for and not answered, since the answer was full: ask for them again */
  remaining: string[]
  /** Rendering threw or exhausted its budget. The returned frame may contain placeholders. */
  failed: RenderFailure[]
  /**
   * Missing definitions leave placeholders. Only the caller can distinguish a deleted component from a missing
   * copy.
   */
  lost: string[]
}

export type RenderFailure = { id: string; message: string }

type Rendered = { frame: ActorFrame; failure?: string; overBudget?: true; lost?: number }

export type ActorSeed = {
  frames: ActorFrame[]
  components: ActorComponent[]
  /** earlier revisions of components, theirs in this part or an earlier one */
  revisions: ActorRevision[]
  tokens: ActorToken[]
  settings: Record<string, unknown>
}

export type SeedOptions = { seedId: string; done: boolean }

/** Refusal leaves the existing canvas untouched. */
export type SeedResult = { revision: number; refused?: 'not-empty' }

/** Why a command was not run: its request id was already used for another command. */
export type WriteRefusal = { kind: 'request' }

export type FrameCommand =
  | { type: 'index' }
  | { type: 'read'; readId: string; ids: string[] }
  | { type: 'views'; readId: string; ids: string[]; whole?: true }
  | { type: 'edit'; frameId: string; patch: ActorEditPatch; requestId: string; ifUpdatedAt?: number }

/** Direct edits are limited to ACTOR_EDIT_FIELDS. The API handles page and approval changes. */
export type ActorEditPatch = Partial<
  Pick<ActorFrame, 'name' | 'x' | 'y' | 'width' | 'height' | 'html' | 'hidden' | 'locked' | 'z'>
> & { rotation?: number | null }

/** If readback fails, the browser keeps its own HTML. */
export type EditedFrame = Omit<ActorFrame, 'html'> & { html?: string }

/** A replay returns the current frame, absent if deleted, without applying the edit again. */
export type EditAnswer = {
  type: 'edited'
  requestId: string
  revision: number
  repeated?: true
  frame?: EditedFrame
}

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

export type ReplacedHtml = {
  frameId: string
  html: string
  width: number
  height: number
  updatedAt: number
  updatedBy: string
}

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

/** On conflict, accept the current frame. Other errors route the save through the app API. */
export type EditErrorCode = 'conflict' | 'needs' | 'unconfigured' | 'definitions' | 'refused'

export type ConfigureOptions = { version: number }

/** kept is false for an equal or older version. */
export type ConfigureResult = { version: number; kept: boolean }

export type HeldEditSettings = { version: number; settings: DryRunSettings }

export type FrameEntry = { id: string; updatedAt: number; htmlLength: number }

export type SectionCursor = { pageId: string; revision: number }
export type SectionSnapshot = SectionCursor & { requestId: string; sections: string }
export type FramesIndex = { type: 'frames-index'; revision: number; frames: FrameEntry[]; moves?: SectionSnapshot[] }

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

export type ViewsRead = {
  type: 'views-read'
  readId: string
  views: ActorView[]
  error?: string
}

/**
 * Events carry no documents. The server uses the command reply or rereads frames, applying each revision only
 * once.
 */
export type CommittedWrite = {
  type: 'committed-write'
  revision: number
  source:
    | { kind: 'command'; requestId: string; sectionMove?: true }
    | { kind: 'browser'; requestId: string; by: Attribution; property?: true }
  frames: CommittedFrame[]
  designChanged: string[]
  activity: string[]
}

export type CommittedFrame = {
  id: string
  change: 'created' | 'updated' | 'deleted'
  updatedAt?: number
  /** A fields-only update keeps the HTML of exactly this preceding version. */
  previousUpdatedAt?: number
  htmlChanged: boolean
  /** Browser edits carry fields so the server only needs to fetch changed HTML. */
  after?: Omit<ActorFrame, 'html'>
}

export type FramesEvent = CommittedWrite

export type RunOptions = {
  requestId: string
}

/** When the previous HTML is too large, only replacedLength survives. */
export type RunFrameEffect = {
  id: string
  change: 'created' | 'updated' | 'deleted'
  before?: Omit<ActorFrame, 'html'>
  after?: Omit<ActorFrame, 'html'>
  htmlChanged: boolean
  replacedLength?: number
  replaced?: string
}

/** What the server files from a committed command (.context/reference/actor-writes.md:
 *  best effort, in Postgres). */
export type RunEffects = {
  frames: RunFrameEffect[]
  /** frames whose HTML or size changed: the server withdraws their sign-off */
  designChanged: string[]
  activity: string[]
  /** a replaced document was left out for size (`replacedLength` only) */
  replacedLeftOut: boolean
}

export type RunResult =
  | { revision: number; refused: WriteRefusal }
  | { revision: number; answer: DryRunAnswer; committed: false }
  | { revision: number; answer: DryRunAnswer; committed: true; effects: RunEffects; repeated?: true }

/** Who a socket is for and what it may do, fixed when its grant is made. Every socket opens on
 *  the index. */
export type SocketMetadata = { by: Attribution; readOnly: boolean; accessVersion: number }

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

/* Validate before insertion so a bad row can be identified in a multi-part seed. */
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

/** Key order must not affect retry detection. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    inner && typeof inner === 'object' && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner as Json).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : inner,
  )
}

/** Stream history records the original base once, at close. */
function versioningOf(command: DryRunCommand): Versioning {
  if (command.type === 'append-frame-html')
    return command.done ? { kind: 'stream-close', frameId: command.frameId } : { kind: 'stream-chunk' }
  if (command.type === 'settle-stream' || command.type === 'close-stream')
    return { kind: 'stream-close', frameId: command.frameId }
  return { kind: 'write' }
}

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

const MAX_SOCKET_READ_IDS = 1000

const INDEX_ROWS = 200

/** about how much stored HTML one step of a rendered read takes from SQLite, in bytes */
const READ_STEP_CHARS = 500_000

const nextTurn = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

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
 * Dry runs and commits share this transaction body. Frames inspected for component mains share a separate parse
 * budget.
 */
function answerCommand(
  db: SqlDatabase,
  canvasId: string,
  revision: number,
  checked: DryRunCommand,
  settings: DryRunSettings,
  definitions: ActorDefinitions,
): DryRunAnswer {
  const limits = parseLimits(settings)
  const answer = withIdStream(settings.seed, () =>
    budget.run(
      () =>
        refusedAs(revision, () => {
          const options = { definitions, budget, otherLimits: limits }
          if (isDryTokenCommand(checked)) return dryTokenRun(db, canvasId, revision, checked, settings, options)
          if (isDryComponentCommand(checked) || isDryLibraryCommand(checked))
            return dryComponentRun(db, canvasId, revision, checked, settings, options)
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

/** Return all tokens after an import so the server can refresh its copy without a second read. */
function withCarriedTokens(db: SqlDatabase, answer: DryRunAnswer): DryRunAnswer {
  if (!answer.ok || !('library' in answer) || !answer.library?.carried.length) return answer
  const tokens = designTokenTexts(db).map((text) => JSON.parse(text) as Json)
  return { ...answer, library: { ...answer.library, tokens } }
}

function validDryRun(command: DryRunCommand, settings: DryRunSettings): DryRunCommand {
  checkDryRun(command, settings)
  return command
}

function isDryFrameMetaCommand(command: DryRunCommand): command is DryRunFrameMetaCommand {
  return isFrameMetaCommand(command)
}

/**
 * Command limits bound the metadata. Drop documents and definitions first when the full response exceeds the
 * budget.
 */
function framesAnswer(
  revision: number,
  outcome: FrameMetaOutcome,
  saved: readonly ComponentDef[],
  library?: DryRunLibraryEffects,
): DryRunAnswer {
  if (!outcome.ok) return { ok: false, revision, refusal: refusalOf(outcome) }
  const definitions = saved.map((def) => ({ ...def }))
  const { replaced } = outcome
  const own = outcome.html && outcome.frames[0] ? afterCarry(outcome.frames[0].id, library) : undefined
  const html =
    own?.html !== undefined && own.stored !== undefined ? { html: own.html, stored: own.stored } : outcome.html
  const ids = (defs: readonly ComponentDef[]) => defs.map((def) => def.id)
  const carried = {
    ok: true as const,
    kind: 'frames' as const,
    revision,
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

function boundedAnswer(
  revision: number,
  outcome: FrameCommandOutcome,
  store: ActorCommandStore,
  library?: DryRunLibraryEffects,
): DryRunAnswer {
  if (!outcome.ok) return { ok: false, revision, refusal: refusalOf(outcome) }
  const { saved } = store
  const { html: written = store.readHtml(outcome.frame.id) ?? '', ...fields } = outcome.frame
  const restyled = afterCarry(fields.id, library)
  const frame = restyled ? { ...fields, ...restyled.frame } : fields
  const html = restyled ? restyled.html : written
  const stored = restyled ? restyled.stored : outcome.stored
  const htmlLength = restyled ? restyled.htmlLength : written.length
  const storedLength = restyled ? restyled.storedLength : (outcome.stored?.length ?? null)
  const definitions = saved.map((def) => ({ ...def }))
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

function browserCommitted(revision: number, requestId: string, by: Attribution, effects: RunEffects): CommittedWrite {
  const event = committedEvent(revision, { kind: 'browser', requestId, by }, effects)
  /*
   * The server never sees the browser's reply, so include fields in the event to avoid refetching unchanged
   * HTML.
   */
  const after = new Map(effects.frames.map((effect) => [effect.id, effect.after]))
  return {
    ...event,
    frames: event.frames.map((frame) => {
      const fields = after.get(frame.id)
      return fields ? { ...frame, after: fields } : frame
    }),
  }
}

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

const KEPT_BROWSER_EDITS = 500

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

function toRow(frame: ActorFrame): typeof frames.$inferInsert {
  return { ...frameRowOf(frame), html: frame.html }
}

function toFrame(row: typeof frames.$inferSelect): ActorFrame {
  return normalizeFrameFields(row)
}
