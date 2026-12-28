/**
 * What a canvas's actor holds, read-only: each frame's version, the size of its
 * HTML and the form it is stored in (component instances as references, or written out),
 * and how many components, revisions and tokens it keeps.
 *
 * Runs against the Durable Actors project this process is configured for (DURABLE_ACTORS_CONTROL_PLANE_URL and
 * DURABLE_ACTORS_API_KEY, from the environment or .env) and asks only the actor's read operations
 * (`index`, `frames`), the ones the server itself uses; nothing is written.
 *
 *   bun run actors:inspect <canvasId>             the frames, one line each
 *   bun run actors:inspect <canvasId> <frameId>   one frame's HTML as stored
 */

import { actors } from '../server/canvas/actor/actorClient.ts'
import type { ActorFrame, CanvasContent, FramesIndex } from '../actors/actor.ts'

/** HTML characters asked for in one `frames` call: an answer much larger does not come back. */
const READ_BATCH_LENGTH = 4_000_000

const [canvasId, frameId] = process.argv.slice(2)
if (!canvasId) {
  console.error('usage: bun run actors:inspect <canvasId> [frameId]')
  process.exit(1)
}
if (!process.env.DURABLE_ACTORS_CONTROL_PLANE_URL || !process.env.DURABLE_ACTORS_API_KEY) {
  console.error(
    'DURABLE_ACTORS_CONTROL_PLANE_URL and DURABLE_ACTORS_API_KEY are not set: which Durable Actors project is this for?',
  )
  process.exit(1)
}

const actor = actors.CanvasActor.get(canvasId)
const index = (await actor.index()) as FramesIndex

if (frameId) {
  const frame = (await actor.frame(frameId)) as ActorFrame | null
  if (!frame) {
    console.error(`the actor of ${canvasId} holds no frame ${frameId}`)
    process.exit(1)
  }
  process.stdout.write(`${frame.html}\n`)
  await finish()
}

const frames: ActorFrame[] = []
for (const ids of batches(index.frames)) frames.push(...((await actor.frames(ids)) as ActorFrame[]))

const count = (html: string, needle: string) => html.split(needle).length - 1
console.log(`canvas ${canvasId}: revision ${index.revision}, ${index.frames.length} frames`)
console.table(
  frames.map((frame) => ({
    id: frame.id,
    name: frame.name,
    page: frame.pageId ?? '',
    chars: frame.html.length,
    references: count(frame.html, '<doop-use '),
    writtenOut: count(frame.html, ' data-doop-instance="'),
    mains: count(frame.html, ' data-doop-component="'),
    approval: frame.approval?.status ?? '',
    updatedAt: new Date(frame.updatedAt).toISOString(),
    updatedBy: frame.updatedBy,
  })),
)
const total = frames.reduce((sum, frame) => sum + frame.html.length, 0)
console.log(`${total.toLocaleString('en')} characters of HTML in ${frames.length} frames`)
await printContent()
await finish()

/** Exit once everything printed has left the process: output to a pipe is written in the
 *  background, and exiting first cuts a large frame short. The exit is needed all the same,
 *  since the actor client keeps the process alive. */
async function finish(): Promise<never> {
  await new Promise<void>((resolve) => process.stdout.write('', () => resolve()))
  process.exit(0)
}

/** What the frames are rendered from, where the actor keeps it. */
async function printContent() {
  const content = (await actor.content()) as CanvasContent
  const chars = (entries: readonly { length: number }[]) =>
    entries.reduce((sum, entry) => sum + entry.length, 0).toLocaleString('en')
  console.log(
    `${content.components.length} components (${chars(content.components)} characters), ` +
      `${content.revisions.length} earlier revisions (${chars(content.revisions)} characters), ` +
      `${content.tokens.length} tokens, ` +
      `settings: ${Object.keys(content.settings).join(', ') || 'none'}`,
  )
}

function batches(entries: FramesIndex['frames']): string[][] {
  const out: string[][] = []
  let size = Infinity
  for (const entry of entries) {
    if (size + entry.htmlLength > READ_BATCH_LENGTH) {
      out.push([])
      size = 0
    }
    out.at(-1)!.push(entry.id)
    size += entry.htmlLength
  }
  return out
}
