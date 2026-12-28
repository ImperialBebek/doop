import { nanoid } from 'nanoid'
import {
  fail,
  propagationOf,
  requireComponent,
  type CommandIds,
  type ComponentCommandStore,
  type CreateFromElement,
  type CreateFromHtml,
  type CreateResult,
  type RestoreResult,
  type UpdateInput,
  type UpdateResult,
} from '../../../shared/componentCommands.ts'
import { findComponent, type ComponentDef } from '../../../shared/components.ts'
import { refusesUnclosed } from '../../../shared/frameCommands.ts'
import type { Actor, Frame } from '../../../shared/types.ts'
import { updateFrame } from '../actions/frames.ts'
import { memoryStreams } from '../actions/playback.ts'
import {
  createComponentFromElement,
  createComponentFromHtml,
  restoreComponent,
  restoreComponentVersion,
  updateComponent,
} from '../components/componentActions.ts'
import { componentStoreFor } from '../components/componentCommandStore.ts'
import { newComponentId } from '../components/components.ts'
import { usageOf } from '../components/componentUsage.ts'
import { answered } from './frameChange/answers.ts'
import { changeFrames, type Basis } from './frameChange/change.ts'
import type { ComponentInput, Effect } from './frameChange/changeComponent.ts'
import { onlyInPlace } from './frameChange/place.ts'
import { laneOf } from './frameChange/run.ts'
import { isLarge } from './frameChange/size.ts'
import { frameMeta } from './frameHtml.ts'
import { frameSnapshots } from './frameSnapshot.ts'
import { atomic } from '../../db/writes/journal.ts'
import { store } from '../store.ts'
import { holdsMain } from './storedText.ts'

/**
 * Components made, changed and brought back. On this thread where the main and its frame are small
 * (server/canvas/components/componentActions.ts), and by the same rules on a worker where they are large
 * (server/canvas/frames/frameChange/changeComponent.ts), which answers what the command did for `replay` to do here.
 */

export function createFromHtmlWithWorker(
  canvasId: string,
  markup: CreateFromHtml,
  actor: Actor,
  ids: CommandIds,
): CreateResult | Promise<CreateResult> {
  const here = () => createComponentFromHtml(canvasId, markup, actor, ids)
  if (!isWork(canvasId, undefined, [markup.html, markup.css ?? ''])) return here()
  const change = changeOf({ canvasId, actor, ids })
  return changeFrames<'componentFromHtml', CreateResult>({
    ...change.shared,
    job: 'componentFromHtml',
    input: (basis) => ({ ...change.input(basis), markup }),
    complete: ({ needs }, input) => needs && answered(input, needs),
    commit: ({ changed }) => {
      const { component, answer } = change.replay(changed)
      return { component, ...answer }
    },
    gone: here,
  })
}

export function createFromElementWithWorker(
  canvasId: string,
  element: CreateFromElement,
  actor: Actor,
  ids: CommandIds,
): CreateResult | Promise<CreateResult> {
  const here = () => createComponentFromElement(canvasId, element, actor, ids)
  const frame = frameOn(canvasId, element.frameId)
  if (!frame || !isWork(canvasId, frame)) return here()
  const change = changeOf({ canvasId, frame, actor, ids })
  return changeFrames<'componentFromElement', CreateResult>({
    ...change.shared,
    job: 'componentFromElement',
    input: (basis) => ({ ...change.input(basis), element }),
    complete: ({ needs }, input) => needs && answered(input, needs),
    commit: ({ changed }) => {
      const { component, answer } = change.replay(changed)
      return { component, ...answer }
    },
    overtaken: onlyInPlace(frame, element.element),
    /* refused as it is for a frame that was never there */
    gone: here,
  })
}

