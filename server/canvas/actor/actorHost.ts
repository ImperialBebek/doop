import { reportRender } from '../components/componentRenderReports.ts'
import { setTimeout as sleep, setImmediate as yieldTurn } from 'node:timers/promises'
import { nanoid } from 'nanoid'
import { actors } from './actorClient.ts'
import { isDeepStrictEqual } from 'node:util'
import { newIdSeed } from '../../../shared/elementId.ts'
import { normalizeFrameFields } from '../../../shared/frameFields.ts'
import type { Actor, Canvas, CanvasSection, Frame } from '../../../shared/types.ts'
import type {
  ActorComponent,
  ActorFrame,
  ActorRevision,
  CanvasContent,
  RevisionKey,
  SectionCursor,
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
import { readSectionMove, sectionCursors } from './actorSections.ts'
import { appliedRevision, asFeeder, noteAppliedBaseline } from './actorWriters.ts'
import type { CanvasWrite } from '../canvasWrites.ts'
import { lastCommit } from '../../db/writes/commitQueue.ts'
import { refreshResident } from '../frames/compactResident.ts'
import { frameFields, htmlKey, htmlLoaded, mentionsAny } from '../frames/frameHtml.ts'
import { afterCommit, detached, mustHold, restOn, stand, transaction } from '../../db/writes/journal.ts'
import { runResolvingLibraries } from '../components/libraryAttachment.ts'
import { store } from '../store.ts'
import { currentOperation, WorkBudgetError } from '../workBudget.ts'
import { answerWrite } from '../writeAnswers.ts'
import { renderActorFrame, sameDefinitions } from './actorRender.ts'
import { refuseOverTyping } from '../frames/frameInUse.ts'
import { needsWaking } from '../frames/frameRest.ts'
import { frameSnapshots } from '../frames/frameSnapshot.ts'
import { enqueue } from '../frames/propagation.ts'
import { isDeleted, markRenderRev, MAX_COMPONENT_HISTORY, type ComponentDef } from '../../../shared/components.ts'
import type { DesignToken } from '../../../shared/designTokens.ts'
import type { TokenCommand } from '../../../shared/tokenCommands.ts'
import { canvasPages, COMPONENTS_PAGE } from '../../../shared/pages.ts'
import type { StreamRecord } from '../../../shared/streamCommands.ts'
import {
  answerFor,
  beforeFiling,
  componentsAnswer,
  tokenOutcome,
  filingOf,
  forgetPlannedCopy,
  STREAM_TYPES,
  prepareForActor,
  runOnServer,
  plannedCopyOf,
  tokensOf,
  type Before,
} from './actorHostCommands.ts'
import { bumpRevision } from '../../../shared/framePipeline.ts'

/**
 * The actor commits first. The server applies replies and socket events through one ordered queue per canvas,
 * then updates history, activity and the room. See .context/reference/actor-writes.md.
 */
export type HostActor = {
  run(command: DryRunCommand, settings: DryRunSettings, options: RunOptions): Promise<RunResult>
  renderedFrames(ids: string[]): Promise<RenderedFrames>
  index(pages?: SectionCursor[]): Promise<FramesIndex>
  seed(part: ActorSeed, options: SeedOptions): Promise<SeedResult>
  content(): Promise<CanvasContent>
  componentsOf(ids: string[]): Promise<ActorComponent[]>
  revisionsOf(keys: RevisionKey[]): Promise<ActorRevision[]>
  /** what a browser's edit at a revision replaced in frames whose HTML is not in memory */
  replacedHtml(revision: number, frameIds: string[]): Promise<ReplacedHtml[]>
}
let actorFor: (canvasId: string) => HostActor = (canvasId) => actors.CanvasActor.get(canvasId)

export function setHostActor(get: (canvasId: string) => HostActor) {
  actorFor = get
}

export const RUN_ATTEMPTS = 3

class ActorRefusedError extends Error {
  constructor(canvasId: string, kind: string) {
    super(`canvas ${canvasId}'s actor refused the write (${kind})`)
    this.name = 'ActorRefusedError'
  }
}

const ACTOR_CALL_MS = 30_000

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

/** Retry transport failures only. Replaying a command cannot fix an actor error. */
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
  const cause = error.cause
  const reason = cause instanceof Error || typeof cause === 'string' || typeof cause === 'number' ? String(cause) : ''
  return /ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|fetch failed|socket hang up|network|terminated|\b50[234]\b/i.test(
    `${error.name} ${error.message} ${reason}`,
  )
}

