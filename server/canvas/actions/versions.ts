import { nanoid } from 'nanoid'
import { store } from '../store.ts'
import { agentKeyOf } from '../../../shared/agentIdentity.ts'
import type { FrameMap } from '../../../shared/frameMap.ts'
import type { Actor, Frame } from '../../../shared/types.ts'
import { frameMapOf, standingMap } from '../frames/frameMaps.ts'
import { stored, setKey, dropKey } from './effects.ts'

/** The page may load while the server fetches the previous HTML. Use the actor's pre-edit snapshot. */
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

export function priorStateWithout(f: Frame): PriorState {
  const { id, canvasId, width, height, updatedAt, updatedBy } = f
  return { id, canvasId, html: '', width, height, updatedAt, updatedBy }
}

interface Burst {
  actor: Actor
  /** when this actor last wrote the frame's HTML */
  lastAt: number
  /** when this frame last filed a version (since boot), if it has */
  filedAt?: number
}

const bursts = new Map<string, Burst>()
const BURST_IDLE_MS = 2 * 60_000
/* Keep incremental agent edits undoable even when the agent never pauses long enough to end a burst. */
export const AGENT_VERSION_MS = 30_000

/** Use `continue` for later stream chunks so the agent tweak timer cannot split a long stream. */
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

export function noteHtmlChange(prior: PriorState, actor: Actor, change: HtmlChange) {
  const changeSet = planHtmlChange(prior, actor, change)
  changeSet.publish()
  if (changeSet.version) stored.saveFrameVersion(changeSet.version, prior.map, prior.standing)
}

/**
 * A new burst snapshots the previous design only when prior HTML is available and nonempty.
 * Writers that persist the version in their own transaction must wait for commit before publishing the burst.
 */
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

/** Attribution is in memory. Until the first write after a restart, avoid crediting a reaction to the wrong agent. */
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

/** Tests can clear attribution as well as end the current bursts. */
export function endBursts() {
  bursts.clear()
}
