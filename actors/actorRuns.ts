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

/*
 * The server keeps history, activity and sign-off in Postgres. Return the changes it needs even when it has no
 * local copy of the frames.
 */

const sinks = new WeakMap<SqlDatabase, string[]>()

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

export type ClosedStream = { frameId: string; baseLength: number; base?: string }

/**
 * Capture effects inside the transaction. Convert a stream's base to stored HTML after the command finishes so
 * history cannot consume command IDs.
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

/** Use the base at deletion time. A stream may open and close in one command, even when closing writes no HTML. */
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

/** Budget the reply before adding previous documents for history. Retain lengths for those that do not fit. */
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
    if (prior === null) {
      frames.push({ id, change: 'created', after, htmlChanged: true })
      continue
    }
    const before = prior ? fieldsOf(prior) : after
    const htmlChanged = capture.htmlDiffers.get(id) ?? false
    const closes = closed?.frameId === id
    if (!htmlChanged && !closes && JSON.stringify(before) === JSON.stringify(after)) continue
    const effect: RunFrameEffect = { id, change: 'updated', before, after, htmlChanged }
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

function withoutDocuments({ html: _html, stored: _stored, ...entry }: Json): Json {
  return entry
}

/** Keep receipts small so more request IDs survive. Retries can fetch documents separately. */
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

function fieldsOf(captured: NonNullable<CapturedFrame> | { row: Record<string, unknown> }): Omit<ActorFrame, 'html'> {
  const { approval, ...rest } = captured.row as unknown as Omit<ActorFrame, 'approval' | 'html'> & {
    approval: string | null
  }
  return normalizeFrameFields({
    ...rest,
    approval: typeof approval === 'string' ? (JSON.parse(approval) as FrameApproval) : null,
  }) as Omit<ActorFrame, 'html'>
}
