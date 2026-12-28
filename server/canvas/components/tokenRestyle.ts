import { isDeepStrictEqual } from 'node:util'
import { markRenderRev, type ComponentDef } from '../../../shared/components.ts'
import type { CanvasSupplies } from '../../../shared/frameCommands.ts'
import type { Canvas, Frame } from '../../../shared/types.ts'
import { restylesNoFrame, runTokenCommand, type TokenCommand } from '../../../shared/tokenCommands.ts'
import { streamState } from '../actions/playback.ts'
import { sameDefinitions } from '../actor/actorRender.ts'
import { requireFeeder } from '../actor/actorWriters.ts'
import { chunksBySize } from '../../lib/chunks.ts'
import { canvasSupplies } from '../frames/canvasFaces.ts'
import { env } from '../../env.ts'
import { CanvasBusyError } from '../frames/frameChange/change.ts'
import type { RestylePass } from '../frames/frameChange/restyleFrames.ts'
import { runJob } from '../frames/frameChange/run.ts'
import { documentSize, frameSnapshots, readBatchChars, type FrameDocument } from '../frames/frameSnapshot.ts'
import { WORKER_THRESHOLD } from '../frames/frameThread.ts'
import { htmlKey, htmlLoaded, loadedHtmlLength } from '../frames/frameHtml.ts'
import { store } from '../store.ts'
import { keepThemes, moveTheme, upsertTokens } from './tokenState.ts'
import { chargeWorkerWork } from '../workBudget.ts'

/** The journal exposes writes immediately. Run the shared command on private data to
 * find what each pass will read, without holding a live mutation across an await. */
function plan(command: TokenCommand, defs: ComponentDef[], before: CanvasSupplies) {
  const components = [...defs]
  const tokens = structuredClone([...before.tokens])
  let themes = [...before.themes]
  const passes: RestylePass[] = []
  const leanFrames = env.DOOP_LEAN_FRAME_STORAGE
  runTokenCommand(
    {
      tokens: () => tokens,
      themes: () => themes,
      components: () => components,
      setTokens: (inputs, by) => upsertTokens(tokens, inputs, by, 0),
      renameToken(name, newName) {
        tokens.find((token) => token.name === name)!.name = newName
      },
      deleteToken(name) {
        tokens.splice(
          tokens.findIndex((token) => token.name === name),
          1,
        )
      },
      setThemes(names, by) {
        themes = names
        keepThemes(tokens, names, by, 0)
      },
      renameTheme(from, to, by) {
        themes = themes.map((theme) => (theme === from ? to : theme))
        moveTheme(tokens, from, to, by, 0)
      },
      saveComponent(def) {
        const at = components.findIndex((other) => other.id === def.id)
        markRenderRev(def, components[at])
        components[at] = def
      },
      restyleFrames(cause) {
        const supplies = { ...before, tokens, themes }
        if (!restylesNoFrame(cause, supplies, leanFrames)) {
          // Non-lean theme changes can restyle once before themes are dropped and again after.
          passes.push({
            steps: 'renames' in cause ? cause.renames : [],
            source: { components: [...components], supplies: structuredClone(supplies), leanFrames },
          })
        }
        return 0
      },
    },
    command,
  )
  return passes
}

/** One frame as the worker restyled it: its HTML after each pass, null where the pass leaves it. */
interface Restyled {
  /** the version of the frame the next pass starts from */
  from: symbol
  passes: (string | null)[]
}

/** What each pass of a token write makes of the frames, worked out ahead of the write. */
export class PreparedRestyles {
  private readonly restyled: Map<string, Restyled>
  private pass = -1

  constructor(restyled: Map<string, Restyled>) {
    this.restyled = restyled
  }

  nextPass() {
    this.pass++
  }

  /** The frame's HTML after this pass, null where the pass leaves it, and undefined for a frame that is not as the
   *  worker read it. */
  htmlOf(frame: Frame): string | null | undefined {
    const ready = this.restyled.get(frame.id)
    if (ready?.from === htmlKey(frame)) return ready.passes[this.pass]
    /* the passes after this one were made from the version the worker read too */
    this.restyled.delete(frame.id)
    return undefined
  }

