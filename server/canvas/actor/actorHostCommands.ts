import { isApproved, findFrameStatus, type FrameStatus } from '../../../shared/frameStatuses.ts'
import { WriteRefusedError } from '../../lib/writeRefusal.ts'
import { isDeleted, type ComponentDef } from '../../../shared/components.ts'
import { ComponentError } from '../../../shared/componentCommands.ts'
import type { InlineData } from '../../../shared/inlineData.ts'
import { TokenThemesError } from '../../../shared/tokenCommands.ts'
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
import { dryRunOf, libraryDry, withMintedIds, type Known } from './actorDryRun.ts'
import { asFeeder } from './actorWriters.ts'
import type { CanvasWrite, ComponentView, LibraryWrite } from '../canvasWrites.ts'
import { catalogEntry, detachAllInstances, instancesIn, touchedFrames } from '../components/componentActions.ts'
import * as persist from '../../db/persist.ts'
import { refreshResident } from '../frames/compactResident.ts'
import { frameMeta, htmlLoaded } from '../frames/frameHtml.ts'
import { describeInlineData } from '../frames/inlineData.ts'
import { INLINE_REFUSAL } from '../frames/frameAssets.ts'
import { libraryDryRunCommand } from '../components/libraryAttachment.ts'
import { frameMetaError } from '../pageTools.ts'
import { renderActorFrame, sameDefinitions } from './actorRender.ts'
import { WORKER_THRESHOLD } from '../frames/frameThread.ts'
import type { FrameOutcome, FrameTurn } from '../frames/propagation.ts'
import { componentReuseNotes } from '../components/reuseNotes.ts'
import { store, type PageCopy, type PageCopyPlan } from '../store.ts'
import { optional } from '../workBudget.ts'
import type { LibraryConsumerUpdate } from '../../../shared/api/components.ts'
import { canvasPages } from '../../../shared/pages.ts'

/**
 * canvas-actors: what the actor host (server/canvas/actor/actorHost.ts) needs to run every command of the
 * canvas write entry on an actor canvas: each command as the actor's `run` takes it (ids
 * minted, a library command's attachment built, a restore's version read, the stream left to
 * the actor's own row), what the server knew before it ran (for the answer and the filing),
 * how the feeder files it, and the answer the local host would have given, read from memory
 * once the feeder applied the commit. A refusal is answered or thrown as the local host does.
 *
 * Some commands are not the actor's: the background queue's turns. A
 * propagation turn renders a frame again in memory from the definitions memory holds (the
 * actor stores references, which it renders when read); a detach turn sends `change-instances`
 * with `detach` for the instances of the frame; detaching every instance only queues those
 * turns.
 *
 * A page copy (`copy-page`) is the one command of two owners: the frames are the actor's, copied
 * there in one commit (`copy-frames`: all of them or none), and the page list is the server's.
 * The server plans the copy (the page, the id of each copy, the guides: `store.planPageCopy`)
 * and keeps the plan by its page (`plannedCopies`); the feeder, finding frames on a page memory
 * lacks, adds a planned page as the copy it is (after its source, named against the list as it
 * then is, with its guides) instead of taking it for a Components page. That holds however the
 * commit reaches the feeder: the reply, its event standing in for a lost reply, or a re-read.
 */

