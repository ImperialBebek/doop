import { isApproved } from '../../../shared/frameStatuses.ts'
import { FrameVersionConflict, WriteRefusedError } from '../../lib/writeRefusal.ts'
import { isDeleted, type ComponentDef } from '../../../shared/components.ts'
import { ComponentError } from '../../../shared/componentCommands.ts'
import type { TokenCommand, TokenCommandOutcome } from '../../../shared/tokenCommands.ts'
import type { DesignToken, TokenResult } from '../../../shared/designTokens.ts'
import type { StreamRecord } from '../../../shared/streamCommands.ts'
import type { Actor, Frame } from '../../../shared/types.ts'
import type {
  DryRunAnswer,
  DryRunCommand,
  DryRunComponentResult,
  DryRunComponentsAnswer,
  DryRunFramesAnswer,
  DryRunRefusal,
  DryRunStreamAnswer,
  DryRunTokenAnswer,
} from '../../../actors/actor.ts'
import * as actions from '../actions.ts'
import type { Filing } from './actorHost.ts'
import { dryRunOf, libraryDry, withMintedIds } from './actorDryRun.ts'
import { asFeeder } from './actorWriters.ts'
import type { CanvasWrite, LibraryWrite } from '../canvasWrites.ts'
import { detachAllInstances, instancesIn } from '../components/componentActions.ts'
import * as persist from '../../db/persist.ts'
import { refreshResident } from '../frames/compactResident.ts'
import { frameMeta, htmlLoaded } from '../frames/frameHtml.ts'
import { libraryDryRunCommand } from '../components/libraryAttachment.ts'
import { renderActorFrame, sameDefinitions } from './actorRender.ts'
import { WORKER_THRESHOLD } from '../frames/frameThread.ts'
import type { FrameOutcome, FrameTurn } from '../frames/propagation.ts'
import { planPageCopy, type PageCopy, type PageCopyPlan } from '../canvasCopies.ts'
import { store } from '../store.ts'
import { optional } from '../workBudget.ts'
import { answerWrite } from '../writeAnswers.ts'
import { beforeOf, detailsFilingOf, isDetailsWrite, type Before as KnownBefore } from '../writeCommands.ts'
import { canvasPages } from '../../../shared/pages.ts'

/**
 * canvas-actors: what the actor host (server/canvas/actor/actorHost.ts) needs to run every command of the
 * canvas write entry on an actor canvas: each command as the actor's `run` takes it (ids
 * minted, a library command's attachment built, a restore's version read, the stream left to
 * the actor's own row), what the server knew before it ran (for the answer and the filing),
 * how the feeder files it, and what the actor said of it as the local host's own handlers
 * hand it over, which the caller's answer is made from (server/canvas/writeAnswers.ts) once the
 * feeder applied the commit.
 *
 * Some commands are not the actor's: the background queue's turns. A
 * propagation turn renders a frame again in memory from the definitions memory holds (the
 * actor stores references, which it renders when read); a detach turn sends `change-instances`
 * with `detach` for the instances of the frame; detaching every instance only queues those
 * turns.
 *
 * A page copy (`copy-page`) is the one command of two owners: the frames are the actor's, copied
 * there in one commit (`copy-frames`: all of them or none), and the page list is the server's.
 * The server plans the copy (the page, the id of each copy, the guides: `planPageCopy`)
 * and keeps the plan by its page (`plannedCopies`); the feeder, finding frames on a page memory
 * lacks, adds a planned page as the copy it is (after its source, named against the list as it
 * then is, with its guides) instead of taking it for a Components page. That holds however the
 * commit reaches the feeder: the reply, its event standing in for a lost reply, or a re-read.
 */

/** What the server knew before a command ran, with what only a command of an actor canvas needs. */
export interface Before extends KnownBefore {
  /** a stream's writer, as the server last held the stream */
  streamActor?: Actor
  /** a version restore: the version put back, and the document it replaces as memory held it */
  version?: { html: string; width: number; height: number; savedBy: string }
  html?: string
  replacedByAgent?: boolean
  /** a page copy: what the server planned of it */
  pageCopy?: PageCopyPlan
}