/** Report actor parse limits like local work budget failures. */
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

export async function runOnActor(canvas: Canvas, given: CanvasWrite): Promise<unknown> {
  const { id: canvasId } = canvas
  /* Queue management stays local. A detach can change frames, so it goes to the actor. */
  const own = await runOnServer(canvasId, given, (command) => runOnActor(canvas, command))
  if (own) return answerWrite(canvasId, given, own.result, {})
  restOn(canvasId)
  const seed = newIdSeed()
  const prepared = await prepareForActor(canvasId, given, seed)
  if ('answer' in prepared) return prepared.answer
  const { command, dry, before } = prepared
  /* Sending the server's copy would overwrite the actor's current streams. */
  const { streams: _streams, ...shared } = dryRunSettingsFor(canvas)
  const settings: DryRunSettings = { ...shared, seed }
  const requestId = nanoid()
  const awaited: Awaited = { command, before }
  awaiting.set(requestId, awaited)
  try {
    const answer = await runAwaited(canvasId, command, dry, before, settings, requestId, awaited)
    forgetPlannedCopy(before)
    return answer
  } catch (error) {
    /* A lost reply can hide a successful copy. Recovery still needs its page plan. */
    if (!isTransient(error)) forgetPlannedCopy(before)
    throw error
  } finally {
    awaiting.delete(requestId)
    if (lanes.get(canvasId)?.waiting.size) void drain(canvasId)
  }
}

async function runAwaited(
  canvasId: string,
  command: CanvasWrite,
  dry: DryRunCommand,
  before: Before,
  settings: DryRunSettings,
  requestId: string,
  awaited: Awaited,
): Promise<unknown> {
  const actor = actorFor(canvasId)
  /*
   * Wait for pending page writes or an actor could commit a frame to a rejected page. Do not yield between the
   * checks and dispatch.
   */
  await lastCommit(canvasId)
  mustHold()
  /* somebody may have opened a text of the frame meanwhile */
  refuseOverTyping(command)
  /* The route decides when to keep a stamp because it can be a side effect of another operation. */
  if (command.type !== 'stamp-element-id') stand()
  let result: RunResult
  try {
    const resolved = await runResolvingLibraries(canvasId, dry as DryRunCommand & { library?: never }, async (sent) => {
      const result = await withRetries('run', () => actor.run(sent, settings, { requestId }))
      const answer = 'answer' in result ? result.answer : undefined
      return { ok: !answer || answer.ok, ...(answer && !answer.ok ? { refusal: answer.refusal } : {}), result }
    })
    result = resolved.result
  } catch (error) {
    if (isTransient(error)) {
      if (command.type === 'move-frames') {
        if (!awaited.move) await recover(canvasId)
        if (awaited.move) {
          await awaited.move
          return command.frames.map(({ id }) => store.getFrame(id))
        }
      } else recoverLater(canvasId)
    }
    throw budgetRefusal(error, canvasId) ?? error
  }
  if ('refused' in result) throw new ActorRefusedError(canvasId, result.refused.kind)
  if (!result.committed) {
    if (!result.answer.ok && result.answer.refusal.kind === 'conflict') await reach(canvasId, result.answer.revision)
    return answerFor(canvasId, command, result.answer, before)
  }
  /* If the event arrived first, reuse the state it captured before applying the commit. */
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

export interface Filing extends actions.FrameFiling {
  sectionMoves?: { pageId: string; sections: CanvasSection[]; revision?: number }[]
  tokens?: TokenCommand['type']
  /** A null record means the stream closed. */
  stream?: {
    frameId: string
    step: 'chunk' | 'settle' | 'close'
    started: boolean
    done: boolean
    applied: boolean
    record: Omit<StreamRecord<Actor>, 'base'> | null
  }
  restore?: { savedBy: string }
}

/** Only an original command reply can carry documents. Replays and events may need another read. */
export type Commit = {
  revision: number
  effects: RunEffects | EventEffects
  answer?: DryRunAnswer
  how: Filing
  /** Use the event only if the reply fails to arrive in time. */
  backstop?: { requestId: string }
  /** Direct browser edits cannot change definitions or tokens. Known documents need no further read. */
  browser?: { documents: Record<string, string> }
}

type EventEffects = Pick<CommittedWrite, 'frames' | 'designChanged' | 'activity'>

/** The retry limit bounds how long queued callers wait. Recovery continues after they give up. */
export const feederLimits = {
  gapMs: 2_000,
  backstopMs: 2_000,
  recoverBaseMs: 250,
  recoverMaxMs: 30_000,
  recoverAttempts: 5,
  replacedMs: 5_000,
}

/** The write committed, but the server still needs to refresh its copy. */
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
  waiting: Map<number, { commit: Commit; at: number; done: Settle[] }>
  draining: boolean
  timer?: ReturnType<typeof setTimeout>
  /** Reject these waiters on the first failed recovery read. */
  recover?: Settle[]
  failures: number
  retryAt?: number
  /** An older index must never cause recovery to delete a newer frame. */
  created: Map<string, number>
}
type Settle = { resolve: () => void; reject: (error: unknown) => void }

