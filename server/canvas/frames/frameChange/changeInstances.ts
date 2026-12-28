import { describeInstances } from '../../../../shared/agentFrame.ts'
import {
  changeInstancesIn,
  insertInstanceIn,
  type InsertInput,
  type InstanceChange,
  type InstanceCommandStore,
} from '../../../../shared/componentCommands.ts'
import { withIdStream } from '../../../../shared/elementId.ts'
import { repairEscapedHtml } from '../../../../shared/escapedHtml.ts'
import type { FrameFields } from '../../../../shared/frameFields.ts'
import { contextFor } from '../../../../shared/framePipeline.ts'
import type { Frame } from '../../../../shared/types.ts'
import type { PreparedEdit } from '../../actions/frames.ts'
import type { FrameDocument } from '../frameSnapshot.ts'
import { optional } from '../../workBudget.ts'
import { documentOf, writtenOut } from '../workerDocument.ts'
import { workerOperation } from '../workerOperation.ts'
import { onCopy, prepareOnCopy, type CanvasCopy } from './canvasCopy.ts'

/** A frame whose instances change, and who changes them. */
export interface InstancesInput extends CanvasCopy {
  frame: FrameFields
  document: FrameDocument
  by: string
  agent: boolean
  /** an agent's write is refused, not saved, when it leaves a `<doop-use>` open */
  refuseUnclosed: boolean
  /** what the ids it mints are drawn from (shared/elementId.ts), the same ones when it is worked out again */
  seed?: string
}

/** Place an instance of a component in the frame. */
export const insertInstance = ({ placed, ...input }: InstancesInput & { placed: InsertInput }) =>
  onFrame(input, (host) => insertInstanceIn(host, placed))

/** Change instances in the frame, or cut every one of some components loose. */
export const changeInstances = ({
  changes,
  detachComponents,
  view,
  ...input
}: InstancesInput & {
  changes: readonly InstanceChange[]
  detachComponents?: readonly string[]
  /** answer the instances the frame has then */
  view?: boolean
}) =>
  onFrame(input, (host) => {
    const changed = changeInstancesIn(host, input.frame.id, changes, detachComponents)
    const instances = view ? optional(() => describeInstances(changed.frame.html, contextFor(host))) : undefined
    return { ...changed, instances }
  })

/** Run a command of shared/componentCommands.ts on the copy: what it answers, and its write of the frame, if any. */
function onFrame<Answer extends { frame: Frame }>(input: InstancesInput, run: (host: InstanceCommandStore) => Answer) {
  const { canvasId, frame, document, supplies, by, agent, refuseUnclosed, seed } = input
  return workerOperation('change instances', canvasId, () => {
    const prior = documentOf(canvasId, document)
    const change = onCopy(input, (snapshot, saved) => {
      const edits: PreparedEdit[] = []
      const host: InstanceCommandStore = {
        ...snapshot,
        agent,
        frame: (id) => (id === frame.id ? frame : undefined),
        readHtml: () => prior,
        writeFrame(frameId, patch) {
          const html = repairEscapedHtml(patch.html ?? prior)
          const edit = prepareOnCopy(snapshot, supplies, { frameId, html, prior, by }, { refuseUnclosed })
          edits.push({ saved, ...edit })
          return { ...frame, html: edit.prepared.html }
        },
        optional,
      }
      const { frame: _written, ...answer } = withIdStream(seed, () => run(host))
      return { answer, edit: edits[0] }
    })
    if (change.needs) return { needs: change.needs }
    return { changed: change.done, prior: writtenOut(document, prior) }
  })
}
