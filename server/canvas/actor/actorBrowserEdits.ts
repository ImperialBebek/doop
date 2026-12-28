import { createHash } from 'node:crypto'
import { propertyRequest } from '../../../shared/componentPropertyCommand.ts'
import { appendFrameVersion, getFrameVersion } from '../../db/persist.ts'
import { queueVersionWrite } from '../../db/writes/versionQueue.ts'
import { actors } from './actorClient.ts'
import { ACTOR_EDIT_FIELDS, onlyFields } from '../../../shared/actorEdits.ts'
import type { Actor, Frame } from '../../../shared/types.ts'
import type {
  ActorEditPatch,
  BrowserEditRequest,
  BrowserEditResult,
  CommittedWrite,
  DryRunSettings,
  EditedFrame,
} from '../../../actors/actor.ts'
import { browserEditSettingsFor } from './actorDryRun.ts'
import { browserCommit, deliver, recover } from './actorHost.ts'
import { appliedRevision } from './actorWriters.ts'
import { isActorCanvas } from './actorFrames.ts'
import { lastCommit } from '../../db/writes/commitQueue.ts'
import { keep, mustHold, restOn, stand } from '../../db/writes/journal.ts'
import { store } from '../store.ts'

/**
 * canvas-actors, a canvas kept in an actor: the browser edits the actor ran as commands
 * itself (.context/plans/actor-owns-writes.md, step 5b), on the server's side.
 *
 * `deliverBrowserCommit` is the one place a browser's commit becomes the feeder's `Commit`, and
 * hands it to `deliver` (server/canvas/actor/actorHost.ts: in revision order, exactly once) at once. The event
 * carries each frame's fields and no document: the feeder reads a document only where the HTML
 * changed and the frame's HTML is in memory. A frame whose HTML is not in memory has its version
 * filed with the edit, from the actor's bounded table of what the edit replaced, read in the lane
 * as the commit is applied (`replacedOf`, a short bound; one no longer kept, or not read in
 * time, files no version, logged in one line).
 *
 * `editThroughActor` is the app API's half of an idempotent browser edit: one the browser sent to
 * the actor and saw no answer for comes through the app API under the same request id, and is
 * handed to the actor under it (`CanvasActor.browserEdit`). One the actor committed already is
 * answered as committed, not run again: no second write, no 409 for one's own edit, no second
 * version or activity line. It has `throughLimits.ms` (10 s) in all; past that it gives up
 * (`ActorUnavailableError`, a 503 with `Retry-After`), and the browser's retry under the same id
 * is answered as committed if the actor kept it meanwhile.
 */

/** A browser's committed write, to the feeder. `answered`: the frame as the actor answered the
 *  edit (the through path), whose document then needs no read. Resolves once it is in memory,
 *  with the version of a frame whose HTML was not in memory filed with it (server/canvas/actor/actorHost.ts
 *  `replacedOf`). */
export function deliverBrowserCommit(canvasId: string, event: CommittedWrite, answered?: EditedFrame): Promise<void> {
  if (event.source.kind !== 'browser') return Promise.resolve()
  const delivered = deliver(canvasId, browserCommit(event, answered))
  if (!event.source.property) return delivered
  return delivered.then(async () => {
    for (const entry of event.frames) {
      const frame = store.getFrame(entry.id)
      if (frame?.canvasId === canvasId) await filePropertyVersion(frame)
    }
  })
}

/** What `editThroughActor` came to: the frame as filed, a conflict with the frame as it stands
 *  (whole, or left out when the actor could not read it back: never a frame without its HTML,
 *  as the socket's conflict leaves it out), or nothing for the app API's own path to run (not
 *  an actor canvas, refused for anything but a conflict, or fields the actor does not take). */
export type ThroughActor = { frame: Frame } | { conflict: (EditedFrame & { html: string }) | undefined } | undefined

/** A writer as an edit sent to the actor names them. */
const attributionOf = ({ name, kind, color, clientId, tab }: Actor): BrowserEditRequest['by'] => ({
  name,
  kind,
  color,
  ...(clientId ? { clientId } : {}),
  ...(tab ? { tab } : {}),
})