const lanes = new Map<string, Lane>()

/** Pending work pins the canvas in memory. */
export function actorFeeding(canvasId: string): boolean {
  const lane = lanes.get(canvasId)
  return !!lane && (lane.draining || lane.waiting.size > 0 || lane.recover !== undefined)
}

function laneOf(canvasId: string): Lane {
  let lane = lanes.get(canvasId)
  if (!lane) lanes.set(canvasId, (lane = { waiting: new Map(), draining: false, failures: 0, created: new Map() }))
  return lane
}

/** Resolve once memory includes this revision. A reply, event and recovery read can all report the same commit. */
export function deliver(canvasId: string, commit: Commit): Promise<void> {
  const held = appliedRevision(canvasId)
  if (held !== undefined && commit.revision <= held) return Promise.resolve()
  const lane = laneOf(canvasId)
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

/** Never apply commits concurrently with recovery or with one another. */
async function drain(canvasId: string) {
  const lane = laneOf(canvasId)
  if (lane.draining) return
  lane.draining = true
  try {
    for (;;) {
      const held = appliedRevision(canvasId)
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
      /* A follower can race the initial load. Establish a baseline from the actor before ordering replies. */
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
          /* The actor already committed. Let recovery settle the callers. */
          console.error('[canvas actors] could not apply a commit; reading the canvas again', canvasId, error)
          lane.recover = [...(lane.recover ?? []), ...entry.done]
        }
        continue
      }
      const oldest = Math.min(...[...lane.waiting.values()].map((waiting) => waiting.at))
      const left = backstop && 'waitMs' in backstop ? backstop.waitMs : feederLimits.gapMs - (now - oldest)
      if (left <= 0) {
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
 * Detach so a later caller rollback cannot undo a committed actor write. Advance the revision only after the
 * local transaction commits. Keep existing HTML if rendering fails.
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
  if (wanted.length) {
    const read = await renderedAll(canvasId, wanted)
    for (const frame of read.frames) {
      const { html, ...rest } = frame
      fields.set(frame.id, rest)
      if (read.bad.has(frame.id)) documents.delete(frame.id)
      else documents.set(frame.id, html)
    }
    /* Retry before accepting fields alone. Never substitute a blank document. */
    const missingNew = entries
      .filter((entry) => entry.change === 'created' && !documents.has(entry.id))
      .map((entry) => entry.id)
    if (missingNew.length) {
      const again = await renderedAll(canvasId, missingNew)
      for (const frame of again.frames) {
        const { html, ...rest } = frame
        fields.set(frame.id, rest)
        if (again.bad.has(frame.id)) continue
        read.bad.delete(frame.id)
        documents.set(frame.id, html)
      }
    }
    for (const id of read.bad)
      console.error(
        `[canvas actors] frame ${id} of canvas ${canvasId} could not be rendered whole; memory keeps its copy`,
      )
  }
  /* Recover definitions and tokens from the actor when the reply is missing. */
  const content = commit.answer || commit.browser ? undefined : await contentChanges(canvasId)
  const saved = commit.answer ? savedDefinitions(canvasId, commit.answer) : (content?.defs ?? [])
  const tokens = commit.answer
    ? (tokensOf(commit.answer) ?? (await carriedTokens(canvasId, commit.answer)))
    : content?.tokens
  const pages = [
    ...(componentsAnswer(commit.answer)?.pages ?? []),
    ...entries.flatMap((entry) => {
      const pageId = (entry.after ?? fields.get(entry.id))?.pageId
      return entry.change !== 'deleted' && pageId ? [pageId] : []
    }),
  ]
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
      /* asFeeder covers only synchronous work. Await the commit outside it. */
      transaction(async () => {
        stand()
        const { how } = commit
        const copied = addPages(canvasId, pages, how.actor)
        for (const def of saved) store.saveComponent(canvasId, def)
        const adopted = commit.answer ? announceAdopted(canvasId, commit.answer, how.actor) : new Set<string>()
        /*
         * For frame writes, announce changed mains before the frame. Component commands announce definitions
         * afterward.
         */
        const ofComponents = !!componentsAnswer(commit.answer)
        const told = saved.filter((def) => !adopted.has(def.id))
        if (!ofComponents) for (const def of told) actions.broadcastComponent(canvasId, def, how.actor)
        const tokensChanged = !!tokens && store.setTokens(canvasId, tokens.tokens, tokens.themes)
        if (tokensChanged && !commit.answer) actions.tellTokens(canvasId, how.actor)
        let streamed: Entry | undefined
        for (const entry of entries) {
          const after = entry.after ?? fields.get(entry.id)
          const filed = { ...entry, ...(after ? { after } : {}) }
          /* a stream's own frame is filed with its step, below */
          if (how.stream?.frameId === entry.id && entry.change === 'updated') streamed = filed
          else
            fileEntry(canvasId, filed, documents.get(entry.id), how, {
              replaced: replaced.get(entry.id),
              copied: !!after?.pageId && copied.has(after.pageId),
            })
          /* Recovery compares each frame's creation revision with the index it read. */
          if (entry.change === 'created') {
            lane.created.set(entry.id, commit.revision)
            noteActorFrame(entry.id, canvasId)
          } else if (entry.change === 'deleted') {
            lane.created.delete(entry.id)
            afterCommit(() => noteActorFrame(entry.id, null))
          }
        }
        for (const { pageId, sections, revision } of how.sectionMoves ?? [])
          actions.setSections(canvasId, pageId, sections, how.actor, revision ?? commit.revision)
        if (how.stream) fileStreamStep(canvasId, how, streamed, streamed && documents.get(streamed.id))
        if (ofComponents) for (const def of told) actions.broadcastComponent(canvasId, def, how.actor)
        for (const line of commit.effects.activity) actions.logComponent(canvasId, how.actor, line)
        if (followed.length) rerenderUsing(canvasId, followed, written, how.actor, prepared)
        if (commit.answer) announceTokens(canvasId, commit.answer, how, tokensChanged)
      }),
    ),
  )
  noteAppliedBaseline(canvasId, Math.max(appliedRevision(canvasId) ?? commit.revision, commit.revision))
}

