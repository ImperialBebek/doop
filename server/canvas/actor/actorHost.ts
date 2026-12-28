import { reportRender } from '../components/componentRenderReports.ts'
import { setTimeout as sleep } from 'node:timers/promises'
import { nanoid } from 'nanoid'
import { actors } from './actorClient.ts'
import { newIdSeed } from '../../../shared/elementId.ts'
import type { Actor, Frame } from '../../../shared/types.ts'
import type {
  ActorComponent,
  ActorFrame,
  ActorRevision,
  CanvasContent,
  RevisionKey,
  CommittedWrite,
  DryRunAnswer,
  DryRunCommand,
  DryRunSettings,
  FramesIndex,
  RenderedFrames,
  ReplacedHtml,
  RunEffects,
  RunOptions,
  RunResult,
  ActorSeed,
  SeedOptions,
  SeedResult,
} from '../../../actors/actor.ts'
import * as actions from '../actions.ts'
import { dryRunSettingsFor } from './actorDryRun.ts'
import { noteActorFrame } from './actorFrames.ts'
import { appliedRevision, asFeeder, noteAppliedBaseline } from './actorWriters.ts'
import type { CanvasWrite } from '../canvasWrites.ts'
import { lastCommit } from '../../db/writes/commitQueue.ts'
import { refreshResident } from '../frames/compactResident.ts'
import { htmlLoaded } from '../frames/frameHtml.ts'
import { afterCommit, detached, mustHold, restOn, stand, transaction } from '../../db/writes/journal.ts'
import { runResolvingLibraries } from '../components/libraryAttachment.ts'
import { store } from '../store.ts'
import { currentOperation, WorkBudgetError } from '../workBudget.ts'
import { renderActorFrame, sameDefinitions } from './actorRender.ts'
import { refuseOverTyping } from '../frames/frameInUse.ts'
import { needsWaking } from '../frames/frameRest.ts'
import { WORKER_THRESHOLD } from '../frames/frameThread.ts'
import { isDeleted, markRenderRev, MAX_COMPONENT_HISTORY, type ComponentDef } from '../../../shared/components.ts'
import type { DesignToken, TokenResult } from '../../../shared/designTokens.ts'
import { canvasPages, COMPONENTS_PAGE } from '../../../shared/pages.ts'
import type { StreamRecord } from '../../../shared/streamCommands.ts'
import {
  answerFor,
  beforeFiling,
  componentsAnswer,
  tokensAnswer,
  filingOf,
  forgetPlannedCopy,
  STREAM_TYPES,
  missing,
  prepareForActor,
  refusedAnswer,
  runOnServer,
  plannedCopyOf,
  tokensOf,
  type Before,
} from './actorHostCommands.ts'
import { bumpRevision } from '../../../shared/framePipeline.ts'

/**
 * canvas-actors: the actor host of the canvas write entry (server/canvas/canvasWrites.ts,
 * .context/plans/actor-owns-writes.md step 5a). For a canvas kept in an actor
 * (server/canvas/actor/actorWriters.ts) a command is not run here: it is sent to the actor (`run`), which
 * commits it, and what the actor committed is applied to memory by one function, the feeder
 * (`applyCommitted`, reached through `deliver`, which keeps every revision once and in order),
 * which also files what the server keeps in Postgres (frame versions, activity, sign-off
 * withdrawn on a design change) and tells the room, best effort. The entry then answers the
 * same typed result the local host answers, read from memory as the feeder left it, so every
 * caller (REST through Express 5, MCP, the resident) is unchanged.
 *
 * The ids a command mints are minted here and handed over (`withMintedIds`, the seed in the
 * settings); a command the actor answers `needs` for is sent again with
 * what the workspace libraries publish attached, under the same request id, and committed
 * then. A call that times out or fails on the way is sent again under the same request id, so
 * the actor answers a repeat of a committed command with its first answer; one that fails
 * every attempt reads the canvas again from its actor (`recover`), since it may have landed.
 * A refusal (another command under the same request id) rejects.
 *
 * Every command of the entry runs here on an actor canvas (5a-3; how each is built, filed and
 * answered is server/canvas/actor/actorHostCommands.ts): frames, tokens and their themes, components and
 * instances, the workspace library, streams, version restores and element ids are the actor's;
 * the background queue's turns and queueing every instance's detach are the server's own (a
 * propagation turn renders memory again, a detach turn is sent on as `change-instances`).
 * A new canvas's writes wait for its actor's seed (`pendingSeed`, server/canvas/actor/actorCanvases.ts).
 */

/** How the host reaches a canvas's actor: the generated client, or a test's stand-in. */
export type HostActor = {
  run(command: DryRunCommand, settings: DryRunSettings, options: RunOptions): Promise<RunResult>
  renderedFrames(ids: string[]): Promise<RenderedFrames>
  index(): Promise<FramesIndex>
  /** a new canvas's actor, filled with nothing */
  seed(part: ActorSeed, options: SeedOptions): Promise<SeedResult>
  /** what the canvas's frames are rendered from: the tokens a command created besides a token
   *  command's own (a library's, carried along) are read from it */
  content(): Promise<CanvasContent>
  componentsOf(ids: string[]): Promise<ActorComponent[]>
  revisionsOf(keys: RevisionKey[]): Promise<ActorRevision[]>
  /** what a browser's edit at a revision replaced in frames whose HTML is not in memory */
  replacedHtml(revision: number, frameIds: string[]): Promise<ReplacedHtml[]>
}
let actorFor: (canvasId: string) => HostActor = (canvasId) => actors.CanvasActor.get(canvasId)

/** For tests: the actor a canvas's commands go to. */
export function setHostActor(get: (canvasId: string) => HostActor) {
  actorFor = get
}

/** How many times a call that failed on the way is sent again, under the same request id. */
export const RUN_ATTEMPTS = 3

/** The actor refused the command. */
class ActorRefusedError extends Error {
  constructor(canvasId: string, kind: string) {
    super(`canvas ${canvasId}'s actor refused the write (${kind})`)
    this.name = 'ActorRefusedError'
  }
}
/* ------------------------------------------------------------------ */
/* Timeouts and retries                                                 */
/* ------------------------------------------------------------------ */

/** How long a `run` or `renderedFrames` call is waited for. */
const ACTOR_CALL_MS = 30_000

/** The actor a canvas's commands go to. */
export function hostActorOf(canvasId: string): HostActor {
  return actorFor(canvasId)
}

class ActorCallTimeout extends Error {
  constructor(what: string) {
    super(`the canvas actor did not answer ${what} in ${ACTOR_CALL_MS}ms`)
    this.name = 'ActorCallTimeout'
  }
}

function timed<T>(what: string, call: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ActorCallTimeout(what)), ACTOR_CALL_MS)
    timer.unref?.()
  })
  return Promise.race([call, timeout]).finally(() => clearTimeout(timer))
}

/** A failure on the way that may not happen again: a timeout or the transport. Anything the
 *  actor itself threw (a malformed command, the parse budget, a frame it cannot render whole,
 *  its storage) is the same every time, and is not retried. */
