import { runCanvasWrite } from '../../server/canvas/canvasWrites.ts'
import { store } from '../../server/canvas/store.ts'
import type { Actor, Frame } from '../../shared/types.ts'

/** The next chunk of a stream into a frame, sent as the tools send it. Answers the frame as the chunk left it. */
export async function streamChunk(
  frameId: string,
  chunk: string,
  actor: Actor,
  opts: { start?: boolean; done?: boolean } = {},
): Promise<Frame> {
  const { canvasId } = store.getFrame(frameId)!
  const answer = await runCanvasWrite(canvasId, { type: 'append-frame-html', frameId, chunk, actor, ...opts })
  if (!answer?.ok) throw new Error(`The chunk was not written: ${JSON.stringify(answer)}`)
  return store.getFrame(frameId)!
}