export function updateComponentWithWorker(
  canvasId: string,
  ref: string,
  update: UpdateInput,
  actor: Actor,
  ids: CommandIds,
): UpdateResult | Promise<UpdateResult> {
  const here = () => updateComponent(canvasId, ref, update, actor, ids)
  const { html, css, find, replace = '', props } = update
  const frame = mainFrameOf(canvasId, ref)
  /* a new name or description leaves the main alone, but reads the component's own markup like any other change */
  const writesMain = html !== undefined || css !== undefined || find !== undefined || props !== undefined
  const texts = [...markupOf(definition(canvasId, ref)), html ?? replace, css ?? '']
  if (!isWork(canvasId, writesMain ? frame : undefined, texts)) return here()
  const change = changeOf({ canvasId, frame, actor, ids, ref })
  return changeFrames<'updateComponent', UpdateResult>({
    ...change.shared,
    job: 'updateComponent',
    input: (basis) => ({ ...change.input(basis), ref, update }),
    complete: ({ needs }, input) => needs && answered(input, needs),
    commit: ({ changed }, { defs }) => updated(change.replay(changed), defs),
    gone: here,
  })
}

export function restoreRevisionWithWorker(
  canvasId: string,
  ref: string,
  rev: number,
  actor: Actor,
  ids: CommandIds,
): UpdateResult | Promise<UpdateResult> {
  const here = () => restoreComponentVersion(canvasId, ref, rev, actor, ids)
  const frame = mainFrameOf(canvasId, ref)
  const def = definition(canvasId, ref)
  const kept = def?.history.find((entry) => entry.rev === rev)
  if (!isWork(canvasId, frame, [...markupOf(def), ...markupOf(kept)])) return here()
  const change = changeOf({ canvasId, frame, actor, ids, ref })
  return changeFrames<'restoreRevision', UpdateResult>({
    ...change.shared,
    job: 'restoreRevision',
    input: (basis) => ({ ...change.input(basis), ref, rev }),
    complete: ({ needs }, input) => needs && answered(input, needs),
    commit: ({ changed }, { defs }) => updated(change.replay(changed), defs),
    gone: here,
  })
}

export function undeleteComponentWithWorker(
  canvasId: string,
  ref: string,
  actor: Actor,
  ids: CommandIds,
): RestoreResult | Promise<RestoreResult> {
  const here = () => restoreComponent(canvasId, ref, actor, ids)
  const frame = keptMain(canvasId, ref)
  if (!isWork(canvasId, frame, markupOf(definition(canvasId, ref)))) return here()
  const change = changeOf({ canvasId, frame, actor, ids, ref })
  return changeFrames<'undeleteComponent', RestoreResult>({
    ...change.shared,
    job: 'undeleteComponent',
    input: (basis) => ({ ...change.input(basis), ref }),
    complete: ({ needs }, input) => needs && answered(input, needs),
    commit: ({ changed }) => {
      const { component, answer } = change.replay(changed)
      return { component, ...answer }
    },
    gone: here,
  })
}

/** The frame a component's own markup is in, as its definition says. */
export function mainFrameOf(canvasId: string, ref: string): Frame | undefined {
  const mainFrameId = definition(canvasId, ref)?.mainFrameId
  return mainFrameId ? frameOn(canvasId, mainFrameId) : undefined
}

const definition = (canvasId: string, ref: string): ComponentDef | undefined =>
  findComponent(store.getCanvas(canvasId)?.components ?? [], ref)

/** What a component is, or was at a revision, apart from the frame its main is in. */
const markupOf = (def: Pick<ComponentDef, 'template' | 'rawCss'> | undefined): string[] =>
  def ? [def.template, def.rawCss] : []

function frameOn(canvasId: string, frameId: string): Frame | undefined {
  const frame = store.getFrame(frameId)
  return frame?.canvasId === canvasId ? frame : undefined
}

/** The frame that still holds the main of a deleted component, which may have been moved since. */
function keptMain(canvasId: string, ref: string): Frame | undefined {
  const canvas = store.getCanvas(canvasId)
  const def = findComponent(canvas?.components ?? [], ref)
  if (!canvas || !def || def.source?.library) return undefined
  const home = mainFrameOf(canvasId, ref)
  return [...(home ? [home] : []), ...canvas.frames].find((frame) => holdsMain(frame, def.id))
}

