import { nanoid } from 'nanoid'
import { store } from '../store.ts'
import { agentKeyOf } from '../../../shared/agentIdentity.ts'
import type { FrameMap } from '../../../shared/frameMap.ts'
import type { Actor, Frame } from '../../../shared/types.ts'
import { frameMapOf, standingMap } from '../frames/frameMaps.ts'
import { stored, setKey, dropKey } from './effects.ts'

/** canvas-actors: the version of a frame a browser's edit changed whose HTML was not in memory
 *  when the feeder read what the edit replaced, and was by the time it filed the edit (its page
 *  read in meanwhile, server/canvas/actor/actorHost.ts `replacedOf`): the frame as it was, under the edit's
 *  author. */
export function fileReplacedVersion(
  frameId: string,
  replaced: { html: string; width: number; height: number; updatedAt: number; updatedBy: string },
  actor: Actor,
) {
  const frame = store.getFrame(frameId)
  if (!frame) return
  const { html, width, height, updatedAt, updatedBy } = replaced
  noteHtmlChange({ id: frameId, canvasId: frame.canvasId, html, width, height, updatedAt, updatedBy }, actor, 'replace')
}

/** What a write replaced, for a frame whose HTML is not in memory. */
export function priorStateWithout(f: Frame): PriorState {
  const { id, canvasId, width, height, updatedAt, updatedBy } = f
  return { id, canvasId, html: '', width, height, updatedAt, updatedBy }
}

/* ------------------------------------------------------------------ */
/* Design history: a frame's HTML history is kept per BURST of edits,  */
/* not per write — a stream's chunks, an agent's tweak right after its  */
/* redesign, a human typing in the Inspector are each one burst. What  */
/* gets snapshotted is the state a burst starts from (where the burst  */
/* before it ended), so an agent's one-shot replace or stream can never */
/* leave itself as the only copy of a design. A full replace always    */
/* opens a burst; a small tweak joins the open one when the same actor */
/* made it within BURST_IDLE_MS. An agent's tweak opens one anyway once */
/* AGENT_VERSION_MS have passed since this frame last filed a version,  */
/* so every edit an agent makes minutes apart can be restored away.    */
/* ------------------------------------------------------------------ */

interface Burst {
  actor: Actor
  /** when this actor last wrote the frame's HTML */
  lastAt: number
  /** when this frame last filed a version (since boot), if it has */
  filedAt?: number
}

const bursts = new Map<string, Burst>() // frameId -> the burst open on it
const BURST_IDLE_MS = 2 * 60_000
/** An agent's tweak files the state it replaced when no version of the frame was filed this
 *  recently. Short enough that edits an agent makes a step at a time stay undoable, long
 *  enough that a run of quick fixes is one version. */
export const AGENT_VERSION_MS = 30_000

/** What an HTML write is to the design history: `replace` always opens a burst and files the
 *  state it replaced; `tweak` (a small edit) joins the same actor's open burst, except that an
 *  agent's files once AGENT_VERSION_MS have passed since the frame last filed; `continue` (a
 *  stream's later chunks and its settling, a component re-rendered into the frame) joins the
 *  open burst by the people's rule alone. */
type HtmlChange = 'replace' | 'tweak' | 'continue'

type PriorState = Pick<Frame, 'id' | 'canvasId' | 'html' | 'width' | 'height' | 'updatedAt' | 'updatedBy'> & {
  /** how the frame lined up with what was stored for it, so the version is stored as cheaply */
  map?: FrameMap
  /** the map is of this very HTML: the version is its source */
  standing?: boolean
}

/** The store mutates frames in place, so what a write replaces has to be
 *  captured before the write. */
export function priorState(f: Frame): PriorState {
  const { id, canvasId, html, width, height, updatedAt, updatedBy } = f
  const standing = !!standingMap(f)
  return { id, canvasId, html, width, height, updatedAt, updatedBy, map: frameMapOf(f), standing }
}

/** Record that `actor` has just replaced the frame's HTML (`change` says how, `HtmlChange`).
 *  A write that does not join the open burst starts a new one and files the state it
 *  replaced as a version. */
export function noteHtmlChange(prior: PriorState, actor: Actor, change: HtmlChange) {
  const changeSet = planHtmlChange(prior, actor, change)
  changeSet.publish()
  if (changeSet.version) stored.saveFrameVersion(changeSet.version, prior.map, prior.standing)
}

/** A durable writer files the version on its own transaction. Only advance
 * the live burst once the database has acknowledged the new frame. */
export function planHtmlChange(prior: PriorState, actor: Actor, change: HtmlChange) {
  const open = bursts.get(prior.id)
  const now = Date.now()
  const sameBurst =
    change !== 'replace' &&
    open !== undefined &&
    agentKeyOf(open.actor) === agentKeyOf(actor) &&
    open.actor.kind === actor.kind &&
    now - open.lastAt < BURST_IDLE_MS
  const agentStep =
    change === 'tweak' &&
    actor.kind === 'agent' &&
    (open?.filedAt === undefined || now - open.filedAt >= AGENT_VERSION_MS)
  const joins = sameBurst && !agentStep
  const files = !joins && !!prior.html
  const publish = () => setKey(bursts, prior.id, { actor, lastAt: now, filedAt: files ? now : open?.filedAt })
  if (!files) return { publish, version: undefined }
  /* the open burst wrote this state; without one (first write since boot)
     the frame's own stamp is the best attribution there is, even though a
     move or rename since may have refreshed it */
  return {
    publish,
    version: {
      id: nanoid(10),
      frameId: prior.id,
      canvasId: prior.canvasId,
      html: prior.html,
      width: prior.width,
      height: prior.height,
      savedAt: open?.lastAt ?? prior.updatedAt,
      savedBy: open?.actor.name ?? prior.updatedBy,
      savedByKind: open?.actor.kind,
      htmlBytes: prior.html.length,
    },
  }
}

/** True when an AI agent, not a person, last wrote this frame's HTML —
 *  within `withinMs` of now when one is given. The bursts above are the only
 *  record of who wrote what and live in memory alone, so after a restart (and
 *  for a frame nothing has written since) this answers false: a reaction is
 *  left unsent rather than attributed to an agent that may not have made it. */
export function agentWroteFrame(frameId: string, withinMs?: number): boolean {
  const open = bursts.get(frameId)
  if (!open || open.actor.kind !== 'agent') return false
  return withinMs === undefined || Date.now() - open.lastAt <= withinMs
}

export function startFrameHistory(frame: Frame, actor: Actor) {
  setKey(bursts, frame.id, { actor, lastAt: frame.createdAt })
}

export function forgetFrameHistory(frameId: string) {
  dropKey(bursts, frameId)
}

/** For tests only (POST /test/drop-idle): ends every burst, as BURST_IDLE_MS without an edit does. */
export function endBursts() {
  bursts.clear()
}
