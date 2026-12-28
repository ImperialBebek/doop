import { once } from 'node:events'
import type express from 'express'
import { COMPOSES_HEADER } from '../../shared/frameCompose.ts'
import type { Frame, WireCanvas } from '../../shared/types.ts'
import { isFrameStreaming } from './actions/playback.ts'
import type encode from './canvasJsonWorker.ts'
import { chunksBySize } from '../lib/chunks.ts'
import { frameMeta, loadedHtmlLength, resident } from './frames/frameHtml.ts'
import { frameThread, TURN_TIMEOUT_MS } from './frames/frameThread.ts'
import { documentSize, frameSnapshots, readBatchChars } from './frames/frameSnapshot.ts'

type Answer = Omit<WireCanvas, 'frames'> & { frames: Frame[] }
const send = frameThread<Parameters<typeof encode>[0], ReturnType<typeof encode>>(
  new URL('./canvasJsonWorker.ts', import.meta.url),
)

function large(answer: Answer, compose: boolean) {
  let size = 0
  for (const frame of answer.frames) {
    if (resident(frame)) return true
    size += 1024 + loadedHtmlLength(frame)
    if (size >= readBatchChars) return true
  }
  // Shared CSS and head tags can be repeated in every legacy document.
  for (const def of answer.components ?? []) {
    const styles = def.css.length + def.head.reduce((n, tag) => n + tag.length, 0)
    size += def.template.length + styles * (compose ? 1 + answer.frames.length : 1)
    if (size >= readBatchChars) return true
  }
  return false
}

let nextJob = 0
const downloads = new Map<number, string>()

/** Full-canvas REST clients still need one JSON object. Keep its frames out of
 * Express's synchronous composition, stringify and ETag pass. Only request
 * the next batch after the socket has room for it. */
export async function sendCanvas(res: express.Response, answer: Answer) {
  if (res.closed) return
  const compose = !res.req.get(COMPOSES_HEADER)
  if (!large(answer, compose)) return res.json(answer)
  if (res.req.method === 'HEAD') return res.type('json').end()
  if (downloads.size >= 8 || [...downloads.values()].filter((id) => id === answer.id).length >= 2) {
    return res.set('Retry-After', '3').status(503).json({ error: 'Canvas downloads are busy. Retry in a few seconds.' })
  }

  const { frames, components, ...fields } = answer
  // Components are replaced on save. Copy mutable metadata now, including
  // the viewer's access and the frame order, before the first worker turn.
  const start = { ...structuredClone(fields), components: components?.slice() }
  const resources = compose
    ? { components: start.components ?? [], tokens: start.tokens ?? [], themes: start.tokenThemes ?? [] }
    : undefined
  const capture = frameSnapshots()
  const rows = frames.map((frame) => ({
    meta: frameMeta(frame),
    document: capture(frame),
    partial: compose && isFrameStreaming(frame.id),
  }))
  const job = ++nextJob
  downloads.set(job, answer.id)
  const closed = new AbortController()
  const stop = () => closed.abort()
  res.once('close', stop)
  async function write(bytes: Uint8Array) {
    if (res.closed || res.write(bytes)) return
    // A stalled client must release its snapshot and admission slot even
    // if it never closes its connection.
    const signal = AbortSignal.any([closed.signal, AbortSignal.timeout(TURN_TIMEOUT_MS)])
    await once(res, 'drain', { signal })
  }
  try {
    const header = await send({ job, start, resources })
    if (res.closed) return
    if (!header) throw new Error('Canvas download missing header')
    res.type('application/json; charset=utf-8')
    await write(header.bytes)
    let first = true
    for (const batch of chunksBySize(rows, (row) => documentSize(row.document), readBatchChars)) {
      for (let at = 0; at < batch.length;) {
        if (res.closed) return
        const input = { job, canvasId: start.id, rows: batch.slice(at), first, compose }
        let chunk = await send(input)
        // A replacement worker has no cached styles. Send the original
        // resources with just this unwritten batch. Never replay the header.
        if (chunk === null && !res.closed) chunk = await send({ ...input, resources })
        if (!chunk?.count) throw new Error('Canvas download made no progress')
        await write(chunk.bytes)
        at += chunk.count
        first = false
      }
    }
    if (!res.closed) res.end(']}')
  } catch (error) {
    if (!res.closed) throw error
  } finally {
    res.off('close', stop)
    downloads.delete(job)
    if (resources)
      await send({ job, release: true }).catch((error) => console.error('[canvas] worker cleanup failed', error))
  }
}
