import type { ComponentDef } from '../shared/components.ts'
import type { DesignToken } from '../shared/designTokens.ts'
import type { FrameFields } from '../shared/frameFields.ts'
import { libraryTokenInputs, libraryTokensMissing, type AttachedLibrary } from '../shared/libraryCommands.ts'
import { createTokensIn } from '../shared/tokenCommands.ts'
import type { SqlDatabase } from './actor-db/rows.ts'
import { THEMES_KEY, type CommandSettings } from './actorCommandStore.ts'
import { ActorTokenStore, type RestyledFrame } from './actorTokenStore.ts'
import type { WriteStoreOptions } from './actorWriteStore.ts'

export interface LibraryCarry {
  created: string[]
  restyled: RestyledFrame[]
}

/** Told of each row a carry is about to write, before it writes it: the tokens it creates, the
 *  themes it may declare, and each frame its restyle rewrites. */
export type BeforeCarryWrite = (kind: 'token' | 'setting' | 'frame', id: string) => void

class CarryTokenStore extends ActorTokenStore {
  private readonly beforeWrite: BeforeCarryWrite

  constructor(
    db: SqlDatabase,
    canvasId: string,
    settings: CommandSettings,
    options: WriteStoreOptions,
    beforeWrite: BeforeCarryWrite,
  ) {
    super(db, canvasId, settings, options)
    this.beforeWrite = beforeWrite
  }

  override updateFrame(frame: FrameFields, html?: { html: string; stored: string }): void {
    this.beforeWrite('frame', frame.id)
    super.updateFrame(frame, html)
  }
}

/**
 * Import tokens in the definitions' transaction. Read definitions from SQLite because the actor cache cannot
 * reflect uncommitted changes.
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
  const tokens = new CarryTokenStore(db, canvasId, settings, { budget, otherLimits }, beforeWrite)
  const batch = createTokensIn(tokens, libraryTokenInputs(missing), by, now())
  return {
    created: batch.results.flatMap((result) => (result.result === 'created' ? [result.name] : [])),
    restyled: [...tokens.restyled.values()],
  }
}
