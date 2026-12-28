import { wakeFrame } from '../frames/frameRest.ts'
import type { ActorRender } from './actorRender.ts'

export default function render({ canvasId, frameId, html, defs }: ActorRender) {
  const rendered = wakeFrame(canvasId, frameId, html, defs, undefined, undefined, true)
  return rendered === html ? undefined : rendered
}
