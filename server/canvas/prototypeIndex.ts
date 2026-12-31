import type { ScannedInteractive } from '../../shared/prototype.ts'
import { RenderCache } from '../../shared/renderCache.ts'
import type { Canvas } from '../../shared/types.ts'
import { chunksBySize } from '../lib/chunks.ts'
import { env } from '../env.ts'
import { htmlKey } from './frames/frameHtml.ts'
import { framePool, TURN_TIMEOUT_MS } from './frames/frameThread.ts'
import type scan from './prototypeWorker.ts'
import { documentSize, frameSnapshots, readBatchChars, type FrameDocument } from './frames/frameSnapshot.ts'

const pool = framePool<Parameters<typeof scan>[0], ReturnType<typeof scan>>(
  new URL('./prototypeWorker.ts', import.meta.url),
)
const indexBytes = 16 * 1024 * 1024
const index = new RenderCache(indexBytes, 8192)
// Bound the data the request thread will decode and format for the agent,
// independently of how much HTML the worker examines.
const maxReportChars = indexBytes / 2
const maxReports = 8

export class PrototypeScanError extends Error {}

type Entry = { id: string; key: symbol; encoded?: string }
type Miss = { entry: Entry; input: FrameDocument }

function tooLarge() {
  return new PrototypeScanError('Too many interactions to return in one prototype report.')
}

async function fill(canvasId: string, misses: Miss[], remaining: number) {
  const signal = AbortSignal.timeout(TURN_TIMEOUT_MS)
  for (const batch of chunksBySize(misses, (miss) => documentSize(miss.input), readBatchChars)) {
    // One outstanding batch per report lets other canvases take a turn.
    const results = await pool.run({ canvasId, frames: batch.map((miss) => miss.input), remaining }, { signal })
    if (!results) throw tooLarge()
    for (const [i, { entry }] of batch.entries()) {
      const encoded = results[i]!
      remaining -= encoded.length
      entry.encoded = index.read(entry.key, () => encoded)
    }
  }
}

function decode(entries: Entry[]) {
  const standalone = new Set<string>()
  const frames = entries.map(({ id, encoded }) => {
    if (!encoded) return { id, elements: [] }
    const scan = JSON.parse(encoded) as { elements: ScannedInteractive[]; standalone: boolean }
    if (scan.standalone) standalone.add(id)
    return { id, elements: scan.elements }
  })
  return { frames, standalone }
}

type Job = { canvasId: string; entries: Entry[]; result: Promise<ReturnType<typeof decode>> }
const pending = new Set<Job>()

/** Snapshot documents before the first await. Cache just the scans, never
 * names, flow starts or missing targets, which depend on the whole canvas.
 * An old completion can only fill its own immutable key. */
export async function indexedPrototype(canvas: Canvas) {
  const canvasId = canvas.id
  const entries: Entry[] = canvas.frames.map((frame) => ({ id: frame.id, key: htmlKey(frame) }))
  let active = 0
  for (const job of pending) {
    if (job.canvasId !== canvasId) continue
    active++
    if (
      entries.length === job.entries.length &&
      entries.every((e, i) => e.key === job.entries[i]!.key && e.id === job.entries[i]!.id)
    )
      return job.result
  }
  const capture = frameSnapshots()
  const misses: Miss[] = []
  let remaining = maxReportChars
  for (const [i, entry] of entries.entries()) {
    entry.encoded = index.get(entry.key)
    if (entry.encoded === undefined) misses.push({ entry, input: capture(canvas.frames[i]!) })
    else remaining -= entry.encoded.length
  }
  if (remaining < 0) throw tooLarge()
  if (!misses.length) return decode(entries)
  if (active >= 2 || pending.size >= maxReports)
    throw new PrototypeScanError('Prototype scans are busy. Retry in a few seconds.')

  const started = performance.now()
  const result = fill(canvasId, misses, remaining)
    .then(() => decode(entries))
    .catch((error: unknown) => {
      if (error instanceof PrototypeScanError) throw error
      console.error('[prototype] scan failed for canvas ' + canvasId, error)
      throw new PrototypeScanError('The prototype scan failed. Retry in a few seconds.')
    })
  const job = { canvasId, entries, result }
  pending.add(job)
  try {
    return await result
  } finally {
    pending.delete(job)
    const elapsed = Math.round(performance.now() - started)
    if (env.SLOW_OP_LOG_MS && elapsed >= env.SLOW_OP_LOG_MS)
      console.info(
        `[prototype] canvas=${canvasId} scanned ${misses.length} of ${entries.length} frames in ${elapsed} ms including queue time`,
      )
  }
}
