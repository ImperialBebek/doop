import { renderSnapshot, type RenderInput } from './propagationRender.ts'
import { workerOperation } from './workerOperation.ts'

export type RenderReply = ReturnType<typeof render>

export default function render(input: RenderInput) {
  return workerOperation('propagate frame', input.canvasId, () => renderSnapshot(input))
}
