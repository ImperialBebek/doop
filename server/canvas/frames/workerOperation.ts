import { ComponentError } from '../../../shared/componentCommands.ts'
import { WriteRefusedError } from '../../../shared/writeRefusal.ts'
import { beginOperation, endOperation, withinOperation, WorkBudgetError, type BudgetReason } from '../workBudget.ts'

/** What work may refuse on purpose, by the name it goes by between threads, where an error loses its class. */
const REFUSALS = { component: ComponentError, write: WriteRefusedError }
type Refusal = keyof typeof REFUSALS

export type WorkerReply<T> = { parsedBytes: number; parseMs: number } & (
  | { ok: true; output: T }
  | { ok: false; reason?: BudgetReason; refusal?: Refusal; message: string }
)

export function workerOperation<T>(name: string, canvasId: string, render: () => T): WorkerReply<T> {
  const op = beginOperation(name, canvasId)
  try {
    const output = withinOperation(op, render)
    return { ok: true, output, parsedBytes: op.parsedBytes, parseMs: op.parseMs }
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof WorkBudgetError ? error.reason : undefined,
      refusal: refusalOf(error),
      message: error instanceof Error ? error.message : String(error),
      parsedBytes: op.parsedBytes,
      parseMs: op.parseMs,
    }
  } finally {
    endOperation(op)
  }
}

function refusalOf(error: unknown): Refusal | undefined {
  if (error instanceof WriteRefusedError) return 'write'
  return error instanceof ComponentError ? 'component' : undefined
}

/** What the work threw, as this thread would have thrown it. */
export function workerError({ refusal, message }: { refusal?: Refusal; message: string }): Error {
  return refusal ? new REFUSALS[refusal](message) : new Error(message)
}
