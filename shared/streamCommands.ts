import { createHash } from 'node:crypto'
import { COMPONENT_ISSUE_CODES, type ComponentDef, type ComponentIssue } from './components.ts'
import { decodeEscapedHtml, looksEscapedHtml } from './escapedHtml.ts'
import {
  InvalidCommandError,
  SURFACES,
  composeWithSupplies,
  fieldsAfter,
  isRecord,
  withCanvasSupplies,
  type CanvasSupplies,
  type FrameCommandStore,
} from './frameCommands.ts'
import { sameSource, storedForm, topSettled } from './frameCompose.ts'
import { isDesignChange, type FrameFields } from './frameFields.ts'
import { restingHtml } from './frameRest.ts'
import type { PrepareOptions } from './framePipeline.ts'
import { refuseUnclosedUses } from './writeRefusal.ts'
import { EMBEDDED_MIN_LENGTH, newInlineData, type InlineData, type Surface } from './inlineData.ts'
import { applyRename, type TokenRename } from './tokenCommands.ts'
import type { Frame } from './types.ts'

/**
 * Streams into a frame (`append_frame_html`): the commands of the canvas write entry that
 * carry one (server/canvas/canvasWrites.ts: `append-frame-html`, one chunk; `settle-stream`, an idle
 * stream's whole-document pass and its close; `close-stream`, a close without it), as one
 * host that keeps a canvas runs them, and the rules both hosts run them by.
 *
 * A stream's state (`StreamRecord`: who streams, whether it arrived escaped, when it last
 * received a chunk, the design it replaced, the end of what it sent, what its chunks had to
 * say about the uses they expanded, the token renames it still has to take) is kept by the
 * host beside the frame, through `StreamStore`: the server in memory (server/canvas/actions.ts),
 * a canvas actor in a row of its own (`streams`, actors/actor-db/schema.ts), since an actor
 * forgets what is not stored when it sleeps.
 *
 * The rules, which the server's actions call as they are: what a chunk writes and the stream
 * it leaves (`chunkWrite`), the inline-data check of a chunk joined to the end of its stream
 * (`chunkInlineData`), the document a stream closes with (`streamClosing`), what settling an
 * idle stream writes (`settlingWrite`), and a token rename held for a frame being streamed
 * into (`deferRename`). The server adds around them what only it does (the room, design
 * history, activity, the playback, propagation). A canvas actor runs the commands whole here
 * (`runStreamCommand`, actors/actorStreamStore.ts), today only as dry runs (`CanvasActor.dryRun`,
 * .context/plans/actor-owns-writes.md step 3). The parity tests
 * (tests/actorStreamCommands.test.ts) hold the two against each other.
 */

/** Who streams: a name at least. The server keeps its `Actor`, which the room is told of. */
export interface StreamWriter {
  name: string
}

/** One stream into a frame, as a host keeps it. */
export interface StreamRecord<W extends StreamWriter = StreamWriter> {
  actor: W
  /** the opening chunk was HTML-escaped: every chunk of the stream is decoded */
  escaped: boolean
  /** when it last received a chunk: an idle stream is settled only while this is still so */
  lastActivity: number
  /** the frame's HTML before the opening chunk replaced it: what a later chunk may carry over
   *  (shared/inlineData.ts compares against it) */
  base: string
  /** the end of the agent's stream as it sent it, before components expanded: what the next
   *  chunk is joined to, so base64 split across chunks is seen whole */
  tail: string
  /** what the chunks had to say about the uses they expanded, for the done chunk */
  issues: ComponentIssue[]
  /** token renames the frame has to take when the stream closes (done chunk or idle) */
  renames: TokenRename[]
}

/** Where a host keeps its streams, by frame. */
export interface StreamStore<W extends StreamWriter = StreamWriter> {
  stream(frameId: string): StreamRecord<W> | undefined
  /** keep this as the frame's stream, in place of any it had */
  keepStream(frameId: string, record: StreamRecord<W>): void
  dropStream(frameId: string): void
}

/* Keep room for line breaks and string joins too. The threshold counts
   base64 characters, while the tail includes their separators. */
const STREAM_TAIL_CHARS = 2 * EMBEDDED_MIN_LENGTH

/** What a stream's chunks and its settling are prepared with: the canvas's definitions and
 *  what it supplies, how it stores frames, and the two passes of the write pipeline as the
 *  host runs them (the server's with its library adoption and the room, an actor's over its
 *  rows). */