function isTransient(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if (error instanceof ActorCallTimeout) return true
  if (
    /UnrenderableFrame|StorageError|ParseBudget|OtherFrameBudget|InvalidCommand|budget/i.test(
      `${error.name} ${error.message}`,
    )
  )
    return false
  // A lost response body arrives without the underlying transport error.
  // Reads can be repeated and run reuses its application request id.
  if (error.name === 'ActorInvocationError' && 'code' in error && error.code === 'outcome_unknown') return true
  return /ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|fetch failed|socket hang up|network|terminated|\b50[234]\b/i.test(
    `${error.name} ${error.message} ${String((error as { cause?: unknown }).cause ?? '')}`,
  )
}

/** The actor's parse budget refusing a command (its `ParseBudgetError`, or the budget for the
 *  other frames a write looks into), as the server's own `WorkBudgetError`: the same wording to
 *  an agent, the same 422 over REST. Undefined for any other failure. */
function budgetRefusal(error: unknown, canvasId: string): WorkBudgetError | undefined {
  if (!(error instanceof Error)) return undefined
  const text = `${error.name} ${error.message}`
  const reason = /more HTML parsed than one piece of work may have parsed/.test(text)
    ? 'bytes'
    : /more time in the parser than one piece of work may take/.test(text)
      ? 'time'
      : /ParseBudget|OtherFrameBudget/.test(text)
        ? 'bytes'
        : undefined
  if (!reason) return undefined
  return new WorkBudgetError(currentOperation()?.name ?? 'canvas write', canvasId, reason)
}

async function withRetries<T>(what: string, call: () => Promise<T>): Promise<T> {
  let failure: unknown
  for (let attempt = 0; attempt < RUN_ATTEMPTS; attempt++) {
    try {
      return await timed(what, call())
    } catch (error) {
      if (!isTransient(error)) throw error
      failure = error
    }
  }
  throw failure instanceof Error ? failure : new Error(String(failure))
}

/* ------------------------------------------------------------------ */
/* Running a command                                                    */
/* ------------------------------------------------------------------ */

/** Run a write on an actor canvas's actor, apply what it committed and answer as the local
 *  host answers. Rejects as the local host would throw, for a refusal by the actor, a command
 *  not supported yet, and a call that failed every attempt (then, since the actor may have
 *  committed it, the canvas is read again from its actor: `recover`). */
export async function runOnActor(canvasId: string, given: CanvasWrite): Promise<unknown> {
  const canvas = store.getCanvas(canvasId)
  if (!canvas) return missing(given)
  /* the queue's turns and the like are the server's own; a detach turn is sent on */
  const own = await runOnServer(canvasId, given, (command) => runOnActor(canvasId, command))
  if (own) return own.answer
  restOn(canvasId)
  const seed = newIdSeed()
  const prepared = await prepareForActor(canvasId, given, seed)
  if ('answer' in prepared) return prepared.answer
  const { command, dry, before } = prepared
  /* the actor's own streams are its state: the server's copy is not sent in their place */
  const { streams: _streams, ...shared } = dryRunSettingsFor(canvas)
  const settings: DryRunSettings = { ...shared, seed }
  const requestId = nanoid()
  const awaited: Awaited = { command, before }
  awaiting.set(requestId, awaited)
  try {
    const answer = await runAwaited(canvasId, given, command, dry, before, settings, requestId, awaited)
    forgetPlannedCopy(before)
    return answer
  } catch (error) {
    /* a call that failed on the way may have landed: a page copy's plan is kept for the re-read */
    if (!isTransient(error)) forgetPlannedCopy(before)
    throw error
  } finally {
    /* settled: an event of it still waiting is filed now, without its reply */
    awaiting.delete(requestId)
    if (lanes.get(canvasId)?.waiting.size) void drain(canvasId)
  }
}

/** `runOnActor` once the command is prepared and its request id is awaited. */
async function runAwaited(
  canvasId: string,
  given: CanvasWrite,
  command: CanvasWrite,
  dry: DryRunCommand,
  before: Before,
  settings: DryRunSettings,
  requestId: string,
  awaited: Awaited,
): Promise<unknown> {
  const actor = actorFor(canvasId)
  /* What the actor takes stays, so what others have on their way on the canvas is stored first: a frame would be out
     of reach on a page that is then refused. From the check on, nothing waits until the command is sent. */
  await lastCommit(canvasId)
  mustHold()
  /* somebody may have opened a text of the frame meanwhile */
  refuseOverTyping(given)
  /* an element's id that is made for a comment is nothing anyone asked for. Where it is all that was asked for (a link,
     an opened text), the route keeps it once it is stored */
  if (command.type !== 'stamp-element-id') stand()
  const send = async (): Promise<RunResult> => {
    try {
      const { result } = await runResolvingLibraries(
        canvasId,
        dry as DryRunCommand & { library?: never },
        async (sent) => {
          const result = await withRetries('run', () => actor.run(sent, settings, { requestId }))
          const answer = 'answer' in result ? result.answer : undefined
          return { ok: !answer || answer.ok, ...(answer && !answer.ok ? { refusal: answer.refusal } : {}), result }
        },
      )
      return result
    } catch (error) {
      /* it may have landed: memory is brought to the actor whatever became of the reply */
      if (isTransient(error)) recoverLater(canvasId)
      throw budgetRefusal(error, canvasId) ?? error
    }
  }
  const result = await send()
  if ('refused' in result) throw new ActorRefusedError(canvasId, result.refused.kind)
  if (!result.committed) {
    if (!result.answer.ok && result.answer.refusal.kind === 'conflict') await reach(canvasId, result.answer.revision)
    return refusedAnswer(canvasId, command, result.answer)
  }
  /* its event, filed first, read what the server knew before it was applied: the reply's
     answer reads the same */
  if (awaited.filed) Object.assign(before, awaited.filed)
  else beforeFiling(command, before)
  await deliver(canvasId, {
    revision: result.revision,
    effects: result.effects,
    ...(result.repeated ? {} : { answer: result.answer }),
    how: filingOf(command, result.answer, before),
  })
  return answerFor(canvasId, command, result.answer, before)
}

/* ------------------------------------------------------------------ */
/* The feeder                                                           */
/* ------------------------------------------------------------------ */

/** How a commit is filed: who did it, and the kind of command (an annotation, a sign-off, a
 *  stream's step, a version restore). Built by `filingOf` (server/canvas/actor/actorHostCommands.ts). */
export type Filing = {
  actor: Actor
  kind: 'write' | 'approval' | 'annotation' | 'stream' | 'restore'
  /** Direct property edits file the actor's durable predecessor separately. */
  property?: boolean
  /** a deliberate whole-document write (set_frame_html): always opens a history burst */
  replace?: boolean
  /** an id for a text someone opens (`StampElementIdCommand.typist`): no change of the design to anyone */
  opened?: boolean
  /** an approval's person and agent */
  approval?: {
    status: import('../../../shared/frameStatuses.ts').FrameStatus
    user: { id: string; name: string }
    agent?: Actor
  }
  /** a token command: how the room and the activity feed hear of it */
  tokens?: 'added' | 'changed' | 'themes'
  /** a stream's step: which, and the stream as the actor left it (null once closed) */
  stream?: {
    frameId: string
    step: 'chunk' | 'settle' | 'close'
    started: boolean
    done: boolean
    applied: boolean
    record: Omit<StreamRecord<Actor>, 'base'> | null
  }
  /** a version restore: whose version it put back */
  restore?: { savedBy: string }
}

/** A commit to apply: what `run` answered (with its documents unless it was a repeat), or
 *  what a `committed-write` event said (frames by id and version only). */
