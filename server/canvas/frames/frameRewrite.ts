import { parse, serialize } from 'parse5'
import type { Surface } from '../../../shared/inlineData.ts'
import { RenderCache } from '../../../shared/renderCache.ts'
import type { Actor, Frame } from '../../../shared/types.ts'
import { memoryStreams } from '../actions/playback.ts'
import { FrameVersionConflict } from '../canvasWrites.ts'
import { changedMarkup } from './changedMarkup.ts'
import { compactFrameHtml } from '../components/componentActions.ts'
import { authorOf, contentOf, hasSeen, noteReplacedBy } from './contentVersion.ts'
import { CanvasBusyError } from './frameChange/change.ts'
import type { ReadOptions } from './frameChange/readFrame.ts'
import { isLargeFrame } from './frameChange/size.ts'
import { loadedHtmlLength } from './frameHtml.ts'
import { agentFrameAtHand } from './framePatch.ts'
import { refuseWhileTyping } from './frameInUse.ts'
import { readFrame } from './frameRead.ts'
import { WORKER_THRESHOLD } from './frameThread.ts'
import { WriteRefusedError } from '../../lib/writeRefusal.ts'

/**
 * An agent's rewrite of a whole frame lands only on the design the agent has read. When the frame's HTML has changed
 * since, nothing is written and the agent is told what changed, also where the change was made under its own name: two
 * sessions of one agent cannot be told apart. An agent that gives no version is let write over its own work only.
 * Nothing is merged, and no element of the new document is taken for one of the old: an element keeps its id where the
 * agent sends that id back.
 */

export interface Rewriter {
  actor: Actor
  surface: Surface
  /** the version the agent was given with the design (`versionRead`), as it sends it back */
  version?: string
}

/** Frames as agents read them, to tell an agent what has changed in one since. */
const read = new RenderCache<string>(16 * 1024 * 1024, 500)
const readKey = (frame: Frame, version: string) => `${frame.id}@${version}`

/** The version to give an agent with what it is told of a frame's design. Asked for before that is worked out: a
 *  change made meanwhile is not in the answer. */
export const versionRead = (frame: Frame) => String(frame.updatedAt)

/** A frame's design as an agent reads it, with its version. */
export async function readDesign(frame: Frame, options: ReadOptions = {}) {
  const version = versionRead(frame)
  const design = await readFrame(frame, options)
  if (!options.rendered) read.read(readKey(frame, version), () => design.html)
  return { ...design, version }
}

/** Runs `write`, which replaces the frame's HTML while the frame is still at the version it is given. Throws a
 *  `WriteRefusedError` when that would overwrite something the agent has not seen. */
export function rewriteFrame<Result>(
  frame: Frame,
  rewriter: Rewriter,
  write: (ifUpdatedAt: number) => Promise<Result>,
): Promise<Result> {
  const refuse = (now: Frame) => {
    /* before what the agent has not seen: it would read a text that is still being typed */
    refuseWhileTyping(now)
    refuseUnseen(now, rewriter)
  }
  return writeAtVersion(frame, refuse, async (ifUpdatedAt) => {
    const written = await write(ifUpdatedAt)
    noteReplacedBy(frame, rewriter.actor, ifUpdatedAt)
    return written
  })
}

const ATTEMPTS = 3

/** Runs `write` at the version the frame is at. When something else is written first, a move of the frame among them,
 *  `refuse` looks at the frame again: it throws where `write` must not be made any more. */
export async function writeAtVersion<Result>(
  frame: Frame,
  refuse: (now: Frame) => void,
  write: (ifUpdatedAt: number) => Promise<Result>,
): Promise<Result> {
  let target = frame
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    refuse(target)
    try {
      return await write(target.updatedAt)
    } catch (error) {
      if (!(error instanceof FrameVersionConflict)) throw error
      target = error.frame
    }
  }
  throw new CanvasBusyError()
}

function refuseUnseen(frame: Frame, { actor, surface, version }: Rewriter) {
  /* an empty frame is there to be written into */
  if (!loadedHtmlLength(frame)) return
  const author = !version || isStreaming(actor, frame) ? authorOf(actor) : undefined
  if (hasSeen(frame, version ? Number(version) : 0, author)) return
  const { writer, author: lastAuthor } = contentOf(frame)
  const readTool = surface === 'mcp' ? 'get_frame' : 'get_frame_html'
  const readAgain = `Read the frame with ${readTool}, keep what others changed, and send your HTML with the version it gives. For a small change use edit_frame_html instead.`
  /* none given, or one this frame never had */
  if (!version || !(Number(version) <= frame.updatedAt))
    throw new WriteRefusedError(
      `Refused, nothing was written: a frame that others have worked on (last ${writer}) is only replaced with the version you read. ${readAgain}`,
    )
  const change = changeSince(frame, version)
  if (change === 'none') return
  /* another session of the same agent, or a small edit of this one */
  const own = lastAuthor === authorOf(actor) ? 'was changed under your own name' : `was changed by ${writer}`
  const refused = `Refused, nothing was written: this frame ${own} after the version you read.`
  throw new WriteRefusedError(
    change
      ? `${refused}\nIt had: ${change.was}\nIt now has: ${change.now}\nKeep that change in your HTML and send it with version "${frame.updatedAt}". For a small change use edit_frame_html instead.`
      : `${refused} ${readAgain}`,
  )
}

/** Is this agent streaming a design into the frame, which it may start over? */
function isStreaming(actor: Actor, frame: Frame) {
  const open = memoryStreams.stream(frame.id)
  return !!open && authorOf(open.actor) === authorOf(actor)
}

/** The longest change quoted in a refusal, in characters. */
const MAX_QUOTED = 1000

/** What has changed in a frame since an agent read it at `version`; undefined where that cannot be said in a few words
 *  or is not known. */
function changeSince(frame: Frame, version: string) {
  const was = read.get(readKey(frame, version))
  if (was === undefined) return undefined
  /* a large frame that would have to be written out for this is not looked into */
  const now = isLargeFrame(frame) ? agentFrameAtHand(frame)?.html : compactFrameHtml(frame)
  if (now === undefined) return undefined
  if (now === was) return 'none'
  if (Math.max(was.length, now.length) > WORKER_THRESHOLD) return undefined
  /* a browser writes the whole document out its own way when it saves an edit */
  const [before, after] = [serialize(parse(was)), serialize(parse(now))]
  return before === after ? 'none' : changedMarkup(before, after, MAX_QUOTED)
}
