import type { ComponentDef } from '../shared/components.ts'
import type { DesignToken } from '../shared/designTokens.ts'
import type { FrameFields } from '../shared/frameFields.ts'
import { libraryTokenInputs, libraryTokensMissing, type AttachedLibrary } from '../shared/libraryCommands.ts'
import { createTokensIn } from '../shared/tokenCommands.ts'
import type { SqlDatabase } from './actor-db/rows.ts'
import { THEMES_KEY, type CommandSettings } from './actorCommandStore.ts'
import { ActorTokenStore, type RestyledFrame } from './actorTokenStore.ts'
import type { WriteStoreOptions } from './actorWriteStore.ts'

/** What a carry did: the tokens it created, by name, and the frames their restyle rewrote. */
export interface LibraryCarry {
  created: string[]
  restyled: RestyledFrame[]
}

/** Told of each row a carry is about to write, before it writes it: the tokens it creates, the
 *  themes it may declare, and each frame its restyle rewrites. */
export type BeforeCarryWrite = (kind: 'token' | 'setting' | 'frame', id: string) => void

/** The token store a carry writes through: a frame it restyles is announced before it is written. */
class CarryTokenStore extends ActorTokenStore {
  private readonly beforeWrite: BeforeCarryWrite

  constructor(
    db: SqlDatabase,
    canvasId: string,
    settings: CommandSettings,
    options: WriteStoreOptions,
    now: () => number,
    beforeWrite: BeforeCarryWrite,
  ) {
    super(db, canvasId, settings, options, now)
    this.beforeWrite = beforeWrite
  }

  override updateFrame(frame: FrameFields, html?: { html: string; stored: string }): void {
    this.beforeWrite('frame', frame.id)
    super.updateFrame(frame, html)
  }
}

/**
 * The library's tokens that components a command took up name, created in the canvas actor's
 * SQLite where the canvas lacks them, as the server's carry creates them
 * (server/canvas/actions.ts `carryLibraryTokens`, the rule in shared/libraryCommands.ts): from the
 * tokens the server attached (`LibraryAttachment.tokens`), aliases after what they read, through
 * the same create-tokens batch, frames restyled as any token write restyles them (answered:
 * with lean storage off a frame holds its token block, and takes the new tokens). Inside the
 * command's transaction, so the definitions and their tokens land together, stamped by the
 * host's clock.
 *
 * The token store reads the definitions as this transaction has them, not the ones the actor
 * holds (it is given none): the command may have saved some, and what the actor holds must stay
 * as it was until a commit says otherwise.
 */
export function carryLibraryTokensIn(
  db: SqlDatabase,
  canvasId: string,
  settings: CommandSettings,
  by: string,
  { budget, otherLimits }: WriteStoreOptions,
  have: readonly DesignToken[],
  defs: readonly ComponentDef[],
  library: AttachedLibrary | undefined,
  now: () => number,
  beforeWrite: BeforeCarryWrite = () => {},
): LibraryCarry {
  const none = { created: [], restyled: [] }
  if (!library || !defs.length) return none
  const missing = libraryTokensMissing(have, defs, library.tokensOf)
  if (!missing.length) return none
  for (const token of missing) beforeWrite('token', token.name)
  beforeWrite('setting', THEMES_KEY)
  const tokens = new CarryTokenStore(db, canvasId, settings, { budget, otherLimits }, now, beforeWrite)
  const batch = createTokensIn(tokens, libraryTokenInputs(missing), by)
  return {
    created: batch.results.flatMap((result) => (result.result === 'created' ? [result.name] : [])),
    restyled: [...tokens.restyled.values()],
  }
}
