import type { FrameResources } from '../../shared/frameCompose.ts'
import { handoffDigest } from '../../shared/sectionHandoff.ts'
import type { FrameDocument } from './frames/frameSnapshot.ts'
import { documentOf } from './frames/workerDocument.ts'

type Batch = { canvasId: string; documents: FrameDocument[]; resources: FrameResources }

export default function reviewDesigns({ canvasId, documents, resources }: Batch) {
  return documents.map((document) => handoffDigest(documentOf(canvasId, document), resources))
}
