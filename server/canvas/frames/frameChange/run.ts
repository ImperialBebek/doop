import type { Actor } from '../../../../shared/types.ts'
import { frameThread } from '../frameThread.ts'
import type { FrameTurn } from '../propagation.ts'
import { chargeWorkerWork, currentOperation, WorkBudgetError } from '../../workBudget.ts'
import { workerError, type WorkerReply } from '../workerOperation.ts'
import type { JobInput, JobName, JobOutput } from './jobs.ts'

/** Who waits for the answer: a person's editor, or anyone else. Each has a thread of its own, so a burst of agent
 *  saves never holds up someone typing. */
export type Lane = 'editor' | 'agent'

export const laneOf = (actor: Actor): Lane => (actor.kind === 'user' ? 'editor' : 'agent')

const thread = () =>
  frameThread<{ job: JobName; input: unknown }, WorkerReply<unknown>>(new URL('./worker.ts', import.meta.url))
const lanes: Record<Lane, ReturnType<typeof thread>> = { editor: thread(), agent: thread() }

export function runJob<Name extends JobName>(job: Name, input: JobInput<Name>, lane: Lane, turn?: FrameTurn) {
  return lanes[lane]({ job, input }, turn) as Promise<WorkerReply<JobOutput<Name>>>
}

/** What a job answers, its work charged to the operation in progress. By itself, for work that changes nothing. */
export async function jobOutput<Name extends JobName>(
  canvasId: string,
  job: Name,
  input: JobInput<Name>,
  lane: Lane,
  turn?: FrameTurn,
): Promise<JobOutput<Name>> {
  const reply: WorkerReply<JobOutput<Name>> = await runJob(job, input, lane, turn)
  chargeWorkerWork(reply)
  if (reply.ok) return reply.output
  if (reply.reason) throw new WorkBudgetError(currentOperation()?.name ?? 'change a frame', canvasId, reply.reason)
  throw workerError(reply)
}