/** The actor refused a page copy: a frame of the page went, or an id was taken, between the
 *  server's plan and the actor's run. Nothing was copied. */
export class PageCopyRefusedError extends Error {
  constructor(canvasId: string, kind: string) {
    super(`the page of canvas ${canvasId} was not copied (${kind}): its frames changed as it was copied`)
    this.name = 'PageCopyRefusedError'
  }
}

type PlannedCopy = PageCopyPlan & { canvasId: string; actor: Actor; at: number }
/** the copied page's id → a page copy sent to an actor whose page memory does not have yet */
const plannedCopies = new Map<string, PlannedCopy>()
/** how long a plan is kept for a copy whose outcome never became known */
const PLANNED_COPY_MS = 10 * 60_000

/** The page copy a page memory lacks is the page of, when it is one. The plan stays until its
 *  command settles (`forgetPlannedCopy`): a commit the feeder could not apply is read again
 *  from the actor, and finds its page a copy's still. */
export function plannedCopyOf(canvasId: string, pageId: string): PlannedCopy | undefined {
  const planned = plannedCopies.get(pageId)
  return planned?.canvasId === canvasId ? planned : undefined
}

/** The command's page copy is settled (in memory, refused, or failed for good): its plan goes.
 *  A copy whose call failed on the way keeps it, since the actor may have committed it. */
export function forgetPlannedCopy(before: Before) {
  if (before.pageCopy) plannedCopies.delete(before.pageCopy.page.id)
}

/** A page copy as the actor is sent it, or its answer when there is nothing to send: a page
 *  that is gone, or one with no frames, whose copy is the server's alone. */
function preparePageCopy(canvasId: string, command: Extract<CanvasWrite, { type: 'copy-page' }>): Prepared {
  const plan = planPageCopy(canvasId, command.pageId)
  if (!plan) return { answer: undefined }
  if (!plan.frameIds.size) {
    const added = actions.adoptCopiedPage(canvasId, plan, command.actor)
    return { answer: added && ({ source: plan.source, ...added, frames: [] } satisfies PageCopy) }
  }
  const now = Date.now()
  for (const [pageId, planned] of plannedCopies) if (now - planned.at > PLANNED_COPY_MS) plannedCopies.delete(pageId)
  plannedCopies.set(plan.page.id, { ...plan, canvasId, actor: command.actor, at: now })
  return {
    command,
    dry: {
      type: 'copy-frames',
      copies: [...plan.frameIds].map(([from, to]) => ({ from, to })),
      pageId: plan.page.id,
      by: command.actor.name,
    },
    before: { pageCopy: plan },
  }
}

/** A command as the actor runs it, or the local host's answer when there is nothing to send. */
export type Prepared = { command: CanvasWrite; dry: DryRunCommand; before: Before } | { answer: unknown }

const LIBRARY_TYPES = new Set<CanvasWrite['type']>([
  'import-component',
  'sync-component',
  'sync-library-updates',
  'pull-library',
  'carry-library-tokens',
])
export const STREAM_TYPES = new Set<CanvasWrite['type']>(['append-frame-html', 'settle-stream', 'close-stream'])

/** The command as the actor canvas's actor runs it, with what only the server knows. */
export async function prepareForActor(canvasId: string, given: CanvasWrite, seed: string): Promise<Prepared> {
  if (given.type === 'copy-page') return preparePageCopy(canvasId, given)
  let command = withMintedIds(given, seed)
  const before: Before = beforeOf(canvasId, command)
  if (STREAM_TYPES.has(command.type) && 'frameId' in command)
    before.streamActor = actions.streamState(command.frameId)?.actor as Actor | undefined
  if (command.type === 'restore-version') {
    const { frame } = before
    if (frame && htmlLoaded(frame)) before.html = frame.html
    const version = await persist.getFrameVersion(command.frameId, command.versionId)
    if (!version) return { answer: null }
    before.version = version
  }
  let dry: DryRunCommand | undefined
  if (LIBRARY_TYPES.has(command.type)) {
    const built = libraryDry(canvasId, command as LibraryWrite, seed)
    /* refused before anything is written: as the local host refuses it */
    if (!built) libraryDryRunCommand(canvasId, command as LibraryWrite)
    if (!built) throw new ComponentError('the library command was refused')
    ;({ command, dry } = built)
  } else dry = dryRunOf(command, before)
  /* a status the canvas does not have: there is nothing to send */
  if (!dry && isDetailsWrite(command)) return { answer: answerWrite(canvasId, command, undefined, before) }
  if (!dry) throw new Error(`${command.type} cannot be sent to a canvas actor`)
  return { command, dry, before }
}

