import { createHash } from 'node:crypto'
import { and, asc, desc, eq, gt, inArray, isNull, lt, lte, or, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/sqlite-proxy'
import { instanceCounts, referenceNames } from '../../shared/componentCommands.ts'
import { HostFault } from '../../shared/components.ts'
import { frameRowFields, type FrameRowSource } from '../../shared/frameFields.ts'
import {
  canvasSettings,
  componentRevisions,
  componentDependencies,
  frameComponentRefs,
  components,
  designTokens,
  frameDigests,
  frames,
  propertyEdits,
  propertyHistory,
  streams,
} from './schema.ts'

export interface SqlDatabase {
  exec<Row extends object>(sql: string, ...bindings: (string | number | null)[]): Row[]
}

/** Propagate storage failures even where malformed markup would fall back to placeholders. */
export class StorageError extends HostFault {
  constructor(cause: unknown) {
    super(`the actor’s storage failed: ${cause instanceof Error ? cause.message : String(cause)}`, { cause })
    this.name = 'StorageError'
  }
}

/* Build SQL with Drizzle, then execute it synchronously for the component engine. */
const build = drizzle(async () => ({ rows: [] }))

type Statement = { toSQL(): { sql: string; params: unknown[] } }

function run<Row extends object>(db: SqlDatabase, statement: Statement): Row[] {
  const { sql, params } = statement.toSQL()
  try {
    return db.exec<Row>(sql, ...(params as (string | number | null)[]))
  } catch (error) {
    throw new StorageError(error)
  }
}

/** rows or values bound in one statement: well under any SQLite's limit on bound parameters */
export const STATEMENT_ROWS = 20

export function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = []
  for (let at = 0; at < items.length; at += size) out.push(items.slice(at, at + size))
  return out
}

export type ComponentVersion = { id: string; rev: number; updatedAt: number }

export function componentVersions(db: SqlDatabase): ComponentVersion[] {
  return run(
    db,
    build.select({ id: components.id, rev: components.rev, updatedAt: components.updatedAt }).from(components),
  )
}

export function componentDefinitions(db: SqlDatabase, ids: readonly string[]): (ComponentVersion & { def: string })[] {
  return chunks(ids, STATEMENT_ROWS).flatMap((some) =>
    run<ComponentVersion & { def: string }>(
      db,
      build
        .select({ id: components.id, rev: components.rev, updatedAt: components.updatedAt, def: components.def })
        .from(components)
        .where(inArray(components.id, some)),
    ),
  )
}

/** Return the most recent revisions in chronological order. */
export function keptSnapshots(db: SqlDatabase, componentId: string, limit: number): string[] {
  return run<{ snapshot: string }>(
    db,
    build
      .select({ snapshot: componentRevisions.snapshot })
      .from(componentRevisions)
      .where(eq(componentRevisions.componentId, componentId))
      .orderBy(desc(componentRevisions.rev))
      .limit(limit),
  )
    .reverse()
    .map((row) => row.snapshot)
}

export function storedFrame(db: SqlDatabase, frameId: string): { html: string; updatedAt: number } | undefined {
  return run<{ html: string; updatedAt: number }>(
    db,
    build.select({ html: frames.html, updatedAt: frames.updatedAt }).from(frames).where(eq(frames.id, frameId)),
  )[0]
}

/** A frame's row without its HTML, as SQLite hands it back: flags as 0, 1 or null, the
 *  sign-off as its JSON text. */
export interface FrameFieldsRow {
  id: string
  canvasId: string
  pageId: string | null
  name: string
  x: number
  y: number
  width: number
  height: number
  createdAt: number
  updatedAt: number
  updatedBy: string
  demo: number | null
  hidden: number | null
  locked: number | null
  z: number | null
  rotation: number | null
  approval: string | null
}

