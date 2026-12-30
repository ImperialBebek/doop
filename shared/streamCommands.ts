import { createHash } from 'node:crypto'
import { COMPONENT_ISSUE_CODES, type ComponentDef, type ComponentIssue } from './components.ts'
import { decodeEscapedHtml, looksEscapedHtml } from './escapedHtml.ts'
import {
  InvalidCommandError,
  SURFACES,
  composeWithSupplies,
  withCanvasSupplies,
  type CanvasSupplies,
  type FrameCommandStore,
} from './frameCommands.ts'
import { isRecord } from './isRecord.ts'
import { sameSource, storedForm, topSettled } from './frameCompose.ts'
import { fieldsAfter, isDesignChange, type FrameFields } from './frameFields.ts'
import { restingHtml } from './frameRest.ts'
import { refuseUnclosedUses } from './writeRefusal.ts'
import { EMBEDDED_MIN_LENGTH, newInlineData, type InlineData, type Surface } from './inlineData.ts'
import { applyRename, type TokenRename } from './tokenCommands.ts'
import type { Frame } from './types.ts'

export interface StreamWriter {
  name: string
}

export interface StreamRecord<W extends StreamWriter = StreamWriter> {
  actor: W
  /** the opening chunk was HTML-escaped: every chunk of the stream is decoded */
  escaped: boolean
  /** when it last received a chunk: an idle stream is settled only while this is still so */
  lastActivity: number
  /** The design before the first chunk determines which inline data and enum assignments can be reused. */
  base: string
  /** Raw tail before component expansion, used to detect inline data split across chunks. */
  tail: string
  /** Report issues from earlier chunks when the stream finishes. */
  issues: ComponentIssue[]
  /** token renames the frame has to take when the stream closes (done chunk or idle) */
  renames: TokenRename[]
}

export interface StreamStore<W extends StreamWriter = StreamWriter> {
  stream(frameId: string): StreamRecord<W> | undefined
  keepStream(frameId: string, record: StreamRecord<W>): void
  dropStream(frameId: string): void
}

/* Keep room for line breaks and string joins too. The threshold counts
   base64 characters, while the tail includes their separators. */
const STREAM_TAIL_CHARS = 2 * EMBEDDED_MIN_LENGTH

export interface StreamHost<W extends StreamWriter = StreamWriter>
  extends StreamStore<W>, Pick<FrameCommandStore, 'leanFrames' | 'components' | 'supplies' | 'prepareWhole'> {
  prepareChunk(
    piece: string,
    soFar: string,
    by: string,
    base: string,
  ): { html: string; issues: ComponentIssue[]; adopted: ComponentDef[] }
}

export interface ChunkWrite<W extends StreamWriter = StreamWriter> {
  /** the chunk opens the stream: it replaced the design (`start`) or no stream was open */
  starting: boolean
  html: string
  issues: ComponentIssue[]
  changed: ComponentDef[]
  moved: ComponentDef[]
  adopted: ComponentDef[]
  stream: StreamRecord<W>
}

export interface ChunkOptions {
  start?: boolean
  done?: boolean
  /** Reject an unclosed <doop-use> inside an override immediately. Later chunks cannot close it. */
  refuseUnclosed?: boolean
}

/**
 * Detect escaping only on the first chunk. A later literal &lt; could belong to a code sample. The final pass
 * resolves tags split across chunks.
 */
export function chunkWrite<W extends StreamWriter>(
  host: StreamHost<W>,
  frameId: string,
  prior: string,
  chunk: string,
  actor: W,
  opts: ChunkOptions,
  now: number,
  open: StreamRecord<W> | undefined = host.stream(frameId),
): ChunkWrite<W> {
  const starting = !!opts.start || !open
  const escaped = starting ? looksEscapedHtml(chunk) : open.escaped
  const piece = escaped ? decodeEscapedHtml(chunk) : chunk
  const base = starting ? prior : open.base
  const chunked = host.prepareChunk(piece, opts.start ? '' : prior, actor.name, base)
  if (opts.refuseUnclosed) refuseUnclosedUses(chunked.issues.filter((issue) => issue.inOverride))
  const carried = [...(starting ? [] : open.issues), ...chunked.issues]
  const joined = opts.start ? chunked.html : prior + chunked.html
  /* a stream begun again over an open one keeps the renames that one still had to take */
  const renames = open?.renames ?? []
  const whole = opts.done
    ? host.prepareWhole(frameId, joined, base, actor.name, carried, { refuseUnclosed: opts.refuseUnclosed })
    : undefined
  const html = whole
    ? whole.html
    : renames.length
      ? joined
      : midStreamDocument(joined, host.components(), () => host.supplies(), host.leanFrames)
  const stream: StreamRecord<W> = {
    actor: starting ? actor : open.actor,
    escaped,
    lastActivity: now,
    base,
    tail: ((starting ? '' : open.tail) + piece).slice(-STREAM_TAIL_CHARS),
    issues: whole ? [] : carried,
    renames,
  }
  host.keepStream(frameId, stream)
  return {
    starting,
    html,
    issues: whole?.issues ?? [],
    changed: whole?.changed ?? [],
    moved: whole?.moved ?? [],
    adopted: chunked.adopted,
    stream,
  }
}