/** What the server knew before a command ran: what its answer and its filing read. */
export type Before = {
  target?: FrameStatus
  /** the frame the command names, as memory held it (its HTML when loaded) */
  frame?: Frame
  html?: string
  /** a stream's writer, as the server last held the stream */
  streamActor?: Actor
  /** a version restore: the version put back */
  version?: { html: string; width: number; height: number; savedBy: string }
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
  const plan = store.planPageCopy(canvasId, command.pageId)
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
  const frameId = 'frameId' in command ? command.frameId : undefined
  const frame = frameId ? store.getFrame(frameId) : undefined
  const before: Before = {
    ...(frame ? { frame } : {}),
    ...(frame && htmlLoaded(frame) ? { html: frame.html } : {}),
  }
  const known: Known = frameId ? { streaming: actions.isFrameStreaming(frameId) } : {}
  if (command.type === 'set-approval' || command.type === 'agent-approval') {
    const statuses = actions.frameStatusesFor(canvasId)
    const name =
      'ready' in command
        ? command.ready
          ? 'approved'
          : 'draft'
        : typeof command.status === 'string'
          ? command.status
          : command.status.id
    const target = findFrameStatus(statuses, name)
    if (!target) return { answer: { ok: false, error: 'Unknown frame status' } }
    known.statuses = statuses
    known.target = before.target = target
  }
  if (STREAM_TYPES.has(command.type) && frameId) {
    const held = actions.streamState(frameId)
    if (held) before.streamActor = held.actor as Actor
  }
  if (command.type === 'restore-version') {
    const version = await persist.getFrameVersion(command.frameId, command.versionId)
    if (!version) return { answer: null }
    known.version = { html: version.html, width: version.width, height: version.height }
    before.version = { ...known.version, savedBy: version.savedBy }
  }
  let dry: DryRunCommand | undefined
  if (LIBRARY_TYPES.has(command.type)) {
    const built = libraryDry(canvasId, command as LibraryWrite, seed)
    /* refused before anything is written: as the local host refuses it */
    if (!built) libraryDryRunCommand(canvasId, command as LibraryWrite)
    if (!built) throw new ComponentError('the library command was refused')
    ;({ command, dry } = built)
  } else dry = dryRunOf(command, known)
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
  switch (command.type) {
    case 'set-approval':
      return {
        actor: actions.resolveActor({ name: command.user.name, kind: 'user' }),
        kind: 'approval',
        approval: { status: before.target!, user: command.user },
      }
    case 'agent-approval':
      return {
        actor: command.actor,
        kind: 'approval',
        approval: { status: before.target!, user: command.user, agent: command.actor },
      }
    case 'stamp-element-id':
      return {
        actor: command.typist ?? actions.resolveActor({ name: command.by, kind: 'user' }),
        kind: 'annotation',
        ...(command.typist ? { opened: true } : {}),
      }
    case 'stamp-element-ids':
      return {
        actor: actions.resolveActor({ name: before.frame?.updatedBy ?? '', kind: 'user' }),
        kind: 'annotation',
      }
    case 'write-frame':
      return { actor: command.actor, kind: 'write', ...(command.replace ? { replace: true } : {}) }
    case 'create-tokens':
      return { actor: command.actor, kind: 'annotation', tokens: 'added' }
    case 'set-tokens':
      return { actor: command.actor, kind: 'annotation', tokens: 'changed' }
    case 'set-token-themes':
      return { actor: command.actor, kind: 'annotation', tokens: 'themes' }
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
/* Refusals                                                             */
/* ------------------------------------------------------------------ */

export function missing(command: CanvasWrite): unknown {
  switch (command.type) {
    case 'edit-frame-html':
    case 'edit-element':
    case 'append-frame-html':
      return { ok: false, missing: true }
    case 'frame-meta':
      return { ok: false, error: 'canvas not found' }
    case 'agent-approval':
      return { ok: false, error: `no frame with id ${command.frameId}` }
    case 'settle-stream':
    case 'close-stream':
      return false
    case 'pull-library':
      return { update: undefined, refusal: undefined }
    default:
      return undefined
  }
}

function inlineText(refusal: Extract<DryRunRefusal, { kind: 'inline' }>, surface: 'mcp' | 'resident' | undefined) {
  if (!surface) throw new WriteRefusedError(INLINE_REFUSAL)
  return describeInlineData(refusal.found as InlineData[], surface) ?? 'Refused: inline data'
}

/** A refusal the actor answered (nothing written), as the local host answers or throws it. */
export async function refusedAnswer(canvasId: string, command: CanvasWrite, answer: DryRunAnswer): Promise<unknown> {
  if (answer.ok) return undefined
  const refusal = answer.refusal
  if (refusal.kind === 'conflict') {
    const { FrameVersionConflict } = await import('../canvasWrites.ts')
    const frame = 'frameId' in command ? store.getFrame(command.frameId) : undefined
    if (frame) throw new FrameVersionConflict(frame)
  }
  if (refusal.kind === 'component') throw new ComponentError(refusal.message)
  if (refusal.kind === 'refused') throw new WriteRefusedError(refusal.message)
  if (refusal.kind === 'themes') throw new TokenThemesError(refusal.message)
  if (refusal.kind === 'needs')
    throw new ComponentError(`no component named ${refusal.names.map((name) => `“${name}”`).join(', ')}`)
  switch (command.type) {
    case 'create-frame':
    case 'write-frame':
      return refusal.kind === 'inline' ? { ok: false, inline: inlineText(refusal, command.inline) } : undefined
    case 'edit-frame-html':
      if (refusal.kind === 'inline') return { ok: false, inline: inlineText(refusal, command.inline) }
      if (refusal.kind === 'not_found' || refusal.kind === 'supplied')
        return { ok: false, problem: { problem: refusal.kind } }
      if (refusal.kind === 'ambiguous') return { ok: false, problem: { problem: 'ambiguous', count: refusal.count } }
      return { ok: false, missing: true }
    case 'edit-element':
      return refusal.kind === 'element' ? { ok: false, element: refusal.left } : missing(command)
    case 'append-frame-html': {
      if (refusal.kind !== 'inline') return { ok: false, missing: true }
      const text = inlineText(refusal, command.inline)
      /* as the local host words a chunk that completes what earlier chunks began */
      return {
        ok: false,
        inline: refusal.completes
          ? `${text.replace('Refused, nothing was written:', 'Refused, this chunk was not written:')}\nThe size above counts what your earlier chunks sent too: the start of that block is already in the frame. Begin the frame again (start=true) and stream it without the block.`
          : text,
      }
    }
    case 'frame-meta': {
      const canvas = store.getCanvas(canvasId)!
      if (refusal.kind === 'nothing') return { ok: false, error: frameMetaError({ nothing: true }, canvas) }
      if (refusal.kind === 'unknown_page')
        return { ok: false, error: frameMetaError({ unknownPage: refusal.pageId }, canvas) }
      if (refusal.kind === 'bad_rotation') return { ok: false, error: frameMetaError({ badRotation: true }, canvas) }
      return { ok: false, error: `frame ${command.frameId} not found` }
    }
    case 'agent-approval':
      if (refusal.kind === 'streaming')
        return { ok: false, error: 'the design is still streaming — wait for it to finish before approving it' }
      return { ok: false, error: `no frame with id ${command.frameId}` }
    case 'copy-page':
      throw new PageCopyRefusedError(canvasId, refusal.kind)
    default:
      return missing(command)
  }
}

/* ------------------------------------------------------------------ */
/* Answers                                                              */
/* ------------------------------------------------------------------ */

const componentOf = (canvasId: string, id: string): ComponentDef => {
  const def = store.getComponents(canvasId).find((candidate) => candidate.id === id)
  if (!def) throw new ComponentError(`component ${id} is not in memory after its commit`)
  return def
}

/** A component's view when asked, read from memory as the feeder left it; never the write's
 *  failure. */
function viewOf(
  asked: boolean | undefined,
  canvasId: string,
  def: ComponentDef,
  extra: readonly string[] = [],
): { view?: ComponentView } {
  if (!asked) return {}
  const canvas = store.getCanvas(canvasId)
  if (!canvas) return {}
  return (
    optional(() => ({ view: { entry: catalogEntry(canvas, def), frames: touchedFrames(canvas, def, extra) } })) ?? {}
  )
}

/** The answer of a component or library command, or undefined for any other. */
export function componentsAnswer(answer: DryRunAnswer | undefined): DryRunComponentsAnswer | undefined {
  return answer?.ok && 'kind' in answer && answer.kind === 'components' ? answer : undefined
}

/** The answer of a token command, or undefined for any other. */
export function tokensAnswer(answer: DryRunAnswer | undefined): DryRunTokenAnswer | undefined {
  return answer?.ok && 'kind' in answer && answer.kind === 'tokens' ? answer : undefined
}

/** The answer of a stream command, or undefined for any other. */
function streamAnswer(answer: DryRunAnswer | undefined): DryRunStreamAnswer | undefined {
  return answer?.ok && 'kind' in answer && answer.kind === 'stream' ? answer : undefined
}

/** The answer of a frame command beyond its HTML, or undefined for any other. */
function framesAnswer(answer: DryRunAnswer | undefined): DryRunFramesAnswer | undefined {
  return answer?.ok && 'kind' in answer && answer.kind === 'frames' ? answer : undefined
}

function resultOf<T extends DryRunComponentResult['type']>(
  answer: DryRunAnswer,
  type: T,
): Extract<DryRunComponentResult, { type: T }> {
  const components = componentsAnswer(answer)
  if (components?.result.type !== type) throw new Error(`the actor answered a ${type} command with something else`)
  return components.result as Extract<DryRunComponentResult, { type: T }>
}

/** A committed command's answer as the local host answers it, read from memory as the feeder
 *  left it. */
export function answerFor(canvasId: string, command: CanvasWrite, answer: DryRunAnswer, before: Before): unknown {
  switch (command.type) {
    case 'create-frame':
      return answer.ok && 'frame' in answer ? (answer.frame ? store.getFrame(answer.frame.id) : undefined) : undefined
    case 'write-frame':
      return store.getFrame(command.frameId)
    case 'edit-element':
    case 'edit-frame-html': {
      const frame = store.getFrame(command.frameId)
      return frame ? { ok: true, frame } : { ok: false, missing: true }
    }
    case 'frame-meta': {
      const frame = store.getFrame(command.frameId)
      return frame ? { ok: true, value: frame } : { ok: false, error: `frame ${command.frameId} not found` }
    }
    case 'restack-frames':
      return command.frames.map((entry) => store.getFrame(entry.id)!)
    case 'set-approval':
      return store.getFrame(command.frameId)
    case 'agent-approval': {
      const frame = store.getFrame(command.frameId)
      return frame
        ? { ok: true, frame, status: before.target! }
        : { ok: false, error: `no frame with id ${command.frameId}` }
    }
    case 'delete-frame':
      return before.frame
    case 'stamp-element-id': {
      const frame = store.getFrame(command.frameId)
      const id = answer.ok && 'elementId' in answer ? answer.elementId : undefined
      return frame && id ? { id, frame } : undefined
    }
    case 'stamp-element-ids': {
      const stamps = framesAnswer(answer)?.stamps ?? []
      const wrote = !!framesAnswer(answer)?.wrote
      const frame = store.getFrame(command.frameId)
      return wrote && frame ? { frame, stamps } : { stamps }
    }
    case 'restore-version': {
      const frame = store.getFrame(command.frameId)
      if (!frame) return undefined
      /* what the restore replaced as the actor held it when it ran, not memory's copy before */
      const replaced = framesAnswer(answer)?.replaced
      return {
        frame,
        replaced: {
          html: replaced?.html ?? before.html ?? '',
          width: replaced?.width ?? before.frame?.width ?? frame.width,
          height: replaced?.height ?? before.frame?.height ?? frame.height,
        },
        replacedByAgent: !!before.replacedByAgent,
      }
    }
    case 'append-frame-html': {
      const frame = store.getFrame(command.frameId)
      return frame ? { ok: true, frame } : { ok: false, missing: true }
    }
    case 'settle-stream':
    case 'close-stream':
      return streamAnswer(answer)?.applied ?? false
    case 'create-tokens':
    case 'set-tokens': {
      const tokens = tokensAnswer(answer)
      return tokens && { results: (tokens.results ?? []) as TokenResult[], tokens: store.getTokens(canvasId) }
    }
    case 'set-token-themes': {
      const tokens = tokensAnswer(answer)
      return tokens && { themes: tokens.themes, tokens: store.getTokens(canvasId) }
    }
    case 'create-component': {
      const result = resultOf(answer, 'create-component')
      const component = componentOf(canvasId, result.component)
      const { from } = command
      const frame = from.kind === 'element' ? store.getFrame(from.frameId) : undefined
      return {
        component,
        inferred: result.inferred,
        changed: frame ? [frame] : [],
        ...viewOf(command.view, canvasId, component, from.kind === 'element' ? [from.frameId] : []),
      }
    }
    case 'create-components': {
      const result = resultOf(answer, 'create-components')
      const canvas = command.view ? store.getCanvas(canvasId) : undefined
      return result.entries.map((entry, at) => {
        if (!entry.ok) return entry
        const component = componentOf(canvasId, entry.component)
        if (!canvas) return { ok: true, component, inferred: entry.inferred }
        const notes = optional(() => componentReuseNotes(canvas, component, command.entries[at]?.autoProps)) ?? []
        return {
          ok: true,
          component,
          inferred: entry.inferred,
          notes,
          view: { entry: catalogEntry(canvas, component), frames: touchedFrames(canvas, component) },
        }
      })
    }
    case 'update-component':
    case 'restore-component-version': {
      const result = resultOf(answer, 'update-component')
      const component = componentOf(canvasId, result.component)
      return {
        component,
        impact: result.impact,
        ...(result.propagation ? { propagation: result.propagation } : {}),
        ...viewOf(command.view, canvasId, component),
      }
    }
    case 'delete-component': {
      const result = resultOf(answer, 'delete-component')
      return {
        deleted: result.deleted,
        component_id: result.component,
        instances_kept: result.instancesKept,
        frames: result.frames,
      }
    }
    case 'restore-component': {
      const result = resultOf(answer, 'restore-component')
      const component = componentOf(canvasId, result.component)
      return { component, main: result.main, ...viewOf(command.view, canvasId, component) }
    }
    case 'insert-instance': {
      const result = resultOf(answer, 'insert-instance')
      return { frame: store.getFrame(result.frameId)!, instanceId: result.instanceId }
    }
    case 'change-instances': {
      const result = resultOf(answer, 'change-instances')
      const frame = store.getFrame(result.frameId)!
      return {
        frame,
        missing: result.missing,
        ...(result.detached === undefined ? {} : { detached: result.detached }),
        instances: command.view ? optional(() => instancesIn(frame)) : undefined,
      }
    }
    case 'import-component': {
      const component = componentOf(canvasId, resultOf(answer, 'import-component').component)
      return { component, ...viewOf(command.view, canvasId, component) }
    }
    case 'sync-component': {
      const result = resultOf(answer, 'sync-component')
      const component = componentOf(canvasId, result.component)
      return { component, updated: result.updated, ...viewOf(command.view, canvasId, component) }
    }
    case 'sync-library-updates': {
      const result = resultOf(answer, 'sync-library-updates')
      const updated = result.updated.map((id) => componentOf(canvasId, id))
      if (!command.view) return { waiting: result.waiting, updated }
      const canvas = store.getCanvas(canvasId)
      const frames =
        canvas &&
        optional(() => {
          const touched = new Map<string, Frame>()
          for (const def of updated) for (const frame of touchedFrames(canvas, def)) touched.set(frame.id, frame)
          return [...touched.values()]
        })
      return { waiting: result.waiting, updated, ...(frames ? { frames } : {}) }
    }
    case 'pull-library': {
      const result = resultOf(answer, 'pull-library')
      const canvas = store.getCanvas(canvasId)
      const update: LibraryConsumerUpdate | undefined =
        result.updated.length && canvas
          ? {
              canvas_id: canvas.id,
              canvas_name: canvas.name,
              updated: result.updated,
              frames_changed: result.framesChanged,
              approvals_withdrawn: result.approvalsWithdrawn,
            }
          : undefined
      return { update, refusal: result.refusal }
    }
    case 'carry-library-tokens': {
      const result = resultOf(answer, 'carry-library-tokens')
      return result.created.map((name): TokenResult => ({ name, result: 'created' }))
    }
    case 'copy-page':
      return pageCopyAnswer(canvasId, before.pageCopy)
    default:
      return undefined
  }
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
): Promise<{ answer: unknown } | undefined> {
  switch (command.type) {
    case 'propagate-frame':
      return {
        answer: await rerenderInMemory(canvasId, command.frameId, command.componentIds, command.actor, command.turn),
      }
    case 'detach-frame':
      return { answer: await detachOnActor(canvasId, command.frameId, command.componentIds, command.actor, send) }
    case 'detach-instances': {
      /* reads memory and queues the turns, writing nothing itself */
      const queued = detachAllInstances(canvasId, command.component, command.actor)
      if (!command.frames) return { answer: { ...queued, touched: undefined } }
      const ids = new Set(queued.frameIds)
      return {
        answer: { ...queued, touched: (store.getCanvas(canvasId)?.frames ?? []).filter((frame) => ids.has(frame.id)) },
      }
    }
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