export const FRAME_FIELDS = {
  id: frames.id,
  canvasId: frames.canvasId,
  pageId: frames.pageId,
  name: frames.name,
  x: frames.x,
  y: frames.y,
  width: frames.width,
  height: frames.height,
  createdAt: frames.createdAt,
  updatedAt: frames.updatedAt,
  updatedBy: frames.updatedBy,
  demo: frames.demo,
  hidden: frames.hidden,
  locked: frames.locked,
  z: frames.z,
  rotation: frames.rotation,
  approval: frames.approval,
}

export function frameFields(db: SqlDatabase, frameId: string): FrameFieldsRow | undefined {
  return run<FrameFieldsRow>(db, build.select(FRAME_FIELDS).from(frames).where(eq(frames.id, frameId)))[0]
}

export function pageFrameBoxes(
  db: SqlDatabase,
  pageId: string,
  /** the page is the canvas's first, where a frame with no page of its own is */
  first: boolean,
): { x: number; width: number; z: number | null; createdAt: number }[] {
  const onPage = first ? or(eq(frames.pageId, pageId), isNull(frames.pageId)) : eq(frames.pageId, pageId)
  return run(
    db,
    build
      .select({ x: frames.x, width: frames.width, z: frames.z, createdAt: frames.createdAt })
      .from(frames)
      .where(onPage),
  )
}

export function frameRowOf(frame: FrameRowSource): Omit<typeof frames.$inferInsert, 'html'> {
  return frameRowFields(frame)
}

/** Check IDs before insertion. A duplicate here is a storage error. */
export function insertFrameRow(db: SqlDatabase, row: typeof frames.$inferInsert) {
  capturePrior(db, row.id, row.html)
  run(db, build.insert(frames).values(row))
  fileFrameRefs(db, row.id, row.html)
}

export function updateFrameRow(db: SqlDatabase, row: Omit<typeof frames.$inferInsert, 'html'> & { html?: string }) {
  const { id, createdAt: _createdAt, ...set } = row
  capturePrior(db, id, row.html)
  run(db, build.update(frames).set(set).where(eq(frames.id, id)))
  if (row.html !== undefined) fileFrameRefs(db, id, row.html)
}

export function deleteFrameRow(db: SqlDatabase, frameId: string) {
  capturePrior(db, frameId)
  run(db, build.delete(propertyHistory).where(eq(propertyHistory.frameId, frameId)))
  run(db, build.delete(frameComponentRefs).where(eq(frameComponentRefs.frameId, frameId)))
  run(db, build.delete(frameDigests).where(eq(frameDigests.frameId, frameId)))
  run(db, build.delete(frames).where(eq(frames.id, frameId)))
}

export function fileFrameRefs(db: SqlDatabase, frameId: string, html: string) {
  const names = referenceNames(html)
  const ids = instanceCounts(html)
  const refs = new Set([...names.keys(), ...ids.keys()])
  // A known empty frame must be distinguishable from one saved before the index.
  if (!refs.size) refs.add('')
  run(db, build.delete(frameComponentRefs).where(eq(frameComponentRefs.frameId, frameId)))
  for (const batch of chunks([...refs], STATEMENT_ROWS)) {
    run(
      db,
      build.insert(frameComponentRefs).values(
        batch.map((reference) => ({
          frameId,
          reference,
          lookup: reference.trim().toLowerCase(),
          placements: names.get(reference) ?? 0,
          markers: ids.get(reference) ?? 0,
        })),
      ),
    )
  }
}

export function unindexedFrames(db: SqlDatabase) {
  return raw<{ id: string }>(
    db,
    'SELECT id FROM frames WHERE NOT EXISTS (SELECT 1 FROM frame_component_refs WHERE frameId = frames.id)',
  )
}

export function storedDependencies(db: SqlDatabase) {
  const result = new Map<string, string[]>()
  for (const { parentId, reference } of run<typeof componentDependencies.$inferSelect>(
    db,
    build.select().from(componentDependencies),
  )) {
    const refs = result.get(parentId) ?? []
    refs.push(reference)
    result.set(parentId, refs)
  }
  return result
}