/** Replace generated blocks between chunks so previews stay styled without accumulating duplicate tags. */
function midStreamDocument(
  html: string,
  components: readonly ComponentDef[],
  supplies: () => CanvasSupplies,
  leanFrames: boolean,
): string {
  return storedForm(topSettled(html) ? withCanvasSupplies(html, supplies()) : html, components, leanFrames)
}

/**
 * Check raw chunks together to catch split data URIs and base64. Expanded HTML can contain component images the
 * agent never uploaded. completes flags a match that began in an earlier chunk.
 */
export function chunkInlineData(
  chunk: string,
  { start, stream, html }: { start?: boolean; stream: Pick<StreamRecord, 'base' | 'tail'> | undefined; html: string },
): { found: InlineData[]; completes: boolean } | null {
  const base = () => stream?.base ?? html
  const before = start ? '' : (stream?.tail ?? html.slice(-STREAM_TAIL_CHARS))
  const found = before + chunk ? newInlineData(before + chunk, base) : []
  if (!found.length) return null
  return { found, completes: !!before && !(chunk && newInlineData(chunk, base).length) }
}

export function isIdleStream<R extends StreamRecord>(record: R | undefined, lastActivity: number): record is R {
  return !!record && record.lastActivity === lastActivity
}

/**
 * A stream may close without a final chunk. Apply deferred renames and styles, returning HTML only if storage
 * changes.
 */
export function streamClosing<W extends StreamWriter>(
  host: Pick<StreamHost<W>, 'stream' | 'dropStream' | 'components' | 'supplies' | 'leanFrames'>,
  frameId: string,
  html: string | undefined,
): { stream: StreamRecord<W>; html?: string } | undefined {
  const stream = host.stream(frameId)
  if (!stream) return undefined
  host.dropStream(frameId)
  if (html === undefined) return { stream }
  let renamed = html
  for (const rename of stream.renames) renamed = applyRename(renamed, rename)
  const components = host.components()
  const next = storedForm(composeWithSupplies(renamed, components, host.supplies()), components, host.leanFrames)
  return sameSource(next, html, components, host.leanFrames) ? { stream } : { stream, html: next }
}

/** Idle settlement catches component changes skipped during streaming. */
export function settlingWrite(
  host: Pick<StreamHost, 'prepareWhole' | 'components' | 'leanFrames' | 'stream'>,
  frameId: string,
  html: string,
  by: string,
) {
  const base = host.stream(frameId)?.base ?? ''
  const prepared = host.prepareWhole(frameId, html, base, by, [])
  const changed = !sameSource(prepared.html, html, host.components(), host.leanFrames)
  return { ...prepared, html: changed ? prepared.html : undefined }
}

/** Token renames while the frame is streamed into: held for the stream's close, with its
 *  block (true), or not streamed into (false), to be rewritten now. */
export function deferRename(store: StreamStore, frameId: string, renames: readonly TokenRename[]): boolean {
  const stream = store.stream(frameId)
  if (!stream) return false
  if (renames.length) store.keepStream(frameId, { ...stream, renames: [...stream.renames, ...renames] })
  return true
}

export type CarriedStream = Omit<StreamRecord, 'base'> & { base?: string }

/** An omitted base reuses the host's previous design if available. */
export function carryStream(store: StreamStore, frameId: string, carried: CarriedStream | null) {
  if (carried === null) return store.dropStream(frameId)
  const base = carried.base ?? store.stream(frameId)?.base ?? ''
  store.keepStream(frameId, { ...carried, base })
}

export function baseDigest(base: string): { baseLength: number; baseHash: string } {
  return { baseLength: base.length, baseHash: createHash('sha256').update(base).digest('hex') }
}

