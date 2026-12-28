import { composeFrameHtml, type FrameResources } from '../../shared/frameCompose.ts'
import type { WireCanvas, WireFrame } from '../../shared/types.ts'
import { readBatchChars, type FrameDocument } from './frames/frameSnapshot.ts'
import { documentOf } from './frames/workerDocument.ts'

type Row = { meta: WireFrame; document: FrameDocument; partial: boolean }
type Task =
  | { job: number; start: Omit<WireCanvas, 'frames'>; resources?: FrameResources }
  | { job: number; canvasId: string; rows: Row[]; first: boolean; compose: boolean; resources?: FrameResources }
  | { job: number; release: true }

// Legacy clients need the same styles for every batch. Cache them here
// while the worker lives. Source batches are entirely self-contained.
const styles = new Map<number, FrameResources>()

export default function encode(task: Task) {
  const { job } = task
  if ('release' in task) {
    styles.delete(job)
    return
  }
  if (task.resources) styles.set(job, task.resources)
  if ('start' in task) {
    const header = JSON.stringify(task.start)
    return { bytes: Buffer.from(header.slice(0, -1) + ',"frames":['), count: 0 }
  }

  const resources = task.compose ? styles.get(job) : undefined
  if (task.compose && !resources) return null
  const parts: string[] = []
  let length = 0
  for (const { meta, document, partial } of task.rows) {
    const source = documentOf(task.canvasId, document)
    const html = resources ? composeFrameHtml(source, resources, { partial }) : source
    const json = JSON.stringify({ ...meta, html })
    parts.push(json)
    length += json.length
    // A small reference can expand into a large document. Stop after the
    // first frame that fills the response chunk, even in a small input batch.
    if (length >= readBatchChars) break
  }
  return { bytes: Buffer.from((task.first ? '' : ',') + parts.join(',')), count: parts.length }
}