export function referringFrames(db: SqlDatabase, keys: ReadonlySet<string>) {
  return chunks([...keys], STATEMENT_ROWS).flatMap((batch) =>
    run<typeof frameComponentRefs.$inferSelect>(
      db,
      build.select().from(frameComponentRefs).where(inArray(frameComponentRefs.lookup, batch)),
    ),
  )
}

export type FrameDigestRow = typeof frameDigests.$inferSelect

export function frameDigestRows(db: SqlDatabase, frameIds: readonly string[]): FrameDigestRow[] {
  return run(db, build.select().from(frameDigests).where(inArray(frameDigests.frameId, frameIds)))
}

export function writeFrameDigest(db: SqlDatabase, row: FrameDigestRow) {
  const { frameId: _frameId, ...set } = row
  run(db, build.insert(frameDigests).values(row).onConflictDoUpdate({ target: frameDigests.frameId, set }))
}

/** Every frame's id, back to front as the server's memory lists them (shared/frameStack.ts
 *  `byStack`: by its own place, else when it was made; ties as they were written). */
export function stackedFrameIds(db: SqlDatabase): string[] {
  return run<{ id: string }>(
    db,
    build
      .select({ id: frames.id })
      .from(frames)
      .orderBy(sql`coalesce(${frames.z}, ${frames.createdAt})`, asc(frames.createdAt), sql`rowid`),
  ).map((row) => row.id)
}

export function designTokenTexts(db: SqlDatabase): string[] {
  return run<{ token: string }>(
    db,
    build.select({ token: designTokens.token }).from(designTokens).orderBy(designTokens.order, designTokens.name),
  ).map((row) => row.token)
}

export function canvasSettingText(db: SqlDatabase, key: string): string | undefined {
  return (
    run<{ value: string | null }>(
      db,
      build.select({ value: canvasSettings.value }).from(canvasSettings).where(eq(canvasSettings.key, key)),
    )[0]?.value ?? undefined
  )
}

export function heldFrameIds(db: SqlDatabase): string[] {
  return run<{ id: string }>(db, build.select({ id: frames.id }).from(frames)).map((row) => row.id)
}

/** A frame's stream row as stored: its JSON columns as text, its latch as 0 or 1. */
export type StreamRow = {
  frameId: string
  actor: string
  escaped: number
  lastActivity: number
  base: string
  tail: string
  issues: string
  renames: string
}

export function streamRow(db: SqlDatabase, frameId: string): StreamRow | undefined {
  return run<StreamRow>(db, build.select().from(streams).where(eq(streams.frameId, frameId)))[0]
}

export function writeStreamRow(db: SqlDatabase, row: typeof streams.$inferInsert) {
  const { frameId: _frameId, ...set } = row
  run(db, build.insert(streams).values(row).onConflictDoUpdate({ target: streams.frameId, set }))
}

/** The base is a whole document. Write it only when the stream opens. */
export function updateStreamRow(db: SqlDatabase, row: Omit<typeof streams.$inferInsert, 'base'>) {
  const { frameId, ...set } = row
  run(db, build.update(streams).set(set).where(eq(streams.frameId, frameId)))
}

export function streamFrameIds(db: SqlDatabase): string[] {
  return run<{ frameId: string }>(db, build.select({ frameId: streams.frameId }).from(streams)).map(
    (row) => row.frameId,
  )
}

export function deleteStreamRow(db: SqlDatabase, frameId: string) {
  captureStreamEnd(db, frameId)
  run(db, build.delete(streams).where(eq(streams.frameId, frameId)))
}

export function writeTokenRow(db: SqlDatabase, row: typeof designTokens.$inferInsert) {
  const { name: _name, ...set } = row
  run(db, build.insert(designTokens).values(row).onConflictDoUpdate({ target: designTokens.name, set }))
}