/** Omit stream to use the host's record. Null clears it, and a value replaces it before dispatch. */
export type StreamCommand =
  | {
      type: 'append-frame-html'
      frameId: string
      chunk: string
      actor: StreamWriter
      start?: boolean
      done?: boolean
      ifUpdatedAt?: number
      inline?: Surface
      stream?: CarriedStream | null
    }
  | { type: 'settle-stream'; frameId: string; lastActivity: number; stream?: CarriedStream | null }
  | { type: 'close-stream'; frameId: string; lastActivity: number; stream?: CarriedStream | null }

export const STREAM_COMMAND_TYPES: readonly string[] = ['append-frame-html', 'settle-stream', 'close-stream']

export interface StreamCommandStore extends FrameCommandStore, StreamHost {}

interface StreamFrameWrite {
  frame: Frame
  stored: string
}

/** A stale idle check leaves the stream open and returns applied=false. */
export type StreamCommandOutcome =
  | {
      ok: true
      applied: boolean
      frame?: Frame
      stored: string | null
      /** how many times the frame was written (a chunk, then its close) */
      writes: number
      issues: ComponentIssue[]
      changed: ComponentDef[]
      moved: ComponentDef[]
      adopted: ComponentDef[]
      stream: StreamRecord | null
      started: boolean
    }
  | { ok: false; missing: true }
  | { ok: false; conflict: FrameFields }
  | { ok: false; inline: InlineData[]; completes: boolean }

export function runStreamCommand(
  store: StreamCommandStore,
  command: StreamCommand,
  now: () => number = Date.now,
): StreamCommandOutcome {
  checkStreamCommand(command)
  if (command.stream !== undefined) carryStream(store, command.frameId, command.stream)
  if (command.type === 'append-frame-html') return appendChunk(store, command, now)
  const record = store.stream(command.frameId)
  if (!isIdleStream(record, command.lastActivity)) return quiet(store, command.frameId)
  return command.type === 'settle-stream'
    ? settle(store, command.frameId, record, now)
    : close(store, command.frameId, record, now)
}

function appendChunk(
  store: StreamCommandStore,
  command: Extract<StreamCommand, { type: 'append-frame-html' }>,
  now: () => number,
): StreamCommandOutcome {
  const before = store.frame(command.frameId)
  if (!before) return { ok: false, missing: true }
  if (command.ifUpdatedAt !== undefined && before.updatedAt !== command.ifUpdatedAt)
    return { ok: false, conflict: before }
  const prior = store.frameHtml(command.frameId) ?? ''
  const open = store.stream(command.frameId)
  const inline = chunkInlineData(command.chunk, { start: command.start, stream: open, html: prior })
  if (inline) return { ok: false, inline: inline.found, completes: inline.completes }
  /* an agent's chunk (it names its surface) is refused for a <doop-use> it leaves open */
  const opts = { start: command.start, done: command.done, refuseUnclosed: !!command.inline }
  const write = chunkWrite(store, command.frameId, prior, command.chunk, command.actor, opts, now(), open)
  let frame = writeHtml(store, before, prior, write.html, command.actor.name, now)
  let writes = 1
  let stream: StreamRecord | null = write.stream
  if (command.done) {
    const closing = streamClosing(store, command.frameId, frame.frame.html)
    stream = null
    if (closing?.html !== undefined) {
      frame = writeHtml(store, fieldsOf(frame.frame), frame.frame.html, closing.html, write.stream.actor.name, now)
      writes++
    }
  }
  return {
    ok: true,
    applied: true,
    frame: frame.frame,
    stored: frame.stored,
    writes,
    issues: write.issues,
    changed: write.changed,
    moved: write.moved,
    adopted: write.adopted,
    stream,
    started: write.starting,
  }
}

function settle(store: StreamCommandStore, frameId: string, record: StreamRecord, now: () => number) {
  const before = store.frame(frameId)
  const prior = before && store.frameHtml(frameId)
  if (!before || prior === undefined) return close(store, frameId, record, now)
  const settled = settlingWrite(store, frameId, prior, record.actor.name)
  const written =
    settled.html === undefined ? undefined : writeHtml(store, before, prior, settled.html, record.actor.name, now)
  const closed = close(store, frameId, record, now, written)
  return { ...closed, issues: settled.issues, changed: settled.changed, moved: settled.moved }
}

