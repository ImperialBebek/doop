import { prepareChunk } from '../shared/framePipeline.ts'
import type { StreamCommandStore } from '../shared/streamCommands.ts'
import { ActorCommandStore } from './actorCommandStore.ts'

export class ActorStreamStore extends ActorCommandStore implements StreamCommandStore {
  prepareChunk(piece: string, soFar: string, by: string, base: string) {
    return prepareChunk(this, piece, soFar, by, base)
  }
}
