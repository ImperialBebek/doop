import { isDeepStrictEqual } from 'node:util'
import { env } from '../../env.ts'
import * as propagation from '../frames/propagation.ts'
import { afterCommit, atCommit } from '../../db/writes/journal.ts'
import { prepareFrameHtml, referencesComponent } from '../components/components.ts'
import { isDeleted, type ComponentDef } from '../../../shared/components.ts'
import { store } from '../store.ts'
import * as persist from '../../db/persist.ts'
import { canvasSupplies } from '../frames/canvasFaces.ts'
import { warmHostedIcons } from '../../assets/iconProxy.ts'
import { finishRender, type FinishedRender } from '../frames/propagationRender.ts'
import { WORKER_THRESHOLD } from '../frames/frameThread.ts'
import { renderOffThread } from '../frames/propagationThread.ts'
import { refreshResident } from '../frames/compactResident.ts'
import { frameAsItStands, htmlKey, htmlLoaded, loadedHtmlLength } from '../frames/frameHtml.ts'
import { frameMapOf, keepFrameMap, mapAtHand, standingMap } from '../frames/frameMaps.ts'
import { unpackMap } from '../../../shared/frameMap.ts'
import type { Actor, Frame } from '../../../shared/types.ts'
import { broadcast, setKey, logActivity, touch } from './effects.ts'
import { priorState, noteHtmlChange } from './versions.ts'
import { isFrameMidStream } from './playback.ts'
import { broadcastComponent } from './componentEvents.ts'

type PropagationReport = propagation.DrainReport

/** Propagation an operation still open has asked for: it enters the queue at the commit. */
const propagationAsked = new Map<string, true>()

/** Is this component waiting to be carried to frames of the canvas: in the queue, or asked
 *  for by the operation in progress and queued when it commits? */
export function propagationPending(canvasId: string, componentId: string): boolean {
  return propagationAsked.has(`${canvasId}:${componentId}`) || propagation.isPending(canvasId, 'propagate', componentId)
}

/** A frame write that changed a main. Every other frame using it that is in memory is
 *  rendered again in the background (server/canvas/frames/propagation.ts); one that is not is rendered
 *  from the component when its page is read. With DOOP_DEFER_COMPONENT_PROPAGATION the
 *  frames in memory catch up on their own next write, or the next read of their page. */
export function propagateFromFrameWrite(
  canvasId: string,
  changed: ComponentDef[],
  actor: Actor,
  originFrameId: string,
) {
  if (env.DOOP_DEFER_COMPONENT_PROPAGATION) {
    for (const def of changed) broadcastComponent(canvasId, def, actor)
    return
  }
  queuePropagation(canvasId, changed, actor, originFrameId)
}

/** A main changed: tell the room now, and queue the frames in memory to be rendered again,
 *  one per tick. Returns at once;
 *  nothing is read or rewritten here. `originFrameId` is the frame whose write this came
 *  from, which already has the change. */
export function queuePropagation(canvasId: string, changed: ComponentDef[], actor: Actor, originFrameId?: string) {
  for (const def of changed) broadcastComponent(canvasId, def, actor)
  /* nothing follows a deleted component: its instances keep the markup they have */
  const followed = changed.filter((def) => !isDeleted(def)).map((def) => def.id)
  const canvas = store.getCanvas(canvasId)
  const whole = propagationScope() === 'all'
  const others = canvas?.frames.some((frame) => frame.id !== originFrameId && (whole || htmlLoaded(frame))) ?? false
  const asked = others ? followed.map((id) => `${canvasId}:${id}`) : []
  for (const key of asked) setKey(propagationAsked, key, true)
  /* queued with the commit: a refused write has asked for nothing */
  afterCommit(() => {
    for (const key of asked) propagationAsked.delete(key)
    propagation.enqueue('propagate', canvasId, followed, actor, { exceptFrameId: originFrameId })
  })
}

/** Which frames follow a changed main through the queue: the ones in memory, since a frame
 *  at rest holds references and is rendered from its components when read
 *  (server/canvas/frames/frameRest.ts), in a row or on an actor alike. */
function propagationScope(): 'all' | 'loaded' {
  return 'loaded'
}

/** The map of a frame that holds its HTML, when it is of that HTML and not of an earlier one. One whose own HTML is
 *  not in memory is taken for an earlier one's: writing it out only to compare is more than the map saves. */
function describingMap(frame: Frame) {
  const map = mapAtHand(frame) ? frameMapOf(frame) : undefined
  return map?.view === frame.html ? map : undefined
}

/** Does the frame show this component, or hold its main? */
function holdsComponent(frame: Frame, id: string): boolean {
  const map = standingMap(frame)
  if (!map) return referencesComponent(frame.html, id)
  return map.defs.some((def) => def.id === id) || referencesComponent(map.source, id)
}

/** One frame's turn in the queue. Where what the frame stores is unchanged (its instances are
 *  references, and the component is what moved) it is rendered again in memory and the room
 *  shown the new rendering: no row, no version, and `updatedAt` stays, so a save in flight
 *  is not refused for it. Otherwise (an instance stored written out, a main built from
 *  what changed, compact storage switched off) it is an ordinary
 *  write: history is filed and the room sees frame:updated. Sign-off stands either way,
 *  since the frame itself was not edited. A frame mid-stream catches up when its stream ends. */