export function deleteTokenRow(db: SqlDatabase, name: string) {
  run(db, build.delete(designTokens).where(eq(designTokens.name, name)))
}

export function deleteCanvasSetting(db: SqlDatabase, key: string) {
  run(db, build.delete(canvasSettings).where(eq(canvasSettings.key, key)))
}

export function writeCanvasSetting(db: SqlDatabase, key: string, value: unknown) {
  run(
    db,
    build
      .insert(canvasSettings)
      .values({ key, value })
      .onConflictDoUpdate({ target: canvasSettings.key, set: { value } }),
  )
}

export interface ComponentWrite {
  /** keep the component's newest this many revisions after the write; undefined prunes nothing */
  keep?: number
}

export function writeComponent(
  db: SqlDatabase,
  component: typeof components.$inferInsert,
  revisions: readonly (typeof componentRevisions.$inferInsert)[],
  { keep }: ComponentWrite = {},
): void {
  const { id: _id, ...set } = component
  run(db, build.insert(components).values(component).onConflictDoUpdate({ target: components.id, set }))
  const def = component.def
  const template =
    def && typeof def === 'object' && 'template' in def && typeof def.template === 'string' ? def.template : ''
  run(db, build.delete(componentDependencies).where(eq(componentDependencies.parentId, component.id)))
  const refs = [...referenceNames(template).keys()]
  for (const batch of chunks(refs, STATEMENT_ROWS))
    run(
      db,
      build.insert(componentDependencies).values(batch.map((reference) => ({ parentId: component.id, reference }))),
    )
  writeRevisions(db, revisions)
  if (keep !== undefined) pruneRevisions(db, component.id, keep)
}

/** Existing revisions are immutable. */
export function writeRevisions(db: SqlDatabase, revisions: readonly (typeof componentRevisions.$inferInsert)[]) {
  for (const some of chunks(revisions, STATEMENT_ROWS))
    run(db, build.insert(componentRevisions).values(some).onConflictDoNothing())
}

function pruneRevisions(db: SqlDatabase, componentId: string, keep: number) {
  const ofComponent = eq(componentRevisions.componentId, componentId)
  if (keep === 0) {
    run(db, build.delete(componentRevisions).where(ofComponent))
    return
  }
  const [oldestKept] = run<{ rev: number }>(
    db,
    build
      .select({ rev: componentRevisions.rev })
      .from(componentRevisions)
      .where(ofComponent)
      .orderBy(desc(componentRevisions.rev))
      .limit(1)
      .offset(keep - 1),
  )
  if (!oldestKept) return
  run(db, build.delete(componentRevisions).where(and(ofComponent, lt(componentRevisions.rev, oldestKept.rev))))
}

type RawRow = Record<string, string | number | null>

export interface RowsSnapshot {
  kind: 'component' | 'frame' | 'token' | 'setting'
  id: string
  rows: { table: string; row: RawRow }[]
}

const SNAPSHOT_TABLES: Record<RowsSnapshot['kind'], readonly (readonly [string, string])[]> = {
  component: [
    ['components', 'id'],
    ['component_revisions', 'componentId'],
    ['component_dependencies', 'parentId'],
  ],
  frame: [
    ['frames', 'id'],
    ['frame_component_refs', 'frameId'],
  ],
  token: [['design_tokens', 'name']],
  setting: [['canvas_settings', 'key']],
}

function raw<Row extends object>(db: SqlDatabase, sql: string, ...bindings: (string | number | null)[]): Row[] {
  try {
    return db.exec<Row>(sql, ...bindings)
  } catch (error) {
    throw new StorageError(error)
  }
}

/**
 * Snapshot rows before the first change so a refused batch entry can roll back inside the command's transaction
 * without a savepoint.
 */