/** What the server reads once the actor has committed, before the feeder files the commit:
 *  whether an agent wrote the design a restore replaced, as memory knows it then (the design
 *  the actor's `replaced` answers, unless a commit is still on its way to memory). */
export function beforeFiling(command: CanvasWrite, before: Before) {
  if (command.type === 'restore-version') before.replacedByAgent = actions.agentWroteFrame(command.frameId)
}

/** How the feeder files what the command committed: who did it, and as what. */
export function filingOf(command: CanvasWrite, answer: DryRunAnswer | undefined, before: Before): Filing {
  if (isDetailsWrite(command)) return detailsFilingOf(command, before)
  switch (command.type) {
    case 'write-frame':
      return { actor: command.actor, kind: 'write', replace: command.replace }
    case 'create-tokens':
    case 'set-tokens':
    case 'set-token-themes':
      return { actor: command.actor, kind: 'annotation', restyled: true, tokens: command.type }
    case 'carry-library-tokens':
      return { actor: command.actor, kind: 'annotation', restyled: true }
    case 'restore-version':
      return { actor: command.actor, kind: 'restore', restore: { savedBy: before.version?.savedBy ?? '' } }
    case 'append-frame-html':
    case 'settle-stream':
    case 'close-stream': {
      const actor =
        command.type === 'append-frame-html'
          ? command.actor
          : (before.streamActor ?? actions.resolveActor({ name: before.frame?.updatedBy ?? '', kind: 'agent' }))
      const stream = streamAnswer(answer)
      return {
        actor,
        kind: 'stream',
        stream: {
          frameId: command.frameId,
          step: command.type === 'append-frame-html' ? 'chunk' : command.type === 'settle-stream' ? 'settle' : 'close',
          started: !!stream?.started,
          done: command.type === 'append-frame-html' && !!command.done,
          /* a settle or close of a stream that is not the one found idle wrote nothing */
          applied: stream?.applied ?? false,
          record: stream?.stream ? streamRecord(stream.stream, actor) : null,
        },
      }
    }
    default:
      return { actor: 'actor' in command ? command.actor : actions.resolveActor({ kind: 'user' }), kind: 'write' }
  }
}

/** A stream as the actor left it, as the server keeps its copy (without the base, which only
 *  the actor reads on an actor canvas). */
function streamRecord(
  stream: NonNullable<Extract<DryRunAnswer, { kind: 'stream' }>['stream']>,
  actor: Actor,
): Omit<StreamRecord<Actor>, 'base'> {
  return {
    actor,
    escaped: stream.escaped,
    lastActivity: stream.lastActivity,
    tail: stream.tail,
    issues: stream.issues as StreamRecord['issues'],
    renames: stream.renames as StreamRecord['renames'],
  }
}

/* ------------------------------------------------------------------ */
/* Answers                                                              */
/* ------------------------------------------------------------------ */

/** A command's answer, made as the local host's is (server/canvas/writeAnswers.ts) from what the canvas's actor
 *  said of it and memory as the feeder left it. Throws the refusals the local host throws. */
export function answerFor(canvasId: string, command: CanvasWrite, answer: DryRunAnswer, before: Before): unknown {
  if (!answer.ok) throwRefusal(canvasId, command, answer.refusal)
  return answerWrite(canvasId, command, resultOf(canvasId, command, answer, before), before)
}

