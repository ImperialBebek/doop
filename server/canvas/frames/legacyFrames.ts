import { setImmediate as nextTurn } from 'node:timers/promises'
import type { DesignToken } from '../../../shared/designTokens.ts'
import type { ComposeOptions } from '../../../shared/frameCompose.ts'
import type { Actor, Canvas, Frame, WireFrame } from '../../../shared/types.ts'
import { carriesHtml, htmlKey, htmlLoaded, withHtml } from './frameHtml.ts'
import { resourcesOf } from './frameCompose.ts'
import { documentSize, frameSnapshots, readBatchChars, type FrameDocument } from './frameSnapshot.ts'
import { frameThread } from './frameThread.ts'
import { detached } from '../../db/writes/journal.ts'
import type restyle from './legacyRestyleWorker.ts'
import { composeLegacy, type LegacyChanges } from './legacyRestyleWorker.ts'

/**
 * Frames for connections that cannot compose or page views (older native apps, a tab on an older
 * bundle): they render exactly the HTML they are sent, so each frame goes to them
 * composed, and goes again when the canvas's tokens or a component's rules change
 * what was composed into it. What a connection was last sent is remembered per
 * frame as a short key of `composeFrame(...).shared` (what the canvas supplied),
 * never the document. Only frames a change can reach are composed, once each
 * however many such connections are in the room.
 */

/** frame id → the key of what the canvas supplied to the document last sent */
export type SentFrames = Map<string, string>

export interface LegacyFrame<F extends WireFrame = WireFrame> {
  frame: F
  key: string
}

/** The frame with its composed document, and the key of what was supplied to it. */
export function legacyFrame<F extends WireFrame>(
  canvas: Canvas | undefined,
  frame: F,
  options?: ComposeOptions,
): LegacyFrame<F> {
  if (!canvas || !carriesHtml(frame)) return { frame, key: '' }
  const source = frame.html as string
  const composed = composeLegacy(source, resourcesOf(canvas), options)
  return {
    frame: composed.html === source ? frame : (withHtml(frame as unknown as Frame, composed.html) as unknown as F),
    key: composed.key,
  }
}

/* The tokens of each canvas as its legacy connections last knew them, so a `tokens`
   message (which carries the whole list) can be narrowed to the names that changed. */
const knownTokens = new Map<string, { values: Map<string, string>; themes: string }>()

const tokenText = (token: DesignToken) => `${token.value}\n${JSON.stringify(token.themes ?? {})}`

function snapshot(canvas: Canvas) {
  return {
    values: new Map((canvas.tokens ?? []).map((token) => [token.name, tokenText(token)])),
    themes: (canvas.tokenThemes ?? []).join(','),
  }
}

/** A legacy connection joined: the canvas's tokens now are the ones its frames were composed with. */
export function rememberTokens(canvas: Canvas) {
  knownTokens.set(canvas.id, snapshot(canvas))
}

export function forgetTokens(canvasId: string) {
  knownTokens.delete(canvasId)
}

/** The token names whose value changed since the last look, with every token whose value
 *  reads one of them (an alias, a `color-mix`); 'all' when the themes changed, since every
 *  token's theme blocks do then, or when nothing was remembered. */
function changedTokens(canvas: Canvas): ReadonlySet<string> | 'all' {
  const before = knownTokens.get(canvas.id)
  const now = snapshot(canvas)
  knownTokens.set(canvas.id, now)
  if (!before || before.themes !== now.themes) return 'all'
  const changed = new Set<string>()
  for (const name of new Set([...before.values.keys(), ...now.values.keys()]))
    if (before.values.get(name) !== now.values.get(name)) changed.add(name)
  /* dependents, through either side's values: a token that stopped aliasing a changed one changed too */
  // Set iteration also visits aliases discovered along the way.
  for (const other of changed)
    for (const values of [before.values, now.values])
      for (const [name, text] of values) if (!changed.has(name) && text.includes(other)) changed.add(name)
  return changed
}

export type SharedChange = { tokens: true } | { componentId: string }

const render = frameThread<Parameters<typeof restyle>[0], ReturnType<typeof restyle>>(
  new URL('./legacyRestyleWorker.ts', import.meta.url),
)

interface Job {
  changes: LegacyChanges
  revision: number
  done?: Promise<void>
}

interface Delivery<V> {
  canvas(id: string): Canvas | undefined
  viewers(id: string): V[]
  streaming(id: string): boolean
  send(frame: Frame, to: V[], actor: Actor): void
  failed(id: string): void
}

// A move or deletion can change a frame's index between turns.
function frameAt(canvas: Canvas, id: string, index: number) {
  return canvas.frames[index]?.id === id ? canvas.frames[index] : canvas.frames.find((frame) => frame.id === id)
}

interface Input {
  frameId: string
  index: number
  document: FrameDocument
  version: symbol
}

