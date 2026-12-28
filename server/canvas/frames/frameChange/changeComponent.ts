import {
  createFromElement,
  createFromHtml,
  idSource,
  restoreComponentIn,
  restoreComponentVersionIn,
  updateComponentIn,
  type CommandIds,
  type ComponentCommandStore,
  type ComponentUsage,
  type CreateFromElement,
  type CreateFromHtml,
  type UpdateInput,
} from '../../../../shared/componentCommands.ts'
import type { ComponentDef } from '../../../../shared/components.ts'
import { DOOP_ATTR } from '../../../../shared/doopAttrs.ts'
import { withIdStream } from '../../../../shared/elementId.ts'
import { repairEscapedHtml } from '../../../../shared/escapedHtml.ts'
import type { FrameFields, NewFrameFields } from '../../../../shared/frameCommands.ts'
import type { Frame } from '../../../../shared/types.ts'
import type { PreparedEdit } from '../../actions/frames.ts'
import { env } from '../../../env.ts'
import type { FrameDocument } from '../frameSnapshot.ts'
import { optional } from '../../workBudget.ts'
import { documentOf, writtenOut } from '../workerDocument.ts'
import { workerOperation } from '../workerOperation.ts'
import { onCopy, prepareOnCopy, type CanvasCopy } from './canvasCopy.ts'

/** The frame a component's main is in, where it has one, and who changes the component. */
export interface ComponentInput extends CanvasCopy {
  main?: { frame: FrameFields; document: FrameDocument }
  by: string
  agent: boolean
  /** an agent's write is refused, not saved, when it leaves a `<doop-use>` open */
  refuseUnclosed: boolean
  /** every id the command may need, so that it writes the same ones when it is worked out again */
  ids: CommandIds
  /** where the component is used */
  usage: ComponentUsage
}

type Recorded = 'saveComponent' | 'queuePropagation' | 'broadcast' | 'issue' | 'log'

/** What a command did to the canvas, in order: done again on the live store when it is committed
 *  (server/canvas/frames/frameComponents.ts). */
export type Effect =
  | { [Name in Recorded]: { does: Name; args: Parameters<ComponentCommandStore[Name]> } }[Recorded]
  /** on the Components page, wherever that is by then */
  | { does: 'createFrame'; frameId: string; fields: NewFrameFields }
  | { does: 'writeHtml'; frameId: string; edit: PreparedEdit }
  | { does: 'rename'; frameId: string; name: string }

/** Make a component of new markup, its main in a frame of its own. */
export const componentFromHtml = ({ markup, ...input }: ComponentInput & { markup: CreateFromHtml }) =>
  onCanvas(input, (host) => createFromHtml(host, markup))

/** Make an element of the frame a component. */
export const componentFromElement = ({ element, ...input }: ComponentInput & { element: CreateFromElement }) =>
  onCanvas(input, (host) => createFromElement(host, element))

/** Change a component whose main is in the frame. */
export const updateComponent = ({ ref, update, ...input }: ComponentInput & { ref: string; update: UpdateInput }) =>
  onCanvas(input, (host) => updateComponentIn(host, ref, update))

/** Put a component whose main is in the frame back to an earlier revision. */
export const restoreRevision = ({ ref, rev, ...input }: ComponentInput & { ref: string; rev: number }) =>
  onCanvas(input, (host) => restoreComponentVersionIn(host, ref, rev))

/** Bring back a deleted component whose main is still in the frame. */
export const undeleteComponent = ({ ref, ...input }: ComponentInput & { ref: string }) =>
  onCanvas(input, (host) => restoreComponentIn(host, ref))