/** The actor did not answer a browser's edit through the app API in time: the browser tries
 *  again later under the same request id (a 503 with `Retry-After`). */
export class ActorUnavailableError extends Error {
  constructor(canvasId: string) {
    super(`canvas ${canvasId}'s actor did not take the edit in time`)
    this.name = 'ActorUnavailableError'
  }
}

/** How long the app API waits in all for an edit handed to the actor (two tries), and how soon
 *  it asks the browser to come back. */
export const throughLimits = { ms: 10_000 }
export const RETRY_AFTER_S = 5

/** A browser's edit that came through the app API under the request id it was sent to the actor
 *  with: handed to the actor under that id, filed through the feeder, and answered as memory
 *  then holds the frame. Rejects with `ActorUnavailableError` past `throughLimits.ms`. */
export async function editThroughActor(
  canvasId: string,
  frameId: string,
  body: Record<string, unknown>,
  requestId: string,
  by: Actor,
): Promise<ThroughActor> {
  const canvas = store.getCanvas(canvasId)
  if (!isActorCanvas(canvasId) || !canvas) return undefined
  const { actor: _actor, expectedUpdatedAt, requestId: _requestId, ...patch } = body
  if (!onlyFields(patch, ACTOR_EDIT_FIELDS)) return undefined
  const ifUpdatedAt = typeof expectedUpdatedAt === 'number' ? expectedUpdatedAt : undefined
  const request: BrowserEditRequest = {
    frameId,
    patch: patch as ActorEditPatch,
    requestId,
    by: attributionOf(by),
    ...(ifUpdatedAt === undefined ? {} : { ifUpdatedAt }),
  }
  /* as every write that an actor takes (`runAwaited`, server/canvas/actor/actorHost.ts): after what others have on their way on the
     canvas, never on top of what is then refused. From the check on, nothing waits until the edit is sent. */
  restOn(canvasId)
  await lastCommit(canvasId)
  mustHold()
  stand()
  const settings = browserEditSettingsFor(canvas)
  const deadline = Date.now() + throughLimits.ms
  const result = await within(deadline, canvasId, (left) => browserEditOf(canvasId, request, settings, left))
  const { reply, event } = result
  if (reply.type === 'error') {
    if (reply.code !== 'conflict') return undefined
    const { frame } = reply
    return { conflict: frame?.html === undefined ? undefined : { ...frame, html: frame.html } }
  }
  /* a repeat already in memory (its event came on the socket): nothing to read or file */
  const applied = appliedRevision(canvasId)
  if (event && !(reply.repeated && applied !== undefined && applied >= event.revision)) {
    /* a repeat's frame is as it stands now, not as the edit left it: its document is read */
    const answered = reply.repeated ? undefined : reply.frame
    await within(deadline, canvasId, () => deliverBrowserCommit(canvasId, event, answered))
  }
  const frame = store.getFrame(frameId)
  return frame ? { frame } : undefined
}

/** How the actor is reached: the generated client, or a test's stand-in. */
export type BrowserEditActor = {
  browserEdit(request: BrowserEditRequest, settings: DryRunSettings): Promise<BrowserEditResult>
}
let actorFor: (canvasId: string) => BrowserEditActor = (canvasId) => actors.CanvasActor.get(canvasId)

/** For tests: the actor browser edits go to. */
export function setBrowserEditActor(get: (canvasId: string) => BrowserEditActor) {
  actorFor = get
}

/** `work`, given what is left of the deadline, or `ActorUnavailableError` once it passes. */
async function within<T>(deadline: number, canvasId: string, work: (left: number) => Promise<T>): Promise<T> {
  const left = deadline - Date.now()
  if (left <= 0) throw new ActorUnavailableError(canvasId)
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ActorUnavailableError(canvasId)), left)
    timer.unref?.()
  })
  return Promise.race([work(left), timeout]).finally(() => clearTimeout(timer))
}

/** The edit handed to the actor, tried once more under the same id when the first try fails on
 *  the way (the actor keeps a committed edit by its id, so a repeat is never run twice). */
