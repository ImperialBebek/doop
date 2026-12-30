import { documentOf } from '../frames/workerDocument.ts'
import { wakeFrame } from '../frames/frameRest.ts'
import type { ActorRender } from './actorRender.ts'

export default function render({ canvasId, frameId, document, defs }: ActorRender) {
  const html = documentOf(canvasId, document)
  const rendered = wakeFrame(canvasId, frameId, html, defs, undefined, undefined, true)
  return rendered === html ? undefined : rendered
}