/** Run a command of shared/componentCommands.ts on the copy: what it answers, and what it did. */
function onCanvas<Answer extends { component: ComponentDef }>(
  input: ComponentInput,
  run: (host: ComponentCommandStore) => Answer,
) {
  const { canvasId, main, ids } = input
  return workerOperation('change a component', canvasId, () => {
    const prior = main && documentOf(canvasId, main.document)
    const change = onCopy(input, (snapshot, saved) => {
      const effects: Effect[] = []
      const host = recordingHost({ input, prior, snapshot, saved, effects })
      const { component, ...answer } = withIdStream(ids.seed, () => run(host))
      return { componentId: component.id, answer, effects }
    })
    if (change.needs) return { needs: change.needs }
    return { changed: change.done, prior: main && writtenOut(main.document, prior!) }
  })
}

type Copy = Parameters<Parameters<typeof onCopy>[1]>
interface Recording {
  input: ComponentInput
  prior: string | undefined
  snapshot: Copy[0]
  saved: Copy[1]
  effects: Effect[]
}

function recordingHost({ input, prior, snapshot, saved, effects }: Recording): ComponentCommandStore {
  const { canvasId, main, supplies, by, agent, refuseUnclosed, ids, usage } = input
  /* the main's, and one the command makes */
  const frames = new Map<string, Frame>()
  if (main && prior !== undefined) frames.set(main.frame.id, { ...main.frame, html: prior })
  const unsent = (): never => {
    throw new Error('A change of a component asked for something it was not sent')
  }
  return {
    ...snapshot,
    by,
    agent,
    frame: (id) => frames.get(id),
    readHtml: (id) => frames.get(id)?.html,
    frameIds: () => [...frames.keys()],
    frameHoldsMain: (frameId, id) =>
      frames.get(frameId)?.html.includes(`${DOOP_ATTR.component}="${id}"`) ?? snapshot.frameHoldsMain(frameId, id),
    usage: () => usage,
    writeFrame(frameId, patch) {
      const frame = frames.get(frameId) ?? unsent()
      let { html, name } = frame
      if (patch.html !== undefined) {
        const before = saved.length
        const write = { frameId, html: repairEscapedHtml(patch.html), prior: html, by }
        const edit = prepareOnCopy(snapshot, supplies, write, { refuseUnclosed })
        effects.push({ does: 'writeHtml', frameId, edit: { ...edit, saved: saved.slice(before) } })
        html = edit.prepared.html
      }
      if (patch.name !== undefined) {
        effects.push({ does: 'rename', frameId, name: patch.name })
        name = patch.name
      }
      const written = { ...frame, html, name }
      frames.set(frameId, written)
      return written
    },
    /* no frame here is asked which page it is on */
    componentsPage: () => '',
    /* the commit asks the live canvas */
    frameIdTaken: () => false,
    createFrame(frameId, fields) {
      effects.push({ does: 'createFrame', frameId, fields })
      const now = Date.now()
      const { width = 0, height = 0, html = '' } = fields
      const at = { x: 0, y: 0, createdAt: now, updatedAt: now, updatedBy: by }
      const frame: Frame = { ...fields, ...at, id: frameId, canvasId, width, height, html }
      frames.set(frameId, frame)
      return frame
    },
    saveComponent(def) {
      snapshot.saveComponent(def)
      effects.push({ does: 'saveComponent', args: [def] })
    },
    queuePropagation: (...args) => void effects.push({ does: 'queuePropagation', args }),
    broadcast: (...args) => void effects.push({ does: 'broadcast', args }),
    issue: (...args) => void effects.push({ does: 'issue', args }),
    log: (...args) => void effects.push({ does: 'log', args }),
    issuesOf: unsent,
    storeAgain: unsent,
    announceAdopted: unsent,
    carryLibraryTokens: unsent,
    unit: (work) => work(),
    checkpoint: () => {},
    optional,
    ids: idSource(ids, { component: unsent, frame: unsent }),
    now: () => Date.now(),
    /* only the canvas's queue knows: the commit answers it */
    propagationPending: () => false,
    deferPropagation: env.DOOP_DEFER_COMPONENT_PROPAGATION,
  }
}
