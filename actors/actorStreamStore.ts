import { prepareChunk } from '../shared/framePipeline.ts'
import type { StreamCommandStore } from '../shared/streamCommands.ts'
import { ActorCommandStore } from './actorCommandStore.ts'

/**
 * A canvas actor's SQLite as the stream commands read and write it (shared/streamCommands.ts):
 * the frame commands' store (actors/actorCommandStore.ts), whose `streams` rows keep each open
 * stream beside its frame, and the pass that expands a chunk's uses as it arrives, as the server
 * runs it (server/canvas/actions/streams.ts `streamHost`). Synchronous; it opens no transaction, whoever
 * runs the command does.
 */
export class ActorStreamStore extends ActorCommandStore implements StreamCommandStore {
  prepareChunk(piece: string, soFar: string, by: string) {
    return prepareChunk(this, piece, soFar, by)
  }
}