export type Commit = {
  revision: number
  effects: RunEffects | EventEffects
  answer?: DryRunAnswer
  how: Filing
  /** from an event of a command the server sent, under this request id: applied only when its
   *  reply has not come (`fileBackstop`) */
  backstop?: { requestId: string }
  /** a browser's edit (step 5b, `browserCommit`): it carries no answer, yet writes only frames,
   *  never definitions, tokens or themes, so no content is read for it; and the documents it
   *  is known to have left, by frame, which then need no read */
  browser?: { documents: Record<string, string> }
}

/** What a `committed-write` event says of a commit, as the feeder reads it. */
type EventEffects = Pick<CommittedWrite, 'frames' | 'designChanged' | 'activity'>

/** How long a commit waits for an earlier revision to arrive before the canvas is read again
 *  from its actor, and how long an event of a command waits for the command's own reply.
 *  A re-read that fails is tried again after `recoverBaseMs`, doubling up to `recoverMaxMs`;
 *  after `recoverAttempts` failures in a row the callers waiting on the lane are rejected
 *  (`ActorBehindError`), and the lane goes on trying, on its timer and on the next commit. */
export const feederLimits = {
  gapMs: 2_000,
  backstopMs: 2_000,
  recoverBaseMs: 250,
  recoverMaxMs: 30_000,
  recoverAttempts: 5,
  /** how long the lane waits for what a browser's edit replaced (its version) before it applies
   *  the edit without filing one */
  replacedMs: 5_000,
}

/** The actor committed what the caller asked for, but the server's copy could not be brought
 *  to it: memory is behind the actor until a later re-read succeeds. */
