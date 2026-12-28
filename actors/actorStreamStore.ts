import type { ComponentIssue } from '../shared/components.ts'
import { withCanvasSupplies } from '../shared/frameCommands.ts'
import { dedupeIssues, prepareChunk, prepareFrameDocument, type PrepareOptions } from '../shared/framePipeline.ts'
import type { StreamCommandStore } from '../shared/streamCommands.ts'
import { ActorCommandStore } from './actorCommandStore.ts'

/**
 * A canvas actor's SQLite as the stream commands read and write it (shared/streamCommands.ts):
 * the frame commands' store (actors/actorCommandStore.ts), whose `streams` rows keep each open
 * stream beside its frame, and the two passes of the write pipeline a stream's chunks and its
 * settling are prepared with, as the server runs them (server/canvas/actions.ts `streamHost`): a
 * chunk's uses expanded as it arrives, and the whole-document pass any write gets, finished
 * with what the canvas supplies. Synchronous; it opens no transaction, whoever runs the
 * command does.
 */
export class ActorStreamStore extends ActorCommandStore implements StreamCommandStore {
  prepareChunk(piece: string, soFar: string, by: string) {
    return prepareChunk(this, piece, soFar, by)
  }

  prepareWhole(
    frameId: string,
    html: string,
    prior: string,
    by: string,
    carried: readonly ComponentIssue[],
    options: PrepareOptions = {},
  ) {
    const supplies = this.supplies()
    const prepared = prepareFrameDocument(
      this,
      frameId,
      html,
      by,
      prior,
      (composed) => withCanvasSupplies(composed, supplies),
      options,
    )
    return { ...prepared, issues: dedupeIssues([...carried, ...prepared.issues]) }
  }
}