function takeBatch(
  canvas: Canvas,
  pending: Map<string, number>,
  viewers: { sent: SentFrames }[],
  streaming: (id: string) => boolean,
) {
  const batch: Input[] = []
  const capture = frameSnapshots()
  let size = 0
  const deadline = performance.now() + 4
  for (const [frameId, index] of pending) {
    pending.delete(frameId)
    const frame = frameAt(canvas, frameId, index)
    if (frame && htmlLoaded(frame) && !streaming(frameId) && viewers.some((v) => v.sent.has(frameId))) {
      const document = capture(frame)
      batch.push({ frameId, index, document, version: htmlKey(frame) })
      size += documentSize(document)
    }
    // Yield even when most of the canvas is skipped, and always make progress on a large frame.
    if (batch.length >= 32 || size >= readBatchChars || performance.now() >= deadline) break
  }
  return batch
}

function workerSnapshot(canvas: Canvas, changes: LegacyChanges) {
  const resources = resourcesOf(canvas)
  return {
    changes,
    // Only the fields composeFrame reads. In particular, leave revision history behind.
    resources: {
      ...resources,
      components: resources.components.map(({ id, name, status, createdAt, template, css, head }) => ({
        id,
        name,
        status,
        createdAt,
        template,
        css,
        head,
      })),
    },
  }
}

let nextJobId = 0

/** One outstanding batch per room. A burst merges into one set of changes,
 * including a change that arrives while the worker is composing. Keep only ids
 * between turns. Revisit earlier frames after the ones already waiting. */
export function legacyRestyles<V extends { sent: SentFrames }>(delivery: Delivery<V>) {
  const jobs = new Map<string, Job>()

  async function drain(id: string, job: Job) {
    const pending = new Map<string, number>()
    const jobId = ++nextJobId
    let revision = 0
    let sentRevision = 0
    try {
      do {
        await nextTurn()
        const viewers = delivery.viewers(id)
        const canvas = delivery.canvas(id)
        if (!viewers.length || !canvas) return
        if (revision !== job.revision) {
          canvas.frames.forEach((frame, index) => pending.set(frame.id, index))
          revision = job.revision
        }
        const batch = takeBatch(canvas, pending, viewers, delivery.streaming)
        if (!batch.length) continue
        const input = { jobId, canvasId: id, documents: batch.map((item) => item.document) }
        // The first batch of a revision carries the styles. Later batches
        // reuse them, including when a large reply split the previous batch.
        let results = sentRevision === revision ? await render(input) : null
        if (!results && revision === job.revision) {
          sentRevision = revision
          results = await render({ ...input, snapshot: workerSnapshot(canvas, job.changes) })
          if (!results) throw new Error('Legacy restyle worker lost its snapshot')
        }
        // A newer shared change covers this batch too. Never send a stale
        // document or advance anyone's key for one we didn't send.
        if (!results || revision !== job.revision) continue
        if (delivery.canvas(id) !== canvas) return
        const current = delivery.viewers(id)
        if (!current.length) return
        for (const { frameId, index } of batch.slice(results.length)) pending.set(frameId, index)
        results.forEach((result, i) => {
          if (!result) return
          const { frameId, index, version } = batch[i]!
          const frame = frameAt(canvas, frameId, index)
          if (!frame || !htmlLoaded(frame) || delivery.streaming(frameId)) return
          if (htmlKey(frame) !== version) return
          const to = current.filter((viewer) => viewer.sent.has(frameId) && viewer.sent.get(frameId) !== result.key)
          if (!to.length) return
          delivery.send(withHtml(frame, result.html), to, result.actor)
          for (const viewer of to) viewer.sent.set(frameId, result.key)
        })
      } while (revision !== job.revision || pending.size)
    } catch (error) {
      // Rejoin for a fresh init instead of leaving stale styles or repeating
      // a failed worker's entire workload on the server thread.
      console.error('[room] legacy restyle failed', id, error)
      delivery.failed(id)
    } finally {
      jobs.delete(id)
      if (sentRevision)
        await render({ jobId, release: true }).catch((error: unknown) =>
          console.error('[room] restyle cleanup failed', error),
        )
    }
  }

  return (id: string, change: SharedChange, actor: Actor) => {
    if (!delivery.viewers(id).length) return
    const canvas = delivery.canvas(id)
    if (!canvas) return
    const names = 'tokens' in change ? changedTokens(canvas) : undefined
    if (names && names !== 'all' && !names.size) return
    const job: Job = jobs.get(id) ?? { changes: { components: new Map(), tokens: new Map() }, revision: 0 }
    const edit = { actor, order: ++job.revision }
    if ('componentId' in change) job.changes.components.set(change.componentId, edit)
    // A theme change reaches every document or component rule that reads a variable.
    else if (names === 'all') job.changes.tokens.set('var(', edit)
    else if (names) for (const name of names) job.changes.tokens.set(name, edit)
    if (!job.done) {
      jobs.set(id, job)
      job.done = detached(() => drain(id, job))
    }
    return job.done
  }
}
