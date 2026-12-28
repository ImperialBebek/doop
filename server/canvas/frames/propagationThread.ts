import { frameThread } from './frameThread.ts'
import type { FrameTurn } from './propagation.ts'
import type { RenderInput } from './propagationRender.ts'
import type { RenderReply } from './propagationWorker.ts'
import { currentOperation, WorkBudgetError } from '../workBudget.ts'

const render = frameThread<RenderInput, RenderReply>(new URL('./propagationWorker.ts', import.meta.url))

export async function renderOffThread(input: RenderInput, turn?: FrameTurn) {
  const reply = await render(input, turn)
  const op = currentOperation()
  if (op) {
    op.parsedBytes += reply.parsedBytes
    op.parseMs += reply.parseMs
  }
  if (reply.ok) return reply.output
  if (reply.reason) throw new WorkBudgetError(op?.name ?? 'propagate frame', input.canvasId, reply.reason)
  throw new Error(reply.message)
}