function throwRefusal(canvasId: string, command: CanvasWrite, refusal: DryRunRefusal) {
  if (refusal.kind === 'conflict') {
    const frame = 'frameId' in command ? store.getFrame(command.frameId) : undefined
    if (frame) throw new FrameVersionConflict(frame)
  }
  if (refusal.kind === 'component') throw new ComponentError(refusal.message)
  if (refusal.kind === 'refused') throw new WriteRefusedError(refusal.message, refusal.abandoned)
  if (refusal.kind === 'needs')
    throw new ComponentError(`no component named ${refusal.names.map((name) => `“${name}”`).join(', ')}`)
  if (command.type === 'copy-page') throw new PageCopyRefusedError(canvasId, refusal.kind)
}

/** What the actor said, as the local host's own handler hands it over. */
function resultOf(canvasId: string, command: CanvasWrite, answer: DryRunAnswer, before: Before): unknown {
  const components = componentsAnswer(answer)
  if (components) return componentResult(canvasId, command, components.result)
  switch (command.type) {
    case 'settle-stream':
    case 'close-stream':
      return streamAnswer(answer)?.applied ?? false
    case 'create-tokens':
    case 'set-tokens':
    case 'set-token-themes':
      return tokenOutcome(command.type, answer)
    case 'stamp-element-id':
      return actions.stampedFrame(command.frameId, framesAnswer(answer)?.elementId)
    case 'restore-version': {
      const frame = answer.ok && store.getFrame(command.frameId)
      if (!frame) return undefined
      /* what the restore replaced as the actor held it when it ran, not memory's copy before */
      const replaced = framesAnswer(answer)?.replaced
      const { width, height } = replaced ?? before.frame ?? frame
      const html = replaced?.html ?? before.html ?? ''
      return { frame, replaced: { html, width, height }, replacedByAgent: !!before.replacedByAgent }
    }
    case 'copy-page':
      return pageCopyAnswer(canvasId, before.pageCopy)
    default:
      /* a frame's document and its details are answered from what the shared command came to */
      return answer
  }
}

/** What a component command came to, with the definitions and frames memory holds for the ids the actor names. */
function componentResult(canvasId: string, command: CanvasWrite, result: DryRunComponentResult): unknown {
  const component = (id: string) => componentOf(canvasId, id)
  switch (result.type) {
    case 'create-components':
      return result.entries.map((entry) => (entry.ok ? { ...entry, component: component(entry.component) } : entry))
    case 'delete-component': {
      const { deleted, instancesKept, frames } = result
      return { deleted, component_id: result.component, instances_kept: instancesKept, frames }
    }
    case 'insert-instance':
      return { frame: store.getFrame(result.frameId)!, instanceId: result.instanceId }
    case 'change-instances': {
      const { frameId, missing, detached } = result
      const frame = store.getFrame(frameId)!
      const instances = 'view' in command && command.view ? optional(() => instancesIn(frame)) : undefined
      return { frame, missing, ...(detached === undefined ? {} : { detached }), instances }
    }
    case 'sync-library-updates':
      return { waiting: result.waiting, updated: result.updated.map(component) }
    case 'pull-library':
      return result
    case 'carry-library-tokens':
      return result.created.map((name): TokenResult => ({ name, result: 'created' }))
    default: {
      const { type: _type, ...made } = result
      return { ...made, component: component(result.component) }
    }
  }
}

function componentOf(canvasId: string, id: string): ComponentDef {
  const def = store.getComponents(canvasId).find((candidate) => candidate.id === id)
  if (!def) throw new ComponentError(`component ${id} is not in memory after its commit`)
  return def
}

/** The answer of a component or library command, or undefined for any other. */
export function componentsAnswer(answer: DryRunAnswer | undefined): DryRunComponentsAnswer | undefined {
  return answer?.ok && 'kind' in answer && answer.kind === 'components' ? answer : undefined
}

