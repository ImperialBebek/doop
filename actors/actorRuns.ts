import { normalizeFrameFields } from '../shared/frameFields.ts'
import { RENDERED_ANSWER_CHARS } from '../shared/frameWake.ts'
import type { FrameApproval } from '../shared/types.ts'
import {
  capturingFrames,
  frameRowAndLength,
  streamRow,
  type CapturedFrame,
  type FrameCapture,
  type SqlDatabase,
} from './actor-db/rows.ts'
import type { ActorFrame, DryRunAnswer, Json, RunEffects, RunFrameEffect, RunResult } from './actor.ts'

/**
 * What a command committed in a canvas actor (`CanvasActor.run`) leaves for the server to file,
 * worked out over the actor's rows: a module of its own so the server's tests run it with this
 * very code over Node's SQLite (tests/actorRuns.fast.test.ts); the types it answers are declared in
 * actors/actor.ts, as an actor operation's must be.
 *
 * The server keeps frame versions, activity and sign-off in Postgres
 * (.context/reference/actor-writes.md), so a committed command answers, beside what
 * it did, what the server needs to file them without reading HTML of its own: each frame it
 * created, changed or deleted with its fields before and after, whether its stored HTML changed
 * and, where a version is filed, the stored HTML it replaced (`replaced`, while the answer has
 * room: everything an answer carries counts, the answer itself first), the frames whose design
 * changed (their sign-off is withdrawn), and the activity lines the command's own code said.
 *
 * A stream's chunk files no version, as on the server: the version is the design the stream
 * replaced, filed when the stream closes (a `done` chunk, a settle or a close, whether or not
 * the close changed the HTML), from the base its row kept as it went, at rest as writes store.
 */

/* database → the activity lines said by the command running over it */
const sinks = new WeakMap<SqlDatabase, string[]>()

/** An activity line the command running over `db` says (a component made, updated, deleted…);
 *  nothing when no run is listening (a dry run). */
export function noteActivity(db: SqlDatabase, line: string) {
  sinks.get(db)?.push(line)
}

/** Take back the last line said: a part of the command undone (one entry of `create-components`). */
export function unsayActivity(db: SqlDatabase) {
  sinks.get(db)?.pop()
}

/** How a command files design history: by the HTML each write replaced (`write`), only at a
 *  stream's close from the base it kept (`stream-close`), or never (`stream-chunk`). */
export type Versioning = { kind: 'write' } | { kind: 'stream-chunk' } | { kind: 'stream-close'; frameId: string }

/** The stream a command closed: the frame, and the base its row kept (the design the stream
 *  replaced) at rest, as a version files it: its length always, itself while it was read. */
export type ClosedStream = { frameId: string; baseLength: number; base?: string }

/**
 * Run `work` (a command, over `db`), keeping what it replaced and what it said, and answer its
 * answer with the effects of what it wrote. Synchronous, inside the caller's transaction: the
 * rows read after `work` are what the transaction will commit. The earlier HTML kept, and then
 * carried, is bounded by one answer (`RENDERED_ANSWER_CHARS`), the answer itself counted first.
 * `atRest` turns a stream's base, kept as the stream holds it (the design rendered), into the
 * form a frame is stored in, by the rule writes store by; it runs after `work`, outside the
 * stream of ids the command mints from.
 */
export function withRunEffects(
  db: SqlDatabase,
  versioning: Versioning,
  work: () => DryRunAnswer,
  atRest: (html: string) => string = (html) => html,
): { answer: DryRunAnswer; effects: RunEffects } {
  const activity: string[] = []
  const closingId = versioning.kind === 'stream-close' ? versioning.frameId : undefined
  sinks.set(db, activity)
  let ran: { result: DryRunAnswer; capture: FrameCapture }
  try {
    ran = capturingFrames(
      db,
      {
        room: versioning.kind === 'write' ? RENDERED_ANSWER_CHARS : 0,
        ...(closingId ? { closing: { frameId: closingId, room: RENDERED_ANSWER_CHARS } } : {}),
      },
      work,
    )
  } finally {
    sinks.delete(db)
  }
  const { result: answer, capture } = ran
  if (!answer.ok) return { answer, effects: { frames: [], designChanged: [], activity: [], replacedLeftOut: false } }
  const closed = closingId === undefined ? undefined : closedStream(db, closingId, answer, capture, atRest)
  return {
    answer,
    effects: effectsOf(db, capture, activity, RENDERED_ANSWER_CHARS - sizeOf(answer), versioning, closed),
  }
}

/**
 * The stream the command closed, whatever the close wrote (a `done` chunk, a close, a settle
 * that changed nothing): its row went in this command and the frame holds none now. Its base
 * is the row's as it went, so a stream the command carried in (the server's base) or opened
 * and closed in one call (the HTML that stream replaced) files the right design. A settle or
 * close of a stream that was not the idle one (`applied: false`) closed nothing.
 */
function closedStream(
  db: SqlDatabase,
  frameId: string,
  answer: DryRunAnswer,
  capture: FrameCapture,
  atRest: (html: string) => string,
): ClosedStream | undefined {
  if ((answer as { applied?: boolean }).applied === false) return undefined
  const { ended } = capture
  if (!ended || streamRow(db, frameId)) return undefined
  if (ended.base === undefined) return { frameId, baseLength: ended.baseLength }
  const base = atRest(ended.base)
  return { frameId, baseLength: base.length, base }
}