/** Command events cover lost replies. Browser edits have no server reply to wait for. */
export function applyCommittedWrite(canvasId: string, event: CommittedWrite): Promise<void> {
  if (event.source.kind === 'browser') return deliver(canvasId, browserCommit(event))
  const awaited = awaiting.get(event.source.requestId)
  if (event.source.sectionMove && !awaited) {
    if ((appliedRevision(canvasId) ?? 0) >= event.revision) return Promise.resolve()
    return recover(canvasId)
  }
  const applied = deliver(canvasId, {
    revision: event.revision,
    effects: { frames: event.frames, designChanged: event.designChanged, activity: event.activity },
    how:
      awaited?.command.type === 'move-frames'
        ? filingOf(awaited.command, undefined, awaited.before)
        : unattributedFiling(),
    backstop: { requestId: event.source.requestId },
  })
  if (awaited?.command.type === 'move-frames') awaited.move = applied
  return applied
}

type Awaited = {
  move?: Promise<void>
  command: CanvasWrite
  before: Before
  filed?: Before
}
const awaiting = new Map<string, Awaited>()

/** Attributing an unknown write to an agent would replay the design and open a task. */
function unattributedFiling(): Filing {
  return { actor: actions.resolveActor({ kind: 'user' }), kind: 'write' }
}