export async function propagateIntoFrame(
  canvasId: string,
  frameId: string,
  componentIds: string[],
  actor: Actor,
  turn?: propagation.FrameTurn,
): Promise<propagation.FrameOutcome> {
  turn?.signal.throwIfAborted()
  const canvas = store.getCanvas(canvasId)
  const frame = store.getFrame(frameId)
  if (!canvas || !frame || frame.canvasId !== canvasId) return {}
  /* left memory since it was queued: rendered from its components when its page is next read */
  if (!htmlLoaded(frame)) return {}
  /* a one-shot reveal is only playback of what is already stored, so it updates like any frame */
  const followed = componentIds.filter((id) => !isDeleted(canvas.components?.find((def) => def.id === id)))
  if (isFrameMidStream(frame.id)) return {}
  const refresh = refreshResident(frame, followed, canvas.components ?? [])
  if (refresh === 'unchanged') return {}
  if (refresh) {
    const rendered = store.rerenderFrame(frame.id, refresh)
    if (!rendered) return {}
    broadcast(canvasId, { type: 'frame:updated', frame: rendered, actor, rerender: true })
    return { touched: { id: rendered.id, name: rendered.name, approvalLost: false } }
  }
  if (!followed.some((id) => holdsComponent(frame, id))) return {}
  const stamp = frame.updatedAt
  let result: FinishedRender | undefined
  if (
    loadedHtmlLength(frame) >= WORKER_THRESHOLD ||
    canvas.components?.some((def) => def.template.length >= WORKER_THRESHOLD && followed.includes(def.id))
  ) {
    const defs = [...(canvas.components ?? [])]
    const version = htmlKey(frame)
    const standing = standingMap(frame)
    const held = standing ?? describingMap(frame)
    const input = {
      canvasId,
      frameId,
      html: standing ? undefined : frame.html,
      held: held && { source: held.source, exact: held.exact, length: loadedHtmlLength(frame), defs: held.defs },
      by: actor.name,
      defs,
      /* Token edits mutate live objects. Keep the same values the worker will see for the commit check. */
      supplies: structuredClone(canvasSupplies(canvas)),
    }
    const output = await renderOffThread(input, turn)
    turn?.signal.throwIfAborted()
    /* Definitions are replaced in place in the array. A rerender can change the HTML
       without changing updatedAt. Check both before changing the live store. */
    if (store.canvasIfLoaded(canvasId) !== canvas || !htmlLoaded(frame)) return {}
    if (store.getFrame(frameId) !== frame) return { requeue: true }
    if (isFrameMidStream(frameId)) return { defer: true }
    const current = canvas.components ?? []
    if (
      frame.updatedAt !== stamp ||
      htmlKey(frame) !== version ||
      current.length !== defs.length ||
      defs.some((def, i) => def !== current[i]) ||
      !isDeepStrictEqual(input.supplies, canvasSupplies(canvas))
    ) {
      return { requeue: true }
    }
    if (output) {
      for (const def of output.saved) store.saveComponent(canvasId, def)
      if (output.changed.length) queuePropagation(canvasId, output.changed, actor)
      const { map } = output
      result =
        map && output.result.kind !== 'unchanged'
          ? { ...output.result, map: unpackMap(map.source, output.result.html, map.packed, canvas.components ?? []) }
          : output.result
    }
  }
  if (!result) {
    const priorHtml = frame.html
    const prepared = prepareFrameHtml(canvas, frameId, priorHtml, actor.name, priorHtml)
    if (prepared.changed.length) queuePropagation(canvasId, prepared.changed, actor)
    result = finishRender(prepared.html, priorHtml, canvas.components ?? [], canvasSupplies(canvas))
  }
  const latest = store.getFrame(frameId)
  if (!latest) return {}
  if (latest.updatedAt !== stamp) return { requeue: true }
  if (result.icons) warmHostedIcons(result.icons)
  if (result.kind === 'unchanged') return {}
  const { html } = result
  if (result.kind === 'rerender') {
    const rendered = store.rerenderFrame(latest.id, html)
    if (!rendered) return {}
    keepFrameMap(rendered, result.map)
    /* no row is written, so the write's own asset bookkeeping does not run: the images the
       frame shows are what agents are told it holds */
    atCommit(() => {
      const shown = frameAsItStands(rendered)
      return () => persist.refreshAssetRefs(shown)
    })
    broadcast(canvasId, { type: 'frame:updated', frame: rendered, actor, rerender: true })
    return { touched: { id: rendered.id, name: rendered.name, approvalLost: false } }
  }
  const prior = priorState(latest)
  /* a component it uses changed, not the frame: sign-off stands (decided 2026-11-12) */
  const updated = store.updateFrame(latest.id, { html }, actor.name, { annotation: true })
  if (!updated) return {}
  keepFrameMap(updated, result.map)
  noteHtmlChange(prior, actor, 'continue')
  broadcast(canvasId, { type: 'frame:updated', frame: updated, actor })
  return { touched: { id: updated.id, name: updated.name, approvalLost: false } }
}

function propagationDrained(canvasId: string, report: PropagationReport, actor: Actor) {
  if (!report.frames.length) return
  const names = report.components.flatMap((id) => {
    const def = store.getComponents(canvasId).find((candidate) => candidate.id === id)
    return def ? [`“${def.name}”`] : []
  })
  const lost = report.frames.filter((frame) => frame.approvalLost).length
  const count = report.frames.length
  logActivity(
    canvasId,
    actor,
    `updated ${names.join(', ')} in ${count} frame${count === 1 ? '' : 's'}${
      lost ? `; ${lost} approved frame${lost === 1 ? '' : 's'} now need${lost === 1 ? 's' : ''} review` : ''
    }`,
  )
  touch(canvasId, actor)
}

propagation.registerFrameTask('propagate', {
  scope: propagationScope,
  frame: propagateIntoFrame,
  drained: propagationDrained,
})