function close(
  store: StreamCommandStore,
  frameId: string,
  record: StreamRecord,
  now: () => number,
  written?: StreamFrameWrite,
): Extract<StreamCommandOutcome, { ok: true }> {
  const before = written ? fieldsOf(written.frame) : store.frame(frameId)
  const prior = written ? written.frame.html : before && store.frameHtml(frameId)
  const closing = streamClosing(store, frameId, prior)
  let frame = written
  let writes = written ? 1 : 0
  if (before && prior !== undefined && closing?.html !== undefined) {
    frame = writeHtml(store, before, prior, closing.html, record.actor.name, now)
    writes++
  }
  const shown = frame?.frame ?? (before && prior !== undefined ? { ...before, html: prior } : undefined)
  return {
    ok: true,
    applied: true,
    ...(shown ? { frame: shown } : {}),
    stored: frame?.stored ?? null,
    writes,
    issues: [],
    changed: [],
    moved: [],
    adopted: [],
    stream: null,
    started: false,
  }
}

function quiet(store: StreamCommandStore, frameId: string): StreamCommandOutcome {
  return {
    ok: true,
    applied: false,
    stored: null,
    writes: 0,
    issues: [],
    changed: [],
    moved: [],
    adopted: [],
    stream: store.stream(frameId) ?? null,
    started: false,
  }
}

/** Stream writes advance the frame version. */
function writeHtml(
  store: StreamCommandStore,
  before: FrameFields,
  prior: string,
  html: string,
  by: string,
  now: () => number,
): StreamFrameWrite {
  const next = fieldsAfter(store, before, {}, by, now, isDesignChange({ html }, { ...before, html: prior }))
  const stored = store.compactFrames ? restingHtml(html, store.components()) : html
  store.updateFrame(next, { html, stored })
  return { frame: { ...next, html }, stored }
}

function fieldsOf(frame: Frame): FrameFields {
  const { html: _html, rendered: _rendered, ...fields } = frame
  return fields
}

function checkWriter(actor: unknown, what: string) {
  if (!isRecord(actor) || typeof actor.name !== 'string') throw new InvalidCommandError(`${what} has no writer`)
}

function checkIssues(issues: unknown) {
  const codes: readonly unknown[] = COMPONENT_ISSUE_CODES
  const valid = (issue: unknown) => isRecord(issue) && codes.includes(issue.code) && typeof issue.message === 'string'
  if (!Array.isArray(issues) || !issues.every(valid))
    throw new InvalidCommandError('stream.issues is not a list of issues')
}

function checkRenames(renames: unknown) {
  const valid = (rename: unknown) =>
    isRecord(rename) &&
    (rename.kind === 'token' || rename.kind === 'theme') &&
    typeof rename.from === 'string' &&
    typeof rename.to === 'string'
  if (!Array.isArray(renames) || !renames.every(valid))
    throw new InvalidCommandError('stream.renames is not a list of renames')
}

function checkRecord(stream: unknown) {
  if (stream === null || stream === undefined) return
  checkCarriedStream(stream)
}

export function checkCarriedStream(stream: unknown) {
  if (!isRecord(stream)) throw new InvalidCommandError('stream is not a stream')
  checkWriter(stream.actor, 'stream')
  if (typeof stream.escaped !== 'boolean') throw new InvalidCommandError('stream.escaped is not a boolean')
  if (!Number.isFinite(stream.lastActivity)) throw new InvalidCommandError('stream.lastActivity is not a finite number')
  if ((stream.base !== undefined && typeof stream.base !== 'string') || typeof stream.tail !== 'string')
    throw new InvalidCommandError('stream.base and stream.tail are not strings')
  checkIssues(stream.issues)
  checkRenames(stream.renames)
}

export function isStreamCommand(command: { type?: unknown }): boolean {
  return STREAM_COMMAND_TYPES.includes(command.type as string)
}

export function checkStreamCommand(command: unknown): asserts command is StreamCommand {
  if (!isRecord(command)) throw new InvalidCommandError('not an object')
  if (!isStreamCommand(command)) throw new InvalidCommandError(`unknown type ${String(command.type)}`)
  if (typeof command.frameId !== 'string' || !command.frameId) throw new InvalidCommandError('no frame id')
  checkRecord(command.stream)
  if (command.type === 'append-frame-html') {
    if (typeof command.chunk !== 'string') throw new InvalidCommandError('chunk is not a string')
    checkWriter(command.actor, 'append-frame-html')
    for (const flag of ['start', 'done'] as const)
      if (command[flag] !== undefined && typeof command[flag] !== 'boolean')
        throw new InvalidCommandError(`${flag} is not a boolean`)
    if (command.ifUpdatedAt !== undefined && !Number.isFinite(command.ifUpdatedAt))
      throw new InvalidCommandError('ifUpdatedAt is not a finite number')
    if (command.inline !== undefined && !SURFACES.includes(command.inline))
      throw new InvalidCommandError('unknown surface')
    return
  }
  if (!Number.isFinite(command.lastActivity)) throw new InvalidCommandError('lastActivity is not a finite number')
}
