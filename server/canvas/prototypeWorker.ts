import { scanInteractions } from '../../shared/prototype.ts'
import type { FrameDocument } from './frames/frameSnapshot.ts'
import { documentOf } from './frames/workerDocument.ts'

type Batch = { canvasId: string; frames: FrameDocument[]; remaining: number }

export default function scan({ canvasId, frames, remaining }: Batch) {
  const results: string[] = []
  for (const frame of frames) {
    const html = documentOf(canvasId, frame)
    // Keep only interactions. Invalid triggers cannot produce a link.
    const elements = scanInteractions(html).filter((el) => el.interactions.length)
    const encoded = elements.length ? JSON.stringify(elements) : ''
    remaining -= encoded.length
    if (remaining < 0) return null
    results.push(encoded)
  }
  return results
}
