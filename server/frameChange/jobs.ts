import type { WorkerReply } from '../workerOperation.ts'
import {
  componentFromElement,
  componentFromHtml,
  restoreRevision,
  undeleteComponent,
  updateComponent,
} from './changeComponent.ts'
import { changeInstances, insertInstance } from './changeInstances.ts'
import { editFrame } from './editFrame.ts'
import { prepareProperty, showProperty } from './editProperty.ts'
import { inspectInstances, readFrame } from './readFrame.ts'
import { restoreFrame, showVersion } from './restoreFrame.ts'
import { restyleFrames } from './restyleFrames.ts'
import { reviewFrame } from './reviewFrame.ts'
import { holdsElement, stampElement, stampElements } from './stampElement.ts'
import { streamFrame } from './streamFrame.ts'
import { withoutImports } from './withoutImports.ts'

/** The heavy work on frame HTML: plain functions of their input, run on a worker (run.ts). A new kind of work is
 *  a function here, not a worker file of its own. */
export const jobs = {
  changeInstances,
  componentFromElement,
  componentFromHtml,
  editFrame,
  holdsElement,
  insertInstance,
  inspectInstances,
  prepareProperty,
  readFrame,
  restoreFrame,
  restoreRevision,
  restyleFrames,
  reviewFrame,
  showProperty,
  showVersion,
  stampElement,
  stampElements,
  streamFrame,
  undeleteComponent,
  updateComponent,
  withoutImports,
} satisfies Record<string, (input: never) => WorkerReply<unknown>>

type Jobs = typeof jobs
export type JobName = keyof Jobs
export type JobInput<Name extends JobName> = Parameters<Jobs[Name]>[0]
/** What a job that ran to its end answers. */
export type JobOutput<Name extends JobName> = Extract<ReturnType<Jobs[Name]>, { ok: true }>['output']