  /** The frame now holds what `htmlOf` answered, and the next pass starts from there. */
  wrote(frame: Frame) {
    const ready = this.restyled.get(frame.id)
    if (ready) ready.from = htmlKey(frame)
  }
}

/** how often the whole canvas is worked out anew because its tokens, fonts or components changed */
const ATTEMPTS = 3
/** how often what changed in the frames meanwhile is caught up with: far less each time, unless a large frame is
 *  saved over and over */
const ROUNDS = 10

/**
 * Run a token write whose restyle takes heavy work with that work done: `commit` is handed what the worker made of
 * the frames, and is called in the same turn that found all of it current. This thread never restyles more than a
 * worker is worth starting for, not even where the canvas keeps changing: then nothing is written (`CanvasBusyError`).
 */
export function withTokenRestyles<T>(
  canvasId: string,
  command: TokenCommand,
  commit: (prepared?: PreparedRestyles) => T,
): T | Promise<T> {
  const canvas = store.getCanvas(canvasId)
  if (!canvas?.frames.length || !worthAWorker(canvas.frames)) return commit()
  const passes = plan(command, [...(canvas.components ?? [])], canvasSupplies(canvas))
  return passes.length ? prepared(canvasId, command, commit) : commit()
}

async function prepared<T>(canvasId: string, command: TokenCommand, commit: (prepared?: PreparedRestyles) => T) {
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const canvas = store.getCanvas(canvasId)
    if (!canvas) return commit()
    const defs = [...(canvas.components ?? [])]
    const supplies = structuredClone(canvasSupplies(canvas))
    const stands = () =>
      store.canvasIfLoaded(canvasId) === canvas &&
      sameDefinitions(canvas.components ?? [], defs) &&
      isDeepStrictEqual(canvasSupplies(canvas), supplies)
    const restyled = await restyle(canvas, plan(command, defs, supplies), stands)
    if (restyled && stands()) return commit(new PreparedRestyles(restyled))
  }
  throw new CanvasBusyError()
}

/** Restyle the canvas's frames on the worker until all of them are current, but for so little that the write may do
 *  it itself. Answers nothing once the passes no longer stand. */
async function restyle(canvas: Canvas, passes: RestylePass[], stands: () => boolean) {
  const restyled = new Map<string, Restyled>()
  /* a frame being streamed into takes the change when its stream closes */
  const behind = () =>
    canvas.frames.filter((frame) => !streamState(frame.id) && restyled.get(frame.id)?.from !== htmlKey(frame))
  for (let round = 0, frames = behind(); worthAWorker(frames); round++, frames = behind()) {
    if (round === ROUNDS) throw new CanvasBusyError()
    const capture = frameSnapshots()
    const documents = frames.map((frame) => ({ id: frame.id, from: htmlKey(frame), document: capture(frame) }))
    for (const batch of chunksBySize(documents, ({ document }) => documentSize(document), readBatchChars)) {
      for (let at = 0; at < batch.length;) {
        const rest = batch.slice(at)
        const done = await restyleDocuments(canvas.id, passes, rest)
        done.forEach((after, i) => restyled.set(rest[i]!.id, { from: rest[i]!.from, passes: after }))
        at += done.length
        requireFeeder(canvas.id, 'a token restyle')
        if (!stands()) return undefined
      }
    }
  }
  return restyled
}

async function restyleDocuments(canvasId: string, passes: RestylePass[], documents: { document: FrameDocument }[]) {
  const input = { canvasId, passes, documents: documents.map(({ document }) => document) }
  const reply = await runJob('restyleFrames', input, 'agent')
  if (!reply.ok) throw new Error(reply.message)
  chargeWorkerWork(reply.output)
  return reply.output.frames
}

function worthAWorker(frames: readonly Frame[]): boolean {
  let size = 0
  return frames.some((frame) => htmlLoaded(frame) && (size += loadedHtmlLength(frame)) >= WORKER_THRESHOLD)
}
