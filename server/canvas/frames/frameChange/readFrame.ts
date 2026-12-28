import { agentDocument, describeInstances } from '../../../../shared/agentFrame.ts'
import type { EngineContext } from '../../../../shared/componentEngine.ts'
import type { ComponentDef } from '../../../../shared/components.ts'
import { composeFrameHtml } from '../../../../shared/frameCompose.ts'
import { contextFor } from '../../../../shared/framePipeline.ts'
import { env } from '../../../env.ts'
import type { CanvasResources } from '../frameCompose.ts'
import type { FrameDocument } from '../frameSnapshot.ts'
import { inspectInstancesIn, type InspectedFrame, type Inspection } from '../../components/instanceInspection.ts'
import { documentOf, writtenOut } from '../workerDocument.ts'
import { workerOperation } from '../workerOperation.ts'

/** Which of a frame's documents to read, and what to tell besides. */
export interface ReadOptions {
  /** the document as it renders, with what the canvas supplies composed in; otherwise as agents write it */
  rendered?: boolean
  /** list its instances too */
  instances?: boolean
}

export interface ReadInput extends ReadOptions {
  canvasId: string
  document: FrameDocument
  resources: CanvasResources
}

/** The engine's view of the canvas, as `contextFor` (server/canvas/components/components.ts) has it over the live store. */
export const readContext = (defs: readonly ComponentDef[]): EngineContext =>
  contextFor({ components: () => defs, iconOrigin: env.BETTER_AUTH_URL })

export function readFrame({ canvasId, document, resources, rendered, instances }: ReadInput) {
  return workerOperation('read frame', canvasId, () => {
    const { components } = resources
    const ctx = readContext(components)
    const whole = documentOf(canvasId, document)
    return {
      html: rendered ? composeFrameHtml(whole, resources) : agentDocument(whole, ctx, components),
      instances: instances ? describeInstances(whole, ctx) : undefined,
      prior: writtenOut(document, whole),
    }
  })
}

export interface InspectInput extends Pick<InspectedFrame, 'frame' | 'components' | 'writer'> {
  document: FrameDocument
  asked: Inspection
}

export function inspectInstances({ document, asked, ...canvas }: InspectInput) {
  const { frame, components } = canvas
  return workerOperation('inspect instances', frame.canvasId, () => {
    const html = documentOf(frame.canvasId, document)
    return inspectInstancesIn({ ...canvas, html, ctx: readContext(components) }, asked)
  })
}