export function snapshotRows(db: SqlDatabase, kind: RowsSnapshot['kind'], id: string): RowsSnapshot {
  const rows = SNAPSHOT_TABLES[kind].flatMap(([table, key]) =>
    raw<RawRow>(db, `SELECT * FROM ${table} WHERE "${key}" = ?`, id).map((row) => ({ table, row })),
  )
  return { kind, id, rows }
}

export function restoreRows(db: SqlDatabase, snapshot: RowsSnapshot): void {
  if (snapshot.kind === 'frame') capturePrior(db, snapshot.id)
  for (const [table, key] of SNAPSHOT_TABLES[snapshot.kind])
    raw(db, `DELETE FROM ${table} WHERE "${key}" = ?`, snapshot.id)
  for (const { table, row } of snapshot.rows) {
    const columns = Object.keys(row)
    const names = columns.map((column) => `"${column}"`).join(', ')
    const slots = columns.map(() => '?').join(', ')
    raw(db, `INSERT INTO ${table} (${names}) VALUES (${slots})`, ...columns.map((column) => row[column] ?? null))
  }
  if (snapshot.kind === 'frame') recaptureHtml(db, snapshot)
}

/** Null means the frame did not exist before the command. */
export type CapturedFrame = { row: RawRow; htmlLength: number; html?: string } | null

/** History needs the original design even if closing the stream writes no HTML. */
type EndedStream = { baseLength: number; base?: string }

export interface FrameCapture {
  prior: Map<string, CapturedFrame>
  /** frame id → whether the HTML it holds now differs from what it held before the command:
   *  for the frames a write gave HTML, recorded at each such write and again when a part of
   *  the command is undone (`restoreRows`), so it is the final state's */
  htmlDiffers: Map<string, boolean>
  /** frame id → its earlier HTML's length and hash, where the HTML itself was not kept */
  originals: Map<string, HtmlDigest>
  /** characters of earlier HTML it may still keep */
  room: number
  /** the frame whose stream the command may close, and how much of its base may be kept */
  closing?: { frameId: string; room: number }
  /** the stream of `closing.frameId`, as its row last went in the command */
  ended?: EndedStream
}

type HtmlDigest = { length: number; hash: string }

function digestOf(html: string): HtmlDigest {
  return { length: html.length, hash: createHash('sha256').update(html).digest('hex') }
}

const captures = new WeakMap<SqlDatabase, FrameCapture>()

/**
 * Keep the state before the first write, even if a command rewrites a frame twice. Read previous HTML only on
 * replacement and retain a digest when it exceeds the reply budget.
 */
export function capturingFrames<T>(
  db: SqlDatabase,
  { room, closing }: { room: number; closing?: { frameId: string; room: number } },
  work: () => T,
): { result: T; capture: FrameCapture } {
  const capture: FrameCapture = {
    prior: new Map(),
    htmlDiffers: new Map(),
    originals: new Map(),
    room,
    ...(closing ? { closing } : {}),
  }
  captures.set(db, capture)
  try {
    return { result: work(), capture }
  } finally {
    captures.delete(db)
  }
}

const FIELDS_AND_LENGTH =
  'SELECT "id", "canvasId", "pageId", "name", "x", "y", "width", "height", "createdAt", "updatedAt", "updatedBy", "demo", "hidden", "locked", "z", "rotation", "approval", length("html") AS "htmlLength" FROM frames WHERE "id" = ?'

export function frameRowAndLength(db: SqlDatabase, frameId: string): { row: RawRow; htmlLength: number } | undefined {
  const found = raw<RawRow & { htmlLength: number }>(db, FIELDS_AND_LENGTH, frameId)[0]
  if (!found) return undefined
  const { htmlLength, ...row } = found
  return { row, htmlLength }
}

function capturePrior(db: SqlDatabase, frameId: string, html?: string) {
  const capture = captures.get(db)
  if (!capture) return
  if (!capture.prior.has(frameId)) capture.prior.set(frameId, frameRowAndLength(db, frameId) ?? null)
  if (html !== undefined) noteHtml(db, capture, frameId, html)
}