/**
 * A pending command supplies attribution after the wait expires. Stream steps require the reply itself, so their
 * fallback stays unattributed.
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
  return effects.frames.map((frame) => ({ ...frame }))
}

function isLoaded(frameId: string): boolean {
  const frame = store.getFrame(frameId)
  return !!frame && htmlLoaded(frame)
}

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

function committedFields(canvasId: string, frame: Omit<ActorFrame, 'html'>) {
  return normalizeFrameFields({ ...frame, canvasId })
}

function fileEntry(
  canvasId: string,
  entry: Entry,
  html: string | undefined,
  how: Filing,
  /** A page copy has one activity entry for the whole page. */
  { replaced, copied }: { replaced?: ReplacedHtml; copied: boolean },
) {
  const { id, change, after, htmlChanged } = entry
  if (change === 'deleted') {
    actions.fileDeletion(id, how.actor)
    return
  }
  if (!after) return
  const fields = committedFields(canvasId, after)
  const frame = store.getFrame(id)
  if (change === 'created') {
    const made = frame ? undefined : store.insertFrame(fields, html)
    if (made) actions.fileNewFrame(made, how.actor, { copied })
    return
  }
  if (!frame) return
  const committed = { changed: htmlChanged, replaced: entry.replaced ?? replaced?.html }
  if (!htmlLoaded(frame)) {
    actions.fileFrame({ fields, committed }, how)
    return
  }
  /* The page may have loaded while we fetched the previous HTML. Use its version if available. */
  if (replaced && htmlChanged && html === undefined) actions.fileReplacedVersion(id, replaced, how.actor)
  const document = htmlChanged ? html : undefined
  /* A storage-only rewrite leaves the visible design and version unchanged. */
  if ((document === undefined || document === frame.html) && isDeepStrictEqual(fields, frameFields(frame))) return
  const write = { fields, html: document, committed }
  if (how.restore) actions.adoptRestoredVersion(write, how.actor, how.restore.savedBy)
  else actions.fileFrame(write, how)
}