/** strings longer than this are counted by their length, without building their JSON */
const DOCUMENT_CHARS = 1024

/** About how many characters `value` comes to as JSON: its long strings (the documents) by
 *  their length, as the answers' own bounds count them, the rest as JSON. */
function sizeOf(value: unknown): number {
  let documents = 0
  const json = JSON.stringify(value, (_key, inner: unknown) => {
    if (typeof inner !== 'string' || inner.length <= DOCUMENT_CHARS) return inner
    documents += inner.length
    return ''
  })
  return (json?.length ?? 0) + documents
}

/** The frames a command wrote, against their rows before it, and what of the HTML they
 *  replaced fits in `room` characters (the rest by length only, `replacedLeftOut`). A stream
 *  the command closed (`closed`) files its base for its frame, whether or not the close wrote
 *  the frame. */
export function effectsOf(
  db: SqlDatabase,
  capture: FrameCapture,
  activity: readonly string[],
  room: number,
  versioning: Versioning = { kind: 'write' },
  closed?: ClosedStream,
): RunEffects {
  const frames: RunFrameEffect[] = []
  const designChanged: string[] = []
  let replacedLeftOut = false
  /* what everything but the replaced documents costs, counted first */
  let left = room - JSON.stringify(activity).length
  const ids = new Set(capture.prior.keys())
  if (closed) ids.add(closed.frameId)
  for (const id of ids) {
    /* undefined: not written, only closed */
    const prior = capture.prior.get(id)
    const now = frameRowAndLength(db, id)
    if (!prior && !now) continue
    if (!now) {
      frames.push({ id, change: 'deleted', before: fieldsOf(prior!), htmlChanged: false })
      continue
    }
    const after = fieldsOf(now)
    /* a frame made by the command: its HTML is new, to be read */
    if (prior === null) {
      frames.push({ id, change: 'created', after, htmlChanged: true })
      continue
    }
    const before = prior ? fieldsOf(prior) : after
    const htmlChanged = capture.htmlDiffers.get(id) ?? false
    const closes = closed?.frameId === id
    if (!htmlChanged && !closes && JSON.stringify(before) === JSON.stringify(after)) continue
    const effect: RunFrameEffect = { id, change: 'updated', before, after, htmlChanged }
    /* what a version files: the HTML this write replaced, or a closing stream's base */
    let replaced: string | undefined
    if (closes) {
      effect.replacedLength = closed.baseLength
      replaced = closed.base
    } else if (versioning.kind === 'write' && htmlChanged && prior) {
      effect.replacedLength = prior.htmlLength
      replaced = prior.html
    }
    const size = JSON.stringify(effect).length
    if (effect.replacedLength !== undefined) {
      /* the document counted once, beside the effect that carries it */
      if (replaced !== undefined && replaced.length + size <= left) {
        effect.replaced = replaced
        left -= replaced.length
      } else replacedLeftOut = true
    }
    left -= size
    if (htmlChanged || before.width !== after.width || before.height !== after.height) designChanged.push(id)
    frames.push(effect)
  }
  return { frames, designChanged, activity: [...activity], replacedLeftOut }
}

type CommittedRun = Extract<RunResult, { committed: true }>

/** An entry of an answer without its documents (`html`, `stored`): their sizes stay. */
function withoutDocuments({ html: _html, stored: _stored, ...entry }: Json): Json {
  return entry
}

/**
 * What a request id keeps of a committed run (`CanvasActor.run`): everything but its documents
 * (the HTML and its stored form, wherever an answer carries them: the frame's, each written or
 * restyled frame's, a library carry's restyled frames'; the definitions; the HTML replaced), so
 * the window of ids kept stays wide. A repeat reads them.
 */
export function slimRun(result: CommittedRun): CommittedRun {
  const answer = withoutDocuments(result.answer as unknown as Json)
  delete answer.saved
  if (Array.isArray(answer.frames)) answer.frames = (answer.frames as Json[]).map(withoutDocuments)
  if (answer.replaced && typeof answer.replaced === 'object')
    answer.replaced = withoutDocuments(answer.replaced as Json)
  const library = answer.library as Json | undefined
  if (library && Array.isArray(library.restyled))
    answer.library = { ...library, restyled: (library.restyled as Json[]).map(withoutDocuments) }
  if (answer.ok) answer.tooLarge = true
  const frames = result.effects.frames.map(({ replaced: _replaced, ...effect }) => effect)
  const replacedLeftOut = result.effects.frames.some((effect) => effect.replaced !== undefined)
  return {
    ...result,
    answer: answer as unknown as DryRunAnswer,
    effects: { ...result.effects, frames, replacedLeftOut: result.effects.replacedLeftOut || replacedLeftOut },
  }
}

/** A captured row as the actor's frames are read everywhere else (`toFrame`), without HTML. */
function fieldsOf(captured: NonNullable<CapturedFrame> | { row: Record<string, unknown> }): Omit<ActorFrame, 'html'> {
  const { approval, ...rest } = captured.row as unknown as Omit<ActorFrame, 'approval' | 'html'> & {
    approval: string | null
  }
  return normalizeFrameFields({
    ...rest,
    approval: typeof approval === 'string' ? (JSON.parse(approval) as FrameApproval) : null,
  }) as Omit<ActorFrame, 'html'>
}