export interface StreamHost<W extends StreamWriter = StreamWriter> extends StreamStore<W> {
  readonly leanFrames: boolean
  components(): readonly ComponentDef[]
  supplies(): CanvasSupplies
  /** a chunk's own pass: its `<doop-use>` expanded (shared/framePipeline.ts `prepareChunk`) */
  prepareChunk(
    piece: string,
    soFar: string,
    by: string,
  ): { html: string; issues: ComponentIssue[]; adopted: ComponentDef[] }
  /** the whole-document pass any write gets, finished with what the canvas supplies and in the
   *  form memory holds it; `carried` are issues said before, reported with its own */
  prepareWhole(
    frameId: string,
    html: string,
    prior: string,
    by: string,
    carried: readonly ComponentIssue[],
    options?: PrepareOptions,
  ): { html: string; issues: ComponentIssue[]; changed: ComponentDef[]; moved: ComponentDef[] }
}

/** What a chunk writes: the frame's HTML as memory would hold it, and the stream it leaves
 *  (kept; on the done chunk `streamClosing` drops it). */
export interface ChunkWrite<W extends StreamWriter = StreamWriter> {
  /** the chunk opens the stream: it replaced the design (`start`) or no stream was open */
  starting: boolean
  html: string
  /** the done chunk: what its whole-document pass found, carried issues included */
  issues: ComponentIssue[]
  changed: ComponentDef[]
  moved: ComponentDef[]
  /** components the chunk's own pass took up from the workspace library */
  adopted: ComponentDef[]
  stream: StreamRecord<W>
}

export interface ChunkOptions {
  start?: boolean
  done?: boolean
  /** an agent's chunk: a `<doop-use>` its override markup leaves open is refused at once (no
   *  later chunk can close it), and the done chunk's whole pass refuses one left open anywhere
   *  (shared/writeRefusal.ts). Refused, nothing is written and the stream stays as it was */
  refuseUnclosed?: boolean
}

/**
 * The next chunk of a stream into a frame holding `prior` (as memory holds it). An agent that
 * escapes its opening chunk escapes the whole stream, so the verdict is latched there: a chunk
 * mid-design can hold a legitimate `&lt;` (a code sample) and is never sniffed on its own. The
 * chunk's uses are expanded as it arrives; until the done chunk the document gets the canvas's
 * tokens and fonts once its top has settled, so a mid-stream screenshot shows them, except
 * while a token rename waits for the stream to close (the block stays as written, under the
 * names the frame uses). The done chunk settles the whole document: a `<doop-use>` split
 * across chunks, the component stylesheets, a main written in the stream, the faces of the
 * library fonts it names. The stream is kept as this chunk leaves it. `open` is the frame's
 * stream as the caller has already read it.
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
  const chunked = host.prepareChunk(piece, opts.start ? '' : prior, actor.name)
  /* a tag left open in an override is whole already: no later chunk closes it, and waiting for
     the done chunk would leave this one saved, so the chunk is refused now */
  if (opts.refuseUnclosed) refuseUnclosedUses(chunked.issues.filter((issue) => issue.inOverride))
  const carried = [...(starting ? [] : open.issues), ...chunked.issues]
  const joined = opts.start ? chunked.html : prior + chunked.html
  /* a stream begun again over an open one keeps the renames that one still had to take */
  const renames = open?.renames ?? []
  const whole = opts.done
    ? host.prepareWhole(frameId, joined, prior, actor.name, carried, { refuseUnclosed: opts.refuseUnclosed })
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
    base: starting ? prior : open.base,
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

/** A document still streaming in, in the form memory holds it: once its top has settled, with
 *  what the canvas supplies (shared/frameCommands.ts `withCanvasSupplies`), which is only
 *  read then. Each pass replaces the blocks the last one wrote, so chunks never stack them. */
function midStreamDocument(
  html: string,
  components: readonly ComponentDef[],
  supplies: () => CanvasSupplies,
  leanFrames: boolean,
): string {
  return storedForm(topSettled(html) ? withCanvasSupplies(html, supplies()) : html, components, leanFrames)
}

/** What a chunk adds of inline data, read as the agent wrote it: the end of its stream so far
 *  joined to this chunk, so a data: URI's prefix split across chunks is caught, and so is a
 *  block of base64 text sent in pieces each too short to be one. Never the HTML of a stream in
 *  progress, where a component's image expanded mid-stream would read as an upload; a chunk
 *  appended after its stream ended is joined to the frame as memory holds it. Compared with the
 *  design the stream replaced: a rework may carry over what the frame had. `completes`: the
 *  chunk alone adds none, it completes what earlier chunks began (already in the frame). Null
 *  for nothing found. */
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

/** The stream is the one found idle: open, and with no chunk since (`lastActivity`). */
export function isIdleStream<R extends StreamRecord>(record: R | undefined, lastActivity: number): record is R {
  return !!record && record.lastActivity === lastActivity
}

/** A stream's close: it is dropped, and the frame (when there is one, holding `html` as memory
 *  holds it) takes the renames it waited for and the canvas's styles and supplies, which a
 *  stream ending without its done chunk (the agent went idle, a replace cut it off) never got.
 *  `html` in the answer only when that changes what is stored (a finished stream already has
 *  them). Undefined when the frame has no stream. */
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