export class ActorBehindError extends Error {
  constructor(canvasId: string, cause: unknown) {
    super(
      `canvas ${canvasId}'s actor committed the write, but the server's copy is behind it and could not be read again: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
    )
    this.name = 'ActorBehindError'
  }
}

type Lane = {
  /** commits that arrived ahead of the next revision, by revision */
  waiting: Map<number, { commit: Commit; at: number; done: Settle[] }>
  draining: boolean
  timer?: ReturnType<typeof setTimeout>
  /** the canvas is to be read again from its actor, in the lane: whoever waits on that, each
   *  rejected as soon as a re-read fails (a commit that could not be applied, `recover`) */
  recover?: Settle[]
  /** re-reads failed in a row, and when the next may be tried */
  failures: number
  retryAt?: number
  /** frames the feeder made, by the revision that made them: a re-read whose index is older
   *  never takes them away */
  created: Map<string, number>
}
type Settle = { resolve: () => void; reject: (error: unknown) => void }

const lanes = new Map<string, Lane>()

/** Is the canvas's feeder still at work: commits waiting, one being applied, or a re-read on its
 *  way or due again? The canvas stays in memory until it is not (store.evictIdle). */
export function actorFeeding(canvasId: string): boolean {
  const lane = lanes.get(canvasId)
  return !!lane && (lane.draining || lane.waiting.size > 0 || lane.recover !== undefined)
}

function laneOf(canvasId: string): Lane {
  let lane = lanes.get(canvasId)
  if (!lane) lanes.set(canvasId, (lane = { waiting: new Map(), draining: false, failures: 0, created: new Map() }))
  return lane
}

/**
 * Hand a commit to the one feeder of an actor canvas, which applies every revision of the
 * actor exactly once and in order: one at or below what memory holds is already in (by an
 * earlier reply, an event or a re-read); one ahead of a missing revision waits for it, and
 * past `feederLimits.gapMs` the canvas is read again from its actor (`recover`), which takes
 * memory to the actor's revision whatever was missed. A command's event waits for the
 * command's own reply, which carries the documents and the attribution, for
 * `feederLimits.backstopMs`, and stands in for it when it never came. Resolves once this
 * revision is in memory; rejects (`ActorBehindError`) when it could not be brought there.
 */
export function deliver(canvasId: string, commit: Commit): Promise<void> {
  const held = appliedRevision(canvasId)
  if (held !== undefined && commit.revision <= held) return Promise.resolve()
  const lane = laneOf(canvasId)
  /* a lane that gave up waiting tries again at once on a new commit */
  if (lane.failures >= feederLimits.recoverAttempts) lane.retryAt = undefined
  return new Promise<void>((resolve, reject) => {
    const waiting = lane.waiting.get(commit.revision)
    const done = [...(waiting?.done ?? []), { resolve, reject }]
    /* the reply wins over an event of the same revision */
    const kept = waiting && !waiting.commit.backstop ? waiting.commit : commit
    lane.waiting.set(commit.revision, { commit: kept, at: waiting?.at ?? Date.now(), done })
    void drain(canvasId)
  })
}

function wakeLater(canvasId: string, lane: Lane, ms: number) {
  clearTimeout(lane.timer)
  lane.timer = setTimeout(() => void drain(canvasId), Math.max(0, ms))
  lane.timer.unref?.()
}

/** The lane of an actor canvas: its commits applied in order, and its re-reads, one at a
 *  time, never beside a commit being applied. */
async function drain(canvasId: string) {
  const lane = laneOf(canvasId)
  if (lane.draining) return
  lane.draining = true
  try {
    for (;;) {
      const held = appliedRevision(canvasId)
      /* already in memory: settle them */
      for (const [revision, entry] of lane.waiting)
        if (held !== undefined && revision <= held) {
          lane.waiting.delete(revision)
          for (const settle of entry.done) settle.resolve()
        }
      if (lane.recover) {
        const now = Date.now()
        if (lane.retryAt !== undefined && now < lane.retryAt) return wakeLater(canvasId, lane, lane.retryAt - now)
        const waiters = lane.recover
        lane.recover = []
        try {
          await recoverNow(canvasId, lane)
        } catch (error) {
          lane.failures++
          console.error('[canvas actors] could not read a canvas again from its actor', canvasId, error)
          const behind = new ActorBehindError(canvasId, error)
          /* the ones a failed apply or a caller sent here hear at once; the lane keeps trying */
          for (const settle of waiters) settle.reject(behind)
          if (lane.failures >= feederLimits.recoverAttempts) {
            for (const [, entry] of lane.waiting) for (const settle of entry.done) settle.reject(behind)
            lane.waiting.clear()
          }
          const backoff = Math.min(
            feederLimits.recoverMaxMs,
            feederLimits.recoverBaseMs * 2 ** Math.min(lane.failures - 1, 20),
          )
          lane.retryAt = Date.now() + backoff
          return wakeLater(canvasId, lane, backoff)
        }
        lane.failures = 0
        lane.retryAt = undefined
        /* asked for again while this one ran: another read */
        if (!lane.recover.length) lane.recover = undefined
        for (const settle of waiters) settle.resolve()
        continue
      }
      if (!lane.waiting.size) return
      /* nothing says where memory stands (a seed whose baseline is still being read, raced by
         the follower): the order replies arrive in says nothing of the order
         they committed in, so memory is read again from the actor, which notes the baseline */
      if (held === undefined && store.canvasIfLoaded(canvasId)) {
        lane.recover ??= []
        continue
      }
      const next = held === undefined ? Math.min(...lane.waiting.keys()) : held + 1
      const entry = lane.waiting.get(next)
      const now = Date.now()
      const backstop = entry?.commit.backstop ? backstopOf(entry.commit, now - entry.at) : undefined
      const due = backstop ? ('due' in backstop ? backstop.due : undefined) : entry?.commit
      if (entry && due) {
        lane.waiting.delete(next)
        try {
          await applyCommitted(canvasId, due)
          for (const settle of entry.done) settle.resolve()
        } catch (error) {
          /* landed in the actor all the same: memory is read again from it, and the callers
             hear once that is done (or could not be) */
          console.error('[canvas actors] could not apply a commit; reading the canvas again', canvasId, error)
          lane.recover = [...(lane.recover ?? []), ...entry.done]
        }
        continue
      }
      const oldest = Math.min(...[...lane.waiting.values()].map((waiting) => waiting.at))
      const left = backstop && 'waitMs' in backstop ? backstop.waitMs : feederLimits.gapMs - (now - oldest)
      if (left <= 0) {
        /* a gap that did not fill: whatever was missed is read from the actor */
        lane.recover ??= []
        continue
      }
      return wakeLater(canvasId, lane, left)
    }
  } finally {
    lane.draining = false
  }
}

/**
 * Apply one commit of an actor canvas's actor to memory: the one feeder. In an operation of
 * its own, detached from whatever operation sent the command, so a caller that throws later
 * cannot undo in memory what the actor keeps; the revision counts as applied only once that
 * operation has committed. It stands (`stand`, server/db/writes/journal.ts): rows that Postgres does not
 * take (activity, the canvas's own) are stored later. Each
 * frame the commit created, changed or deleted goes through the action that files it as the
 * local host would have (`createFrame`, `updateFrame`, `deleteFrame`, `setFrameApproval`,
 * `adoptAnnotation`) with `adopted`, so the room, activity,
 * design history (the HTML replaced from memory when the frame's page is loaded, else from the
 * answer) and sign-off follow as for a local write. A frame whose HTML is not in memory gets
 * its fields alone (`adoptUnloadedFrame`). Definitions the commit saved come into memory, the
 * loaded frames using them are rendered again (memory only), and the commit's own activity
 * lines are filed. Documents the answer does not carry are read from the actor
 * (`renderedFrames`, every frame it has left to give); one it could not render is not adopted
 * as the design: the frame keeps what memory held, and that is logged.
 */
async function applyCommitted(canvasId: string, commit: Commit): Promise<void> {
  const documents = commit.answer
    ? documentsOf(commit.answer)
    : new Map<string, string>(Object.entries(commit.browser?.documents ?? {}))
  const fields = new Map<string, Omit<ActorFrame, 'html'>>()
  const entries = framesOf(commit.effects)
  const wanted = entries
    .filter((entry) => entry.change !== 'deleted' && (entry.change === 'created' || entry.htmlChanged || !entry.after))
    .filter((entry) => !documents.has(entry.id) || !entry.after)
    .filter((entry) => entry.change === 'created' || isLoaded(entry.id) || !entry.after)
    .map((entry) => entry.id)
  const unrenderable = new Set<string>()
  if (wanted.length) {
    const read = await renderedAll(canvasId, wanted)
    for (const frame of read.frames) {
      const { html, ...rest } = frame
      fields.set(frame.id, rest)
      if (read.bad.has(frame.id)) unrenderable.add(frame.id)
      else documents.set(frame.id, html)
    }
    /* a new frame with no document to show is asked for once more before it is taken in
       without one (its fields alone, never a blank design) */
    const missingNew = entries
      .filter((entry) => entry.change === 'created' && !documents.has(entry.id))
      .map((entry) => entry.id)
    if (missingNew.length) {
      const again = await renderedAll(canvasId, missingNew)
      for (const frame of again.frames) {
        const { html, ...rest } = frame
        fields.set(frame.id, rest)
        if (again.bad.has(frame.id)) continue
        unrenderable.delete(frame.id)
        read.bad.delete(frame.id)
        documents.set(frame.id, html)
      }
    }
    for (const id of read.bad)
      console.error(
        `[canvas actors] frame ${id} of canvas ${canvasId} could not be rendered whole; memory keeps its copy`,
      )
  }
  /* a commit without its answer (a repeat, an event standing in for a lost reply, a re-read)
     brings what it did to definitions, tokens and themes from the actor's content */
  const content = commit.answer || commit.browser ? undefined : await contentChanges(canvasId)
  const saved = commit.answer ? savedDefinitions(canvasId, commit.answer) : (content?.defs ?? [])
  const tokens = commit.answer
    ? (tokensOf(commit.answer) ?? (await carriedTokens(canvasId, commit.answer)))
    : content?.tokens
  /* pages the command added: the answer's, and any a frame it made sits on that memory lacks
     (only a Components page is ever added by a command) */
  const pages = [
    ...(componentsAnswer(commit.answer)?.pages ?? []),
    ...entries.flatMap((entry) => {
      const pageId = (entry.after ?? fields.get(entry.id))?.pageId
      return entry.change !== 'deleted' && pageId ? [pageId] : []
    }),
  ]
  /* a browser's edit to frames whose HTML is not in memory: what it replaced, for their
     versions, read here in the lane and filed with the edit itself (`replacedOf`) */
  const replaced =
    commit.browser && !commit.how.property
      ? await replacedOf(canvasId, commit.revision, entries)
      : new Map<string, ReplacedHtml>()
  const followed = saved.filter((def) => !isDeleted(def))
  const written = new Set(entries.map((entry) => entry.id))
  const prepared = followed.length ? await prepareRerenders(canvasId, saved, followed, written) : undefined
  const lane = laneOf(canvasId)
  await detached(() =>
    asFeeder(() =>
      /* a promise, so that its commit is waited for; it awaits nothing itself, since `asFeeder`
         covers only what runs at once */
      transaction(async () => {
        stand()
        const { how } = commit
        /* a page the command added (a Components page, a page copy's), before the frames that
           go on it */
        const copied = addPages(canvasId, pages, how.actor)
        for (const def of saved) store.saveComponent(canvasId, def)
        /* what it took up from a library is said first, as a write's pass says it */
        const adopted = commit.answer ? announceAdopted(canvasId, commit.answer, how.actor) : new Set<string>()
        /* a frame write tells the room of the mains it changed as it prepares the frame, ahead of
           it; a component command tells of its definitions once its frames are written */
        const ofComponents = !!componentsAnswer(commit.answer)
        const told = saved.filter((def) => !adopted.has(def.id))
        if (!ofComponents) for (const def of told) actions.broadcastComponent(canvasId, def, how.actor)
        const tokensChanged = tokens ? store.adoptTokens(canvasId, tokens.tokens, tokens.themes) : false
        /* nothing says what changed them: the room hears the tokens as they are */
        if (tokensChanged && !commit.answer) actions.tellTokens(canvasId, how.actor)
        let streamed: Entry | undefined
        for (const entry of entries) {
          const after = entry.after ?? fields.get(entry.id)
          const filed = { ...entry, ...(after ? { after } : {}) }
          /* a stream's own frame is filed with its step, below */
          if (how.stream?.frameId === entry.id && entry.change === 'updated') streamed = filed
          else
            fileFrame(
              canvasId,
              filed,
              documents.get(entry.id),
              how,
              unrenderable,
              replaced.get(entry.id),
              !!after?.pageId && copied.has(after.pageId),
            )
          /* where the frame's writes go, and which revision made it (a re-read never takes a
             frame made after its index away) */
          if (entry.change === 'created') {
            lane.created.set(entry.id, commit.revision)
            noteActorFrame(entry.id, canvasId)
          } else if (entry.change === 'deleted') {
            lane.created.delete(entry.id)
            afterCommit(() => noteActorFrame(entry.id, null))
          }
        }
        if (how.stream) fileStreamStep(how, streamed, streamed && documents.get(streamed.id), unrenderable)
        if (ofComponents) for (const def of told) actions.broadcastComponent(canvasId, def, how.actor)
        for (const line of commit.effects.activity) actions.logComponent(canvasId, how.actor, line)
        if (followed.length) rerenderUsing(canvasId, followed, written, how.actor, prepared)
        if (commit.answer) announceTokens(canvasId, commit.answer, how, tokensChanged)
      }),
    ),
  )
  noteAppliedBaseline(canvasId, Math.max(appliedRevision(canvasId) ?? commit.revision, commit.revision))
}

/** A `committed-write` event from an actor canvas's actor, to the same feeder: a command the
 *  server sent as the backstop of its reply; a browser's edit (step 5b) as it comes, made a
 *  `Commit` by `browserCommit` (the version of a frame out of memory is read in the lane as it
 *  is applied, `replacedOf`). */
export function applyCommittedWrite(canvasId: string, event: CommittedWrite): Promise<void> {
  if (event.source.kind === 'browser') return deliver(canvasId, browserCommit(event))
  return deliver(canvasId, {
    revision: event.revision,
    effects: { frames: event.frames, designChanged: event.designChanged, activity: event.activity },
    how: unattributedFiling(),
    backstop: { requestId: event.source.requestId },
  })
}

/** A command this server sent to an actor and is still awaiting the reply of. */
type Awaited = {
  command: CanvasWrite
  before: Before
  /** what the server knew before it, as its event was filed (the reply's answer reads it) */
  filed?: Before
}
const awaiting = new Map<string, Awaited>()

/** A commit nobody in particular is known to have made: filed as a person, never an agent
 *  (which would replay its design and open a "Designing" task), and as no one by name. */
function unattributedFiling(): Filing {
  return { actor: actions.resolveActor({ kind: 'user' }), kind: 'write' }
}

/**
 * A command's event standing in for its reply: due now (`due`, filed as it will be applied), or
 * in `waitMs`. One this server still awaits waits `feederLimits.backstopMs` for the reply, then
 * is filed as the reply would have filed it, from the command (its author, and its kind: a
 * sign-off, an annotation, a restore), except a stream's step, which only its reply's stream
 * can file as a step and is filed unattributed. One not awaited (its run settled without it,
 * another server's) is due at once, unattributed.
 */
function backstopOf(commit: Commit, waited: number): { due: Commit } | { waitMs: number } {
  const awaited = awaiting.get(commit.backstop!.requestId)
  if (!awaited) return { due: commit }
  if (waited < feederLimits.backstopMs) return { waitMs: feederLimits.backstopMs - waited }
  if (STREAM_TYPES.has(awaited.command.type)) return { due: commit }
  const before = { ...awaited.before }
  beforeFiling(awaited.command, before)
  awaited.filed = before
  return { due: { ...commit, how: filingOf(awaited.command, undefined, before) } }
}

/** The one place a browser's commit becomes a `Commit`: the event's frames with their fields,
 *  marked a browser's (no answer, and no content to read: a browser's edit never changes
 *  definitions or tokens), and, from the app API's way in, the frame as the actor answered the
 *  edit, whose document then needs no read. */
export function browserCommit(event: CommittedWrite, answered?: Omit<ActorFrame, 'html'> & { html?: string }): Commit {
  if (event.source.kind !== 'browser') throw new Error('not a browser commit')
  return {
    revision: event.revision,
    effects: { frames: event.frames, designChanged: event.designChanged, activity: event.activity },
    how: { actor: { ...event.source.by }, kind: 'write', ...(event.source.property ? { property: true } : {}) },
    browser: { documents: answered?.html === undefined ? {} : { [answered.id]: answered.html } },
  }
}

type Entry = {
  id: string
  change: 'created' | 'updated' | 'deleted'
  htmlChanged: boolean
  before?: Omit<ActorFrame, 'html'>
  after?: Omit<ActorFrame, 'html'>
  replaced?: string
}

function framesOf(effects: RunEffects | EventEffects): Entry[] {
  return effects.frames.map((frame) => ({ ...frame }) as Entry)
}

function isLoaded(frameId: string): boolean {
  const frame = store.getFrame(frameId)
  return !!frame && htmlLoaded(frame)
}

/** These frames rendered by the actor, every one it has to give (`remaining` asked again),
 *  with those it could not render whole (`failed`, `lost`) named apart. */
async function renderedAll(canvasId: string, ids: string[]): Promise<{ frames: ActorFrame[]; bad: Set<string> }> {
  const actor = actorFor(canvasId)
  const frames: ActorFrame[] = []
  const bad = new Set<string>()
  let asking = ids
  for (let round = 0; asking.length && round < ids.length + 1; round++) {
    const read = await withRetries('renderedFrames', () => actor.renderedFrames(asking))
    frames.push(...read.frames)
    for (const failure of read.failed) {
      bad.add(failure.id)
      reportRender(canvasId, failure.id, 'failed', undefined, true)
    }
    for (const id of read.lost) {
      bad.add(id)
      reportRender(canvasId, id, 'lost', undefined, true)
    }
    if (!read.frames.length) break
    asking = read.remaining
  }
  return { frames, bad }
}

function fileFrame(
  canvasId: string,
  entry: Entry,
  html: string | undefined,
  how: Filing,
  unrenderable: Set<string>,
  replaced?: ReplacedHtml,
  /** made by a page copy: said by the page's one line */
  copied = false,
) {
  if (entry.change === 'deleted') {
    actions.deleteFrame(entry.id, how.actor, { adopted: true })
    return
  }
  const after = entry.after
  if (!after) return
  if (entry.change === 'created') {
    if (store.getFrame(entry.id)) return
    /* no document to show: the frame is there, its fields alone told to the room, its HTML
       read when its page is next read */
    actions.createFrame(canvasId, { id: after.id, name: after.name }, how.actor, {
      adopted: { ...(after as Frame), html: html ?? '' },
      ...(html === undefined ? { unloaded: true } : {}),
      ...(copied ? { copied: true } : {}),
    })
    return
  }
  const frame = store.getFrame(entry.id)
  if (!frame) return
  const before = entry.before ?? frameFieldsOf(frame)
  const patch = changedFields(before, after)
  if (!htmlLoaded(frame)) {
    if (how.kind === 'annotation' && !Object.keys(patch).length) {
      actions.adoptUnloadedAnnotation(entry.id, after.updatedAt, how.actor, how.opened)
      return
    }
    /* its HTML is not in memory: its fields alone, and the version from what was replaced */
    actions.adoptUnloadedFrame(
      entry.id,
      patch,
      after.updatedAt,
      how.actor,
      entry.replaced !== undefined ? { html: entry.replaced } : replaced ? { html: replaced.html } : undefined,
      entry.htmlChanged,
    )
    return
  }
  /* a browser's edit to a frame whose page was read in while what it replaced was being read:
     that is its version, as it would have been filed out of memory */
  if (replaced && entry.htmlChanged && html === undefined) actions.fileReplacedVersion(entry.id, replaced, how.actor)
  if (how.kind === 'approval' && how.approval) {
    const { status, user, agent } = how.approval
    actions.setFrameStatus(entry.id, status, user, agent, {
      approval: (after.approval ?? null) as Frame['approval'],
      updatedAt: after.updatedAt,
    })
    return
  }
  const document = entry.htmlChanged && !unrenderable.has(entry.id) ? html : undefined
  /* stored again in another form (a deleted component's instances written out), shown the
     same and at the same version: nothing for memory, the room or history */
  if (
    !Object.keys(patch).length &&
    (document === undefined || document === frame.html) &&
    after.updatedAt === frame.updatedAt
  )
    return
  if (how.kind === 'annotation' && document !== undefined) {
    actions.adoptAnnotation(entry.id, document, after.updatedAt, how.actor, how.opened)
    return
  }
  if (how.kind === 'restore' && how.restore) {
    if (document !== undefined) patch.html = document
    actions.adoptRestoredVersion(entry.id, patch, after.updatedAt, how.actor, how.restore.savedBy)
    return
  }
  if (document !== undefined) patch.html = document
  actions.updateFrame(entry.id, patch, how.actor, {
    adopted: { updatedAt: after.updatedAt, ...(how.property ? { property: true } : {}) },
    sameContent: !entry.htmlChanged,
    ...(how.replace ? { replace: true } : {}),
  })
}

/**
 * What a browser's commit replaced in the frames it changed the HTML of whose HTML is not in
 * memory: their versions (the event carries no document). Read in the lane, before the commit is
 * applied, so the version is filed with the edit in one step, whichever way the frame stands
 * then (out of memory: `adoptUnloadedFrame`'s `replaced`; read in meanwhile: filed as it would
 * have been). Bounded (`feederLimits.replacedMs`): a read that fails or takes longer, or a frame
 * whose replaced HTML the actor no longer keeps, files no version, said in one line, and the
 * edit is applied all the same.
 */
async function replacedOf(canvasId: string, revision: number, entries: Entry[]): Promise<Map<string, ReplacedHtml>> {
  const ids = entries
    .filter((entry) => entry.change === 'updated' && entry.htmlChanged && entry.replaced === undefined)
    .filter((entry) => !!store.getFrame(entry.id) && !isLoaded(entry.id))
    .map((entry) => entry.id)
  const kept = new Map<string, ReplacedHtml>()
  if (!ids.length) return kept
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const read = await Promise.race([
      actorFor(canvasId).replacedHtml(revision, ids),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ActorCallTimeout('replacedHtml')), feederLimits.replacedMs)
        timer.unref?.()
      }),
    ])
    for (const entry of read) kept.set(entry.frameId, entry)
  } catch (error) {
    console.error(
      `[canvas actors] no version filed for frames ${ids.join(', ')} of canvas ${canvasId} at revision ${revision}: what the edit replaced could not be read`,
      error,
    )
    return kept
  } finally {
    clearTimeout(timer)
  }
  const missing = ids.filter((id) => !kept.has(id))
  if (missing.length)
    console.error(
      `[canvas actors] no version filed for frames ${missing.join(', ')} of canvas ${canvasId} at revision ${revision}: what the edit replaced is no longer kept`,
    )
  return kept
}

/** A stream's step (a chunk, a settle, a close) as `appendFrameHtml`, `settleStream` and
 *  `closeStream` file theirs: its frame's new document when it wrote one, and the server's
 *  copy of the stream as the actor left it (actions.adoptStreamWrite). */
function fileStreamStep(how: Filing, entry: Entry | undefined, html: string | undefined, unrenderable: Set<string>) {
  const step = how.stream!
  /* not the stream found idle (a chunk came since): it stays open, nothing is filed */
  if (!step.applied) return
  const frame = store.getFrame(step.frameId)
  const after = entry?.after
  const patch = after && frame ? changedFields(entry.before ?? frameFieldsOf(frame), after) : {}
  const document = entry?.htmlChanged && !unrenderable.has(step.frameId) ? html : undefined
  actions.adoptStreamWrite(step.frameId, {
    kind: step.step,
    actor: how.actor,
    ...(document !== undefined ? { html: document } : {}),
    patch,
    ...(after ? { updatedAt: after.updatedAt } : {}),
    started: step.started,
    done: step.done,
    stream: step.record,
  })
}

/** Pages a command added, ahead of the frames that go on them: the page of a page copy the
 *  server planned (server/canvas/actor/actorHostCommands.ts `plannedCopies`), added as that copy, by whoever
 *  copied it; any other is a component command's Components page, named as the local host names
 *  it. Answers the copied pages. */
function addPages(canvasId: string, ids: readonly string[], actor: Actor): Set<string> {
  const copied = new Set<string>()
  const canvas = store.getCanvas(canvasId)
  if (!canvas || !ids.length) return copied
  const held = canvasPages(canvas)
  const added = [...new Set(ids)].filter((id) => !held.some((page) => page.id === id))
  const components: string[] = []
  for (const id of added) {
    const planned = plannedCopyOf(canvasId, id)
    if (planned && actions.adoptCopiedPage(canvasId, planned, planned.actor)) copied.add(id)
    else components.push(id)
  }
  if (components.length)
    actions.setCanvasPages(
      canvasId,
      [...canvasPages(canvas), ...components.map((id) => ({ id, name: COMPONENTS_PAGE }))],
      actor,
    )
  return copied
}

/** What the actor's content holds that memory does not, for a commit that came without its
 *  answer: the definitions whose version memory lacks or holds older (read whole, with their
 *  revisions), and the tokens and themes. Undefined when memory does not hold the canvas's
 *  content (it is read with it then). */
async function contentChanges(canvasId: string): Promise<
  | {
      defs: ComponentDef[]
      tokens: { tokens: DesignToken[]; themes: string[] }
    }
  | undefined
> {
  const held = store.componentsIfLoaded(canvasId)
  if (!held) return undefined
  const actor = actorFor(canvasId)
  const index = await withRetries('content', () => actor.content())
  const versions = new Map(held.map((def) => [def.id, `${def.rev}:${def.updatedAt}`]))
  const changed = index.components.filter((entry) => versions.get(entry.id) !== `${entry.rev}:${entry.updatedAt}`)
  const ids = new Set(changed.map((entry) => entry.id))
  const defs: ComponentDef[] = []
  for (let at = 0; at < changed.length; at += CONTENT_BATCH) {
    const batch = changed.slice(at, at + CONTENT_BATCH).map((entry) => entry.id)
    const rows = await withRetries('componentsOf', () => actor.componentsOf(batch))
    defs.push(...rows.map((row) => ({ ...(row.def as unknown as ComponentDef), history: [] })))
  }
  const keys = index.revisions.filter((entry) => ids.has(entry.componentId))
  for (let at = 0; at < keys.length; at += CONTENT_BATCH) {
    const batch = keys.slice(at, at + CONTENT_BATCH).map(({ componentId, rev }) => ({ componentId, rev }))
    const revisions = await withRetries('revisionsOf', () => actor.revisionsOf(batch))
    for (const revision of revisions)
      defs
        .find((def) => def.id === revision.componentId)
        ?.history.push(revision.snapshot as unknown as ComponentDef['history'][number])
  }
  for (const def of defs) def.history = def.history.sort((a, b) => a.rev - b.rev).slice(-MAX_COMPONENT_HISTORY)
  const themes = index.settings[THEMES_KEY]
  return {
    defs,
    tokens: {
      tokens: index.tokens.map((row) => row.token as unknown as DesignToken),
      themes: Array.isArray(themes) ? themes.filter((theme): theme is string => typeof theme === 'string') : [],
    },
  }
}

/** How many definitions or revisions one content read asks for. */
const CONTENT_BATCH = 50
/** Where the actor keeps the canvas's token themes (actors/actorCommandStore.ts `THEMES_KEY`). */
const THEMES_KEY = 'tokenThemes'

/** The tokens a command created besides a token command's own (a library's, carried along with
 *  what it took up): undefined when it created none. */
async function carriedTokens(
  canvasId: string,
  answer: DryRunAnswer,
): Promise<{ tokens: DesignToken[]; themes: string[] } | undefined> {
  if (!createdTokens(answer).length) return undefined
  const library = answer.ok && 'library' in answer ? answer.library : undefined
  if (library?.tokens)
    return { tokens: library.tokens as unknown as DesignToken[], themes: store.getTokenThemes(canvasId) }
  /* an actor deployed before its answer carried them: asked */
  const content = await withRetries('content', () => actorFor(canvasId).content())
  return {
    tokens: content.tokens.map((row) => row.token as unknown as DesignToken),
    themes: store.getTokenThemes(canvasId),
  }
}

/** The tokens a command created for what it took up from a library, by name. */
function createdTokens(answer: DryRunAnswer): string[] {
  if (!answer.ok) return []
  const carried = 'library' in answer ? (answer.library?.carried ?? []) : []
  const result = componentsAnswer(answer)?.result
  const created = result?.type === 'carry-library-tokens' ? result.created : []
  return [...new Set([...carried, ...created])]
}

/** What a commit took up from a workspace library, told to the room and the activity feed as
 *  the local host tells it (actions.announceAdopted); answers their ids. */
function announceAdopted(canvasId: string, answer: DryRunAnswer, actor: Actor): Set<string> {
  const library = answer.ok && 'library' in answer ? answer.library : undefined
  const adopted = (library?.adopted ?? []).flatMap(
    (id) => store.getComponents(canvasId).find((def) => def.id === id) ?? [],
  )
  if (!adopted.length) return new Set()
  for (const def of adopted) actions.broadcastComponent(canvasId, def, actor)
  actions.logComponent(
    canvasId,
    actor,
    `added ${adopted.map((def) => `“${def.name}”`).join(', ')} from the workspace library`,
  )
  return new Set(adopted.map((def) => def.id))
}

/** The tokens a command wrote, told as the local host tells them: a token command's summary,
 *  or a library's tokens carried along with what it took up. */
function announceTokens(canvasId: string, answer: DryRunAnswer, how: Filing, tokensChanged: boolean) {
  if (!answer.ok) return
  const library = 'library' in answer ? answer.library : undefined
  const tokens = tokensAnswer(answer)
  if (tokens) {
    if (how.tokens === 'themes') {
      if (tokensChanged)
        actions.announceTokens(
          canvasId,
          how.actor,
          `set the token themes to ${tokens.themes.length ? tokens.themes.join(', ') : 'none'}`,
          tokens.restyled,
        )
      return
    }
    const results = (tokens.results ?? []) as TokenResult[]
    if (results.some((result) => result.result !== 'error'))
      actions.announceTokens(
        canvasId,
        how.actor,
        actions.tokenSummary(results, how.tokens === 'changed' ? 'changed' : 'added'),
        tokens.restyled,
      )
    return
  }
  const carried = createdTokens(answer)
  if (carried.length)
    actions.announceTokens(
      canvasId,
      how.actor,
      actions.tokenSummary(
        carried.map((name) => ({ name, result: 'created' as const })),
        'added',
      ),
      library?.restyled?.length ?? 0,
    )
}

interface PreparedRerenders {
  defs: ComponentDef[]
  renders: Map<Frame, { prior: string; html: string }>
}

function eligibleForRender(frame: Frame, written: Set<string>) {
  return !written.has(frame.id) && htmlLoaded(frame) && !actions.isFrameMidStream(frame.id)
}

/** The lane serializes revisions. Prepare the expensive part before entering the synchronous
 * feeder transaction so the server can still handle other canvases. A batch of small frames
 * can be as expensive as a single large one. */
async function prepareRerenders(
  canvasId: string,
  saved: ComponentDef[],
  followed: ComponentDef[],
  written: Set<string>,
): Promise<PreparedRerenders | undefined> {
  const canvas = store.getCanvas(canvasId)
  if (!canvas) return
  /* Project the same order and render revisions as store.saveComponent. */
  const defs = [...(canvas.components ?? [])]
  for (const def of saved) {
    const at = defs.findIndex((current) => current.id === def.id)
    markRenderRev(def, defs[at])
    if (at < 0) defs.push(def)
    else defs[at] = def
  }
  const ids = followed.map((def) => def.id)
  const targets = canvas.frames.filter(
    (frame) =>
      eligibleForRender(frame, written) &&
      !refreshResident(frame, ids, defs) &&
      ids.some((id) => frame.html.includes(id)),
  )
  if (
    !targets.length ||
    (targets.reduce((size, frame) => size + frame.html.length, 0) < WORKER_THRESHOLD &&
      followed.every((def) => def.template.length < WORKER_THRESHOLD))
  )
    return
  const renders = new Map<Frame, { prior: string; html: string }>()
  for (const frame of targets) {
    if (!htmlLoaded(frame) || actions.isFrameMidStream(frame.id)) continue
    const prior = frame.html
    const html = needsWaking(prior, defs)
      ? await renderActorFrame({ canvasId, frameId: frame.id, html: prior, defs })
      : undefined
    renders.set(frame, { prior, html: html ?? prior })
  }
  return { defs, renders }
}

/** Only publish in the feeder transaction. Frames loaded or changed while the worker ran
 * need a fresh render. A memory-only rerender can change HTML without changing updatedAt. */
function rerenderUsing(
  canvasId: string,
  followed: ComponentDef[],
  written: Set<string>,
  actor: Actor,
  prepared: PreparedRerenders | undefined,
) {
  const canvas = store.getCanvas(canvasId)
  if (!canvas) return
  const renders = prepared && sameDefinitions(canvas.components ?? [], prepared.defs) ? prepared.renders : undefined
  let count = 0
  const ids = followed.map((def) => def.id)
  for (const frame of canvas.frames) {
    if (!eligibleForRender(frame, written)) continue
    const refresh = refreshResident(frame, ids, canvas.components ?? [])
    if (refresh === 'unchanged') continue
    if (refresh) {
      if (actions.rerenderFromActor(canvasId, frame.id, refresh, actor)) count++
      continue
    }
    if (!ids.some((id) => frame.html.includes(id))) continue
    const result = renders?.get(frame)
    const html = result?.prior === frame.html ? result.html : store.wakeHtml(canvasId, frame.html, frame.id)
    if (html !== frame.html && actions.rerenderFromActor(canvasId, frame.id, html, actor)) count++
  }
  if (!count) return
  const names = followed.map((def) => `“${def.name}”`)
  actions.logComponent(canvasId, actor, `updated ${names.join(', ')} in ${count} frame${count === 1 ? '' : 's'}`)
}

/** A frame's fields, its HTML never read: a frame whose page is out of memory throws on that
 *  read (a commit that names no `before` is compared with this). */
function frameFieldsOf(frame: Frame): Omit<ActorFrame, 'html'> {
  const fields: Record<string, unknown> = {}
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(frame)))
    if (key !== 'html' && key !== 'rendered' && 'value' in descriptor) fields[key] = descriptor.value
  return fields as Omit<ActorFrame, 'html'>
}

/* ------------------------------------------------------------------ */
/* Recovery: memory read again from the actor                           */
/* ------------------------------------------------------------------ */

/**
 * An actor canvas's actor was found at `revision`, ahead of what memory holds (its follower's
 * index on a reconnect: a commit made while the socket was down came as no event). Given the
 * grace `deliver` gives a gap (`feederLimits.gapMs`), so a command's reply on its way is filed
 * with its documents and attribution first; memory is read again from the actor only if it is
 * still behind then.
 */
export function catchUpTo(canvasId: string, revision: number) {
  const timer = setTimeout(() => {
    const held = appliedRevision(canvasId)
    if (held === undefined || held < revision) recoverLater(canvasId)
  }, feederLimits.gapMs)
  timer.unref?.()
}

/**
 * Resolves once memory holds the canvas as of `revision`, or could not be brought to it: a write the actor refused
 * because the frame had moved on is answered with that frame, and its sender looks at what it says now. The commit it
 * lost to is on its way here, and is given the grace `catchUpTo` gives one.
 */
async function reach(canvasId: string, revision: number) {
  const behind = () => (appliedRevision(canvasId) ?? -1) < revision
  const until = Date.now() + feederLimits.gapMs
  while (behind() && Date.now() < until) await sleep(REACH_POLL_MS)
  /* the lane has said why, where it could not read the canvas */
  if (behind()) await recover(canvasId).catch(() => {})
}

/** How often a write that lost to another looks whether that one is in memory. */
const REACH_POLL_MS = 20

function recoverLater(canvasId: string) {
  void recover(canvasId).catch((error: unknown) =>
    console.error('[canvas actors] could not read a canvas again from its actor', canvasId, error),
  )
}

/**
 * Bring an actor canvas's memory to what its actor holds, whatever commits were missed (a
 * reply lost, a gap that did not fill, a commit that could not be applied), in the canvas's
 * lane: never beside a commit being applied. Resolves once memory holds the actor as of a
 * revision at least the one it held; rejects (`ActorBehindError`) when the actor could not be
 * read, and the lane tries again later.
 */
export function recover(canvasId: string): Promise<void> {
  const lane = laneOf(canvasId)
  return new Promise<void>((resolve, reject) => {
    lane.recover = [...(lane.recover ?? []), { resolve, reject }]
    if (lane.failures >= feederLimits.recoverAttempts) lane.retryAt = undefined
    void drain(canvasId)
  })
}

/**
 * Read the canvas again from its actor: its index, then every frame memory lacks, holds at
 * another version or holds that the actor no longer does, through the same feeder (as updates
 * by nobody in particular: no version and no activity can be told for what was missed). A
 * frame the feeder made at a revision past the index's is never taken away, and the revision
 * memory counts as holding never goes back.
 */
async function recoverNow(canvasId: string, lane: Lane): Promise<void> {
  /* a canvas that left memory has nothing to bring in line: it is read from its actor when it opens */
  if (!store.canvasIfLoaded(canvasId)) return
  const actor = actorFor(canvasId)
  const index = await withRetries('index', () => actor.index())
  const canvas = store.canvasIfLoaded(canvasId)
  if (!canvas) return
  const held = new Map(index.frames.map((entry) => [entry.id, entry.updatedAt]))
  const entries: Entry[] = []
  for (const [id, updatedAt] of held) {
    const frame = store.getFrame(id)
    if (!frame) entries.push({ id, change: 'created', htmlChanged: true })
    else if (frame.updatedAt !== updatedAt) entries.push({ id, change: 'updated', htmlChanged: true })
  }
  for (const frame of canvas.frames) {
    if (held.has(frame.id)) continue
    const made = lane.created.get(frame.id)
    if (made !== undefined && made > index.revision) continue
    entries.push({ id: frame.id, change: 'deleted', htmlChanged: false })
  }
  await applyCommitted(canvasId, {
    revision: index.revision,
    effects: { frames: entries as EventEffects['frames'], designChanged: [], activity: [] },
    how: unattributedFiling(),
  })
  noteAppliedBaseline(canvasId, Math.max(appliedRevision(canvasId) ?? index.revision, index.revision))
}

type FramePatch = Parameters<typeof actions.updateFrame>[1]
/** Every field of a frame the actor carries that a write may change (`id`, `canvasId`,
 *  `createdAt` never change; `updatedAt` and `updatedBy` are the write's own stamp; `demo` is
 *  set only when a frame is made). */
const PATCHED = [
  'name',
  'pageId',
  'x',
  'y',
  'width',
  'height',
  'hidden',
  'locked',
  'z',
  'rotation',
  'approval',
] as const

function changedFields(before: Omit<ActorFrame, 'html'>, after: Omit<ActorFrame, 'html'>): FramePatch {
  const patch: Record<string, unknown> = {}
  for (const key of PATCHED) {
    if (key === 'approval') {
      if (JSON.stringify(before.approval ?? null) !== JSON.stringify(after.approval ?? null))
        patch.approval = after.approval ?? null
      continue
    }
    const was = key === 'hidden' || key === 'locked' ? !!before[key] : before[key]
    const now = key === 'hidden' || key === 'locked' ? !!after[key] : after[key]
    if (was !== now) patch[key] = key === 'rotation' ? (now ?? 0) : now
  }
  return patch as FramePatch
}

/** The documents an answer carries, by frame, as memory holds them (instances written out). */
function documentsOf(answer: DryRunAnswer): Map<string, string> {
  const documents = new Map<string, string>()
  if (!answer.ok) return documents
  if (!('kind' in answer)) {
    if (answer.html !== undefined) documents.set(answer.frame.id, answer.html)
  } else if (answer.kind === 'frames') {
    const [first] = answer.frames
    if (first && answer.html !== undefined) documents.set(first.id, answer.html)
  } else if (answer.kind === 'components' || answer.kind === 'tokens') {
    for (const entry of answer.frames)
      if ('html' in entry && entry.html !== undefined) documents.set(entry.frame.id, entry.html)
  } else if (answer.kind === 'stream' && answer.frame && answer.html !== undefined)
    documents.set(answer.frame.id, answer.html)
  return documents
}

/** The definitions an answer saved, as memory keeps them: with the earlier revisions the
 *  answer carried, else memory's own with the revision this save replaced added
 *  (`bumpRevision`'s rule), so the revisions persist files are the local host's. */
function savedDefinitions(canvasId: string, answer: DryRunAnswer): ComponentDef[] {
  if (!answer.ok || !('saved' in answer) || !answer.saved) return []
  return answer.saved.map((json) => {
    const def = json as unknown as ComponentDef
    if (Array.isArray(def.history)) return def
    const held = store.componentsIfLoaded(canvasId)?.find((candidate) => candidate.id === def.id)
    return { ...def, history: historyAfter(held, def) }
  })
}

function historyAfter(held: ComponentDef | undefined, def: ComponentDef): ComponentDef['history'] {
  if (!held) return []
  if (def.rev <= held.rev) return held.history
  return bumpRevision(held, held.updatedBy, held.updatedAt).history
}