async function browserEditOf(
  canvasId: string,
  request: BrowserEditRequest,
  settings: DryRunSettings,
  left: number,
): Promise<BrowserEditResult> {
  const until = Date.now() + left
  try {
    return await within(Date.now() + left / 2, canvasId, () => actorFor(canvasId).browserEdit(request, settings))
  } catch {
    return within(until, canvasId, () => actorFor(canvasId).browserEdit(request, settings))
  }
}

/** A property commit keeps its predecessor on the actor until Postgres
 * confirms it. Use the same queue as deletes and other history writes.
 * A crash between insertion and acknowledgement reuses the same row ID. */
async function filePropertyVersion(frame: Frame, timeout = throughLimits.ms) {
  const { id: frameId, canvasId } = frame
  const actor = actors.CanvasActor.get(canvasId)
  let filed = false
  await queueVersionWrite(frameId, canvasId, async () => {
    if (store.getFrame(frameId) !== frame || !isActorCanvas(canvasId)) return
    const deadline = Date.now() + timeout
    const pending = await within(deadline, canvasId, () => actor.pendingPropertyVersion(frameId))
    if (!pending || pending.frameId !== frameId || store.getFrame(frameId) !== frame || !isActorCanvas(canvasId)) return
    const { requestId, html, width, height, updatedAt, updatedBy } = pending
    const id = createHash('sha256')
      .update(JSON.stringify([canvasId, frameId, requestId]))
      .digest('hex')
    if (!(await getFrameVersion(frameId, id))) {
      await appendFrameVersion({
        id,
        canvasId,
        frameId,
        width,
        height,
        html,
        htmlBytes: html.length,
        savedAt: updatedAt,
        savedBy: updatedBy,
      })
    }
    await within(deadline, canvasId, () => actor.acknowledgePropertyVersion(frameId, requestId))
    filed = true
  })
  return filed
}

/** A cold open can already hold the actor revision, so its event need
 * never run through the feeder. Recover on the first history read too. */
export async function recoverPropertyVersion(frame: Frame) {
  // Turning the editor off stops new commands. A previous commit can
  // still own a version that the server has not acknowledged.
  if (!isActorCanvas(frame.canvasId)) return
  // Saved history is still readable during an outage. The actor keeps
  // any unacknowledged version for the next read or write to pick up.
  try {
    await filePropertyVersion(frame, Math.min(1000, throughLimits.ms))
  } catch (error) {
    console.warn('Property history recovery deferred for frame', frame.id, error)
  }
}

/** Only the authenticated app can supply the principal. The actor checks
 * the command and its request ID again against its own current source. */
export async function editPropertyThroughActor(frame: Frame, input: unknown, actor: Actor, principal: string) {
  const { canvasId, id: frameId } = frame
  const request = propertyRequest('actor', canvasId, principal, input)
  if (request.kind !== 'request') return request
  if (request.frameId !== frameId) return { kind: 'conflict' } as const
  const by = attributionOf(actor)
  const target = actors.CanvasActor.get(canvasId)
  const deadline = Date.now() + throughLimits.ms
  const send = () =>
    within(deadline, canvasId, () => target.propertyEdit(frameId, principal, input as Record<string, unknown>, by))
  try {
    let answer = await send()
    if (answer.kind === 'pending' && (await within(deadline, canvasId, () => filePropertyVersion(frame)))) {
      if (store.getFrame(frameId) !== frame || !isActorCanvas(canvasId)) return { kind: 'conflict' } as const
      answer = await send()
    }
    if (answer.kind !== 'committed' && answer.kind !== 'repeated') return answer
    /* the actor has the edit: so whoever asked is told, whatever others lose */
    keep()
    const { event, kind, version, changed } = answer
    if (event) await within(deadline, canvasId, () => deliverBrowserCommit(canvasId, event))
    // A cold read can file and acknowledge the version before a retry.
    // In that case there is no retained event to replay.
    if (frame.updatedAt < version) await within(deadline, canvasId, () => recover(canvasId))
    return { kind, version, changed, reference: answer.reference }
  } catch (error) {
    if (error instanceof ActorUnavailableError) return { kind: 'pending' } as const
    throw error
  }
}