/** An idle stream's whole-document pass over the frame's HTML as memory holds it (a component
 *  change skipped while it streamed, the stylesheets, a main written in it); `html` only when
 *  that changes what is stored. The close follows (`streamClosing`). */
export function settlingWrite(
  host: Pick<StreamHost, 'prepareWhole' | 'components' | 'leanFrames'>,
  frameId: string,
  html: string,
  by: string,
) {
  const prepared = host.prepareWhole(frameId, html, html, by, [])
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

/** A stream as a caller hands it over: its `base` (the whole design it replaced) may be left
 *  out once the host holds the stream, which then keeps the base it has. */
export type CarriedStream = Omit<StreamRecord, 'base'> & { base?: string }

/** Keep the stream a caller handed over as the frame's (null: none is open), so a host that
 *  has not kept streams itself runs from the caller's state. A stream with no `base` keeps
 *  the one the host holds, or none when it holds no stream. */
export function carryStream(store: StreamStore, frameId: string, carried: CarriedStream | null) {
  if (carried === null) return store.dropStream(frameId)
  const base = carried.base ?? store.stream(frameId)?.base ?? ''
  store.keepStream(frameId, { ...carried, base })
}

/** A stream's base as an answer carries it: its length and a hash, never the document. */
export function baseDigest(base: string): { baseLength: number; baseHash: string } {
  return { baseLength: base.length, baseHash: createHash('sha256').update(base).digest('hex') }
}

/* ------------------------------------------------------------------ */
/* The commands, over a store                                          */
/* ------------------------------------------------------------------ */

/** The stream commands, as a host that keeps the canvas takes them. `stream`: the frame's
 *  stream as the caller holds it, kept in place of the host's own before the command runs
 *  (`carryStream`; null: none is open), so a host that has not kept streams itself runs the
 *  command from the same state; left out, the host's own is read. */
export type StreamCommand =
  | {
      type: 'append-frame-html'
      frameId: string
      chunk: string
      actor: StreamWriter
      start?: boolean
      done?: boolean
      /** written only while the frame is still at this version */
      ifUpdatedAt?: number
      inline?: Surface
      stream?: CarriedStream | null
    }
  | { type: 'settle-stream'; frameId: string; lastActivity: number; stream?: CarriedStream | null }
  | { type: 'close-stream'; frameId: string; lastActivity: number; stream?: CarriedStream | null }

export const STREAM_COMMAND_TYPES: readonly string[] = ['append-frame-html', 'settle-stream', 'close-stream']

/** What a host that runs the stream commands whole reads and writes. */
export interface StreamCommandStore extends FrameCommandStore, StreamHost {}

/** A frame write of a stream: the frame as memory would hold it and its HTML as stored. */
interface StreamFrameWrite {
  frame: Frame
  stored: string
}

/** What a stream command did. `applied: false`: a settle or close of a stream that is not the
 *  one found idle (gone, or sent to since), which writes nothing. */
export type StreamCommandOutcome =
  | {
      ok: true
      applied: boolean
      /** the frame as the command leaves it, absent when the frame is gone */
      frame?: Frame
      /** its HTML as stored, when the command wrote it */
      stored: string | null
      /** how many times the frame was written (a chunk, then its close) */
      writes: number
      issues: ComponentIssue[]
      changed: ComponentDef[]
      moved: ComponentDef[]
      adopted: ComponentDef[]
      /** the stream as the command leaves it: null once closed */
      stream: StreamRecord | null
      /** the chunk opened the stream */
      started: boolean
    }
  | { ok: false; missing: true }
  | { ok: false; conflict: FrameFields }
  | { ok: false; inline: InlineData[]; completes: boolean }

/** Run a stream command over a store, in the order the server's local host runs it
 *  (server/canvas/canvasWrites.ts). `now` is when it runs. Checked first (`checkStreamCommand`). */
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
  /* what the chunk is joined to is derived from: the frame rendered whole */
  const prior = store.frameHtml(command.frameId) ?? ''
  /* read once: the guard and the chunk both work from it */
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

/** The close of a stream, after `written` if the command wrote the frame first. */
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

/** A frame's HTML written as the server's store writes it (store.updateFrame): a version past
 *  the one it had, the writer's name, sign-off sent back to review by a design change. */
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

/* ------------------------------------------------------------------ */
/* A command's shape, checked where it arrives                         */
/* ------------------------------------------------------------------ */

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

/** A stream as the caller sends it: null, or every field of its kind. */
function checkRecord(stream: unknown) {
  if (stream === null || stream === undefined) return
  checkCarriedStream(stream)
}

/** A stream as a caller hands it over (`CarriedStream`): every field of its kind, the base
 *  optional, or an `InvalidCommandError`. */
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

/** A stream command as it arrives (over the network, as JSON): one of these, of its shape, or
 *  an `InvalidCommandError` saying what is wrong, before anything is read or written. */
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