/**
 * Fetch the previous HTML for unloaded frames before applying the edit. If the read times out or the snapshot
 * expired, skip that history entry and apply the edit.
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

function fileStreamStep(canvasId: string, how: Filing, entry: Entry | undefined, html: string | undefined) {
  const { frameId, step, started, done, applied, record } = how.stream!
  /* not the stream found idle (a chunk came since): it stays open, nothing is filed */
  if (!applied) return
  /* a close that wrote nothing is told of all the same: the frame stays at the version it has */
  const after = entry?.after?.updatedAt === entry?.before?.updatedAt ? undefined : entry?.after
  const changed = !!entry?.htmlChanged
  actions.adoptStreamWrite(frameId, {
    kind: step,
    actor: how.actor,
    write: after && {
      fields: committedFields(canvasId, after),
      html: changed ? html : undefined,
      committed: { changed },
    },
    started,
    done,
    stream: record,
  })
}

/** Install pages before their frames. Use the copy plan to distinguish copied pages from the Components page. */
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

/** Without a reply, refresh stale definitions with their history and reload all tokens and themes. */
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

const CONTENT_BATCH = 50
/** Where the actor keeps the canvas's token themes (actors/actorCommandStore.ts `THEMES_KEY`). */
const THEMES_KEY = 'tokenThemes'

/** Return all canvas tokens and themes if the command added library tokens, otherwise undefined. */
async function carriedTokens(
  canvasId: string,
  answer: DryRunAnswer,
): Promise<{ tokens: DesignToken[]; themes: string[] } | undefined> {
  if (!createdTokens(answer).length) return undefined
  const library = answer.ok && 'library' in answer ? answer.library : undefined
  if (library?.tokens)
    return { tokens: library.tokens as unknown as DesignToken[], themes: store.getTokenThemes(canvasId) }
  /* Older actors omit tokens from the reply. */
  const content = await withRetries('content', () => actorFor(canvasId).content())
  return {
    tokens: content.tokens.map((row) => row.token as unknown as DesignToken),
    themes: store.getTokenThemes(canvasId),
  }
}

function createdTokens(answer: DryRunAnswer): string[] {
  if (!answer.ok) return []
  const carried = 'library' in answer ? (answer.library?.carried ?? []) : []
  const result = componentsAnswer(answer)?.result
  const created = result?.type === 'carry-library-tokens' ? result.created : []
  return [...new Set([...carried, ...created])]
}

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

function announceTokens(canvasId: string, answer: DryRunAnswer, how: Filing, tokensChanged: boolean) {
  const outcome = how.tokens && tokenOutcome(how.tokens, answer, tokensChanged)
  if (outcome) return actions.announceTokens(canvasId, how.actor, outcome)
  const library = answer.ok && 'library' in answer ? answer.library : undefined
  actions.announceTokens(canvasId, how.actor, {
    ok: true,
    type: 'create-tokens',
    results: createdTokens(answer).map((name) => ({ name, result: 'created' })),
    restyled: library?.restyled?.length ?? 0,
  })
}

interface PreparedRerenders {
  defs: ComponentDef[]
  renders: Map<Frame, { version: symbol; html?: string; refresh?: ReturnType<typeof refreshResident> }>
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
  const renders: PreparedRerenders['renders'] = new Map()
  const snapshot = frameSnapshots()
  const started = performance.now()
  let slice = started
  let workers = 0
  let expanded = 0
  let workerMs = 0
  // Revisit edits or loads that overtook the worker. A continuously edited frame gets a queued turn.
  for (let pass = 0; pass < 3; pass++) {
    let waited = false
    for (const frame of canvas.frames) {
      if (performance.now() - slice > 8) {
        waited = true
        await yieldTurn()
        slice = performance.now()
      }
      if (!eligibleForRender(frame, written)) continue
      const version = htmlKey(frame)
      if (renders.get(frame)?.version === version) continue
      const refresh = refreshResident(frame, ids, defs)
      if (refresh || !mentionsAny(frame, ids)) {
        renders.set(frame, { version, refresh })
        continue
      }
      const document = snapshot(frame)
      if ('html' in document && !needsWaking(document.html, defs)) {
        renders.set(frame, { version })
        continue
      }
      if ('source' in document) expanded++
      const before = performance.now()
      const html = await renderActorFrame({ canvasId, frameId: frame.id, document, defs })
      slice = performance.now()
      workerMs += slice - before
      workers++
      waited = true
      renders.set(frame, { version, html })
    }
    if (!waited) break
  }
  const elapsed = Math.round(performance.now() - started)
  if (elapsed >= 250 || renders.size >= 100)
    console.info(
      '[component-render]',
      JSON.stringify({ loaded: renders.size, expanded, workers, workerMs: Math.round(workerMs), elapsedMs: elapsed }),
    )
  return { defs, renders }
}