/** A write gives a held frame `html`: does that differ from what it held before the command?
 *  The earlier HTML is read at the first such write, while the row still holds it, unless a
 *  write had already removed the row (then the frame counts as changed). */
function noteHtml(db: SqlDatabase, capture: FrameCapture, frameId: string, html: string) {
  const prior = capture.prior.get(frameId)
  if (!prior) return
  if (prior.html === undefined && !capture.originals.has(frameId)) {
    const earlier = storedFrame(db, frameId)?.html
    if (earlier === undefined) return void capture.htmlDiffers.set(frameId, true)
    if (prior.htmlLength <= capture.room) {
      capture.room -= prior.htmlLength
      capture.prior.set(frameId, { ...prior, html: earlier })
    } else capture.originals.set(frameId, digestOf(earlier))
  }
  capture.htmlDiffers.set(frameId, differs(capture, frameId, html))
}

function differs(capture: FrameCapture, frameId: string, html: string): boolean {
  const kept = capture.prior.get(frameId)?.html
  if (kept !== undefined) return html !== kept
  const original = capture.originals.get(frameId)
  if (!original) return true
  if (original.length !== html.length) return true
  return digestOf(html).hash !== original.hash
}

/** A frame's rows put back by `restoreRows`: whether its HTML differs is the restored row's. */
function recaptureHtml(db: SqlDatabase, snapshot: RowsSnapshot) {
  const capture = captures.get(db)
  if (!capture?.htmlDiffers.has(snapshot.id)) return
  const restored = snapshot.rows.find(({ table }) => table === 'frames')?.row.html
  if (typeof restored !== 'string') return void capture.htmlDiffers.delete(snapshot.id)
  capture.htmlDiffers.set(snapshot.id, differs(capture, snapshot.id, restored))
}

function captureStreamEnd(db: SqlDatabase, frameId: string) {
  const capture = captures.get(db)
  if (!capture?.closing || capture.closing.frameId !== frameId) return
  const found = raw<{ baseLength: number }>(
    db,
    'SELECT length("base") AS "baseLength" FROM streams WHERE "frameId" = ?',
    frameId,
  )[0]
  if (!found) return
  const base =
    found.baseLength <= capture.closing.room
      ? raw<{ base: string }>(db, 'SELECT "base" FROM streams WHERE "frameId" = ?', frameId)[0]?.base
      : undefined
  capture.ended = base === undefined ? { baseLength: found.baseLength } : { baseLength: base.length, base }
}

export function hasPendingPropertyVersion(db: SqlDatabase, frameId: string) {
  return (
    run(
      db,
      build.select({ id: propertyHistory.frameId }).from(propertyHistory).where(eq(propertyHistory.frameId, frameId)),
    ).length > 0
  )
}

export function propertyReceipt(db: SqlDatabase, requestId: string) {
  const [row] = run<{ digest: string; version: number; changed: number; expiresAt: number; inverse: string | null }>(
    db,
    build.select().from(propertyEdits).where(eq(propertyEdits.requestId, requestId)),
  )
  if (row) return { ...row, changed: !!row.changed }
}

export function rememberPropertyEdit(db: SqlDatabase, receipt: typeof propertyEdits.$inferInsert) {
  run(db, build.delete(propertyEdits).where(lte(propertyEdits.expiresAt, Date.now())))
  run(db, build.insert(propertyEdits).values(receipt))
}

export function consumePropertyInverse(db: SqlDatabase, requestId: string, inverse: string) {
  const updated = run(
    db,
    build
      .update(propertyEdits)
      .set({ inverse: null })
      .where(
        and(
          eq(propertyEdits.requestId, requestId),
          eq(propertyEdits.inverse, inverse),
          gt(propertyEdits.expiresAt, Date.now()),
        ),
      )
      .returning({ id: propertyEdits.requestId }),
  )
  return updated.length === 1
}