/** Is it work for a worker: a large frame, or large markup? */
function isWork(canvasId: string, frame: Frame | undefined, texts: readonly string[] = []): boolean {
  const canvas = store.getCanvas(canvasId)
  return !!canvas && isLarge(canvas, frame, texts)
}

interface ComponentChange {
  canvasId: string
  /** the main's, where there is one */
  frame?: Frame
  actor: Actor
  ids: CommandIds
  /** the component, where there is one */
  ref?: string
}

/** What every change of a component is made with. */
function changeOf({ canvasId, frame, actor, ids: given, ref }: ComponentChange) {
  /* minted here, so that the command writes the same ones when it is worked out again */
  const ids = {
    ...given,
    components: given.components?.length ? given.components : [newComponentId()],
    frames: given.frames?.length ? given.frames : [nanoid(10)],
  }
  const writer = { by: actor.name, agent: actor.kind === 'agent' }
  return {
    shared: { canvasId, frameId: frame?.id, lane: laneOf(actor) },
    input: ({ canvas, defs, supplies }: Basis): ComponentInput => {
      const def = ref === undefined ? undefined : findComponent(defs, ref)
      return {
        canvasId,
        defs,
        supplies,
        main: frame && { frame: frameMeta(frame), document: frameSnapshots()(frame) },
        ...writer,
        /* also throws for a write that must wait for another agent's stream */
        refuseUnclosed: refusesUnclosed(memoryStreams, { frameId: frame?.id ?? '', ...writer }, Date.now()),
        ids,
        usage: def ? usageOf(canvas, def.id) : { instances: 0, frames: [] },
      }
    },
    replay: <Answer>(done: Done<Answer> | undefined) => {
      if (!done) throw new Error('A change of a component was committed before it was complete')
      return replay(componentStoreFor(canvasId, actor, ids), actor, done)
    },
  }
}

/** What a job answers of the command it ran. */
interface Done<Answer> {
  componentId: string
  answer: Answer
  effects: Effect[]
}

/** Do on this canvas what the command did on the worker's copy of it. */
const replay = atomic(function replay<Answer>(
  host: ComponentCommandStore,
  actor: Actor,
  { componentId, answer, effects }: Done<Answer>,
) {
  for (const effect of effects) redo(host, effect, actor)
  return { component: requireComponent(host, componentId), answer, host }
})

/** An update's answer, with what only this canvas's queue knows. `defs`: the components as they were until then. */
function updated(
  {
    component,
    answer,
    host,
  }: { component: ComponentDef; answer: Omit<UpdateResult, 'component'>; host: ComponentCommandStore },
  defs: readonly ComponentDef[],
): UpdateResult {
  const before = defs.find((def) => def.id === component.id) ?? component
  return { component, ...answer, propagation: propagationOf(host, before, answer.impact) }
}

function redo(host: ComponentCommandStore, effect: Effect, actor: Actor) {
  switch (effect.does) {
    case 'saveComponent':
      return host.saveComponent(...effect.args)
    case 'createFrame': {
      const { frameId, fields } = effect
      if (host.frameIdTaken(frameId)) fail(`a frame with id ${frameId} already exists`)
      return void host.createFrame(frameId, { ...fields, pageId: host.componentsPage() })
    }
    case 'writeHtml':
      return void updateFrame(effect.frameId, {}, actor, { preparedEdit: effect.edit })
    case 'rename':
      return void host.writeFrame(effect.frameId, { name: effect.name })
    case 'queuePropagation':
      return host.queuePropagation(...effect.args)
    case 'broadcast':
      return host.broadcast(...effect.args)
    case 'issue':
      return host.issue(...effect.args)
    case 'log':
      return host.log(...effect.args)
  }
}