/** Only publish results for the exact snapshot. A memory-only change leaves updatedAt unchanged. */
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
  const retry: string[] = []
  for (const frame of canvas.frames) {
    if (!eligibleForRender(frame, written)) continue
    const result = renders?.get(frame)
    if (!result || result.version !== htmlKey(frame)) {
      retry.push(frame.id)
      continue
    }
    const change = result.refresh ?? result.html
    if (change !== undefined && change !== 'unchanged' && actions.rerenderFromActor(canvasId, frame.id, change, actor))
      count++
  }
  if (retry.length) afterCommit(() => enqueue('propagate', canvasId, ids, actor, { onlyFrameIds: retry }))
  if (!count) return
  const names = followed.map((def) => `“${def.name}”`)
  actions.logComponent(canvasId, actor, `updated ${names.join(', ')} in ${count} frame${count === 1 ? '' : 's'}`)
}

/** On reconnect, allow in-flight replies to supply documents and attribution before recovering gaps. */
export function catchUpTo(canvasId: string, revision: number) {
  const timer = setTimeout(() => {
    const held = appliedRevision(canvasId)
    if (held === undefined || held < revision) recoverLater(canvasId)
  }, feederLimits.gapMs)
  timer.unref?.()
}

/** Give the winning commit time to arrive so a conflict response can include the current frame. */
async function reach(canvasId: string, revision: number) {
  const behind = () => (appliedRevision(canvasId) ?? -1) < revision
  const until = Date.now() + feederLimits.gapMs
  while (behind() && Date.now() < until) await sleep(REACH_POLL_MS)
  /* the lane has said why, where it could not read the canvas */
  if (behind()) await recover(canvasId).catch(() => {})
}

const REACH_POLL_MS = 20

function recoverLater(canvasId: string) {
  void recover(canvasId).catch((error: unknown) =>
    console.error('[canvas actors] could not read a canvas again from its actor', canvasId, error),
  )
}

/** Recovery runs in the same queue as commits. A failed read rejects these callers but leaves a retry scheduled. */
export function recover(canvasId: string): Promise<void> {
  const lane = laneOf(canvasId)
  return new Promise<void>((resolve, reject) => {
    lane.recover = [...(lane.recover ?? []), { resolve, reject }]
    if (lane.failures >= feederLimits.recoverAttempts) lane.retryAt = undefined
    void drain(canvasId)
  })
}

/**
 * An index may already be stale. Never remove newer frames or move the applied revision backward. Missed events
 * cannot supply history or activity.
 */
async function recoverNow(canvasId: string, lane: Lane): Promise<void> {
  /* a canvas that left memory has nothing to bring in line: it is read from its actor when it opens */
  const before = store.canvasIfLoaded(canvasId)
  if (!before) return
  const actor = actorFor(canvasId)
  const index = await withRetries('index', () => actor.index(sectionCursors(before)))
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
    how: {
      ...unattributedFiling(),
      sectionMoves: index.moves?.map(readSectionMove),
    },
  })
  for (const { requestId } of index.moves ?? []) {
    const awaited = awaiting.get(requestId)
    if (awaited) awaited.move = Promise.resolve()
  }
  noteAppliedBaseline(canvasId, Math.max(appliedRevision(canvasId) ?? index.revision, index.revision))
}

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

/** When the reply omits history, reconstruct it with the same revision rule as local writes. */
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