/** The answer of a token command, or undefined for any other. */
function tokensAnswer(answer: DryRunAnswer | undefined): DryRunTokenAnswer | undefined {
  return answer?.ok && 'kind' in answer && answer.kind === 'tokens' ? answer : undefined
}

/** What a token command came to in the actor, as the shared command says it here. `changed`:
 *  whether memory's tokens or themes moved with it, which the answer leaves to be found out. */
export function tokenOutcome(
  type: TokenCommand['type'],
  answer: DryRunAnswer | undefined,
  changed = true,
): TokenCommandOutcome | undefined {
  if (answer?.ok === false && answer.refusal.kind === 'themes') return { ok: false, themes: answer.refusal.message }
  const tokens = tokensAnswer(answer)
  if (!tokens) return undefined
  const { themes, restyled } = tokens
  if (type === 'set-token-themes') return { ok: true, type, themes, changed, restyled }
  return { ok: true, type, results: (tokens.results ?? []) as TokenResult[], restyled }
}

/** The answer of a stream command, or undefined for any other. */
function streamAnswer(answer: DryRunAnswer | undefined): DryRunStreamAnswer | undefined {
  return answer?.ok && 'kind' in answer && answer.kind === 'stream' ? answer : undefined
}

/** The answer of a frame command beyond its HTML, or undefined for any other. */
function framesAnswer(answer: DryRunAnswer | undefined): DryRunFramesAnswer | undefined {
  return answer?.ok && 'kind' in answer && answer.kind === 'frames' ? answer : undefined
}

/** A page copy as the local host answers it, read from memory as the feeder left it: the page
 *  under the name it was given there, its frames (one whose document the actor could not give
 *  with its fields alone) and its guides. */
function pageCopyAnswer(canvasId: string, plan: PageCopyPlan | undefined): PageCopy {
  const canvas = store.getCanvas(canvasId)
  const pages = canvas ? canvasPages(canvas) : []
  const page = plan && pages.find((candidate) => candidate.id === plan.page.id)
  if (!canvas || !plan || !page)
    throw new Error(`the copied page of canvas ${canvasId} is not in memory after its commit`)
  return {
    source: plan.source,
    page,
    pages,
    frames: [...plan.frameIds.values()].flatMap((id) => {
      const frame = store.getFrame(id)
      return frame ? [htmlLoaded(frame) ? frame : (frameMeta(frame) as Frame)] : []
    }),
    guides: (canvas.guides ?? []).filter((guide) => guide.pageId === page.id),
  }
}

/** The tokens and themes a token answer leaves, as memory keeps them. */
export function tokensOf(answer: DryRunAnswer): { tokens: DesignToken[]; themes: string[] } | undefined {
  const tokens = tokensAnswer(answer)
  return tokens && { tokens: tokens.tokens as unknown as DesignToken[], themes: tokens.themes }
}

/* ------------------------------------------------------------------ */
/* What the server does itself on an actor canvas                      */
/* ------------------------------------------------------------------ */

/** The commands an actor canvas's actor is not sent: the background queue's turns (a
 *  propagation turn rendered in memory, a detach turn sent on as `change-instances`), queueing
 *  every instance's detach. Undefined for every other command. */
export async function runOnServer(
  canvasId: string,
  command: CanvasWrite,
  send: (command: CanvasWrite) => Promise<unknown>,
): Promise<{ result: unknown } | undefined> {
  switch (command.type) {
    case 'propagate-frame':
      return {
        result: await rerenderInMemory(canvasId, command.frameId, command.componentIds, command.actor, command.turn),
      }
    case 'detach-frame':
      return { result: await detachOnActor(canvasId, command.frameId, command.componentIds, command.actor, send) }
    case 'detach-instances':
      /* reads memory and queues the turns, writing nothing itself */
      return { result: detachAllInstances(canvasId, command.component, command.actor) }
    default:
      return undefined
  }
}

/** A propagation turn on an actor canvas: the frame, when its HTML is in memory and uses
 *  these components, rendered again from the definitions memory holds (memory only: the actor
 *  stores references, and renders them when read). */
async function rerenderInMemory(
  canvasId: string,
  frameId: string,
  componentIds: string[],
  actor: Actor,
  turn?: FrameTurn,
): Promise<FrameOutcome> {
  turn?.signal.throwIfAborted()
  const frame = store.getFrame(frameId)
  if (!frame || frame.canvasId !== canvasId || !htmlLoaded(frame)) return {}
  if (actions.isFrameMidStream(frameId)) return {}
  /* nothing follows a deleted component: its instances keep the markup they have */
  const defs = store.getComponents(canvasId)
  const followed = componentIds.filter((id) => !isDeleted(defs.find((def) => def.id === id)))
  const refresh = refreshResident(frame, followed, defs)
  if (refresh === 'unchanged') return {}
  if (refresh) {
    const rendered = asFeeder(() => actions.rerenderFromActor(canvasId, frameId, refresh, actor))
    return rendered ? { touched: { id: rendered.id, name: rendered.name, approvalLost: false } } : {}
  }
  if (!followed.some((id) => frame.html.includes(id))) return {}
  const prior = frame.html
  let html: string | undefined
  if (
    prior.length >= WORKER_THRESHOLD ||
    followed.some((id) => defs.some((def) => def.id === id && def.template.length >= WORKER_THRESHOLD))
  ) {
    const snapshot = [...defs]
    html = await renderActorFrame({ canvasId, frameId, html: prior, defs: snapshot }, turn)
    turn?.signal.throwIfAborted()
    if (store.getFrame(frameId) !== frame || !htmlLoaded(frame)) return {}
    if (actions.isFrameMidStream(frameId)) return { defer: true }
    if (frame.html !== prior || !sameDefinitions(store.getComponents(canvasId), snapshot)) return { requeue: true }
  } else html = store.wakeHtml(canvasId, prior, frameId)
  if (html === undefined || html === prior) return {}
  const rendered = asFeeder(() => actions.rerenderFromActor(canvasId, frameId, html, actor))
  if (!rendered) return {}
  /* a main in this frame built from what changed: the frames using it follow next, as
     `propagateIntoFrame` queues them (its definition is the actor's to rewrite, at its next
     write; memory renders its instances from the nested definitions as they are) */
  const outer = defs.filter(
    (def) =>
      !isDeleted(def) &&
      def.mainFrameId === frameId &&
      !followed.includes(def.id) &&
      followed.some((id) => def.template.includes(id)),
  )
  if (outer.length) actions.queuePropagation(canvasId, outer, actor, frameId)
  return { touched: { id: rendered.id, name: rendered.name, approvalLost: false } }
}

/** A detach turn on an actor canvas: every instance of these components in the frame cut
 *  loose by its actor in one `change-instances` (`detachComponents`, by component, so an
 *  instance without an id, or sharing one, goes too); a frame being streamed into waits. A
 *  refusal (the component or the frame gone meanwhile) is nothing done, as `detachInFrame`
 *  answers it. */
async function detachOnActor(
  canvasId: string,
  frameId: string,
  componentIds: string[],
  actor: Actor,
  send: (command: CanvasWrite) => Promise<unknown>,
): Promise<FrameOutcome> {
  const frame = store.getFrame(frameId)
  if (!frame || frame.canvasId !== canvasId) return {}
  if (actions.isFrameMidStream(frameId)) return { defer: true }
  if (htmlLoaded(frame) && !componentIds.some((id) => frame.html.includes(id))) return {}
  const wasApproved = isApproved(frame.approval)
  let changed: { frame?: Frame; detached?: number } | undefined
  try {
    changed = (await send({
      type: 'change-instances',
      frameId,
      changes: [],
      detachComponents: componentIds,
      actor,
    })) as { frame?: Frame; detached?: number } | undefined
  } catch (error) {
    if (error instanceof ComponentError) return {}
    throw error
  }
  const count = changed?.detached ?? 0
  if (!count || !changed?.frame) return {}
  return { count, touched: { id: changed.frame.id, name: changed.frame.name, approvalLost: wasApproved } }
}
