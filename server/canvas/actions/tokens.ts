import type { PreparedRestyles } from '../components/tokenRestyle.ts'
import { env } from '../../env.ts'
import { restyleWork } from '../workBudget.ts'
import { afterCommit, atomic } from '../../db/writes/journal.ts'
import { store } from '../store.ts'
import * as thumbs from '../../render/thumbs.ts'
import { canvasSupplies } from '../frames/canvasFaces.ts'
import { deferRename } from '../../../shared/streamCommands.ts'
import type { TokenEdit, TokenResult } from '../../../shared/designTokens.ts'
import {
  TokenThemesError,
  createTokensIn,
  mayRestyle,
  restyledHtml,
  restylesNoFrame,
  setTokenThemesIn,
  setTokensIn,
  type RenameStep,
  type RestyleCause,
  type RestyleSource,
  type TokenStore,
} from '../../../shared/tokenCommands.ts'
import type { Actor, Frame } from '../../../shared/types.ts'
import { broadcast, logActivity, touch } from './effects.ts'
import { isFrameStreaming, memoryStreams, sharedSpan, rewindReveal } from './playback.ts'
import { broadcastComponent } from './componentEvents.ts'

/* ------------------------------------------------------------------ */
/* Design tokens: a canvas's named design values (shared/designTokens) */
/* — CSS custom properties frames use as var(--name). A change rewrites */
/* the managed block in every frame that names the token.              */
/* ------------------------------------------------------------------ */

/** The canvas's tokens as the token commands read and write them (shared/tokenCommands.ts):
 *  the store's, and the frames restyled with everything else a server write of a frame does. */
function tokenStoreOf(canvasId: string, actor: Actor, prepared?: PreparedRestyles): TokenStore {
  return {
    tokens: () => store.getTokens(canvasId),
    themes: () => store.getTokenThemes(canvasId),
    setTokens: (inputs, by) => void store.setTokens(canvasId, inputs, by),
    renameToken: (name, newName, by) => void store.renameToken(canvasId, name, newName, by),
    deleteToken: (name) => void store.deleteToken(canvasId, name),
    setThemes: (themes, by) => void store.setTokenThemes(canvasId, themes, by),
    renameTheme: (from, to, by) => void store.renameTokenTheme(canvasId, from, to, by),
    components: () => store.getCanvas(canvasId)?.components ?? [],
    /* a rename's revision of a definition: stored (and so given to a canvas actor that keeps
       the canvas's content) and told to the room, as any revision is */
    saveComponent: (def) => {
      store.saveComponent(canvasId, def)
      broadcastComponent(canvasId, def, actor)
    },
    restyleFrames: (cause) => restyleTokenFrames(canvasId, actor, cause, prepared),
  }
}

/** Rewrite every frame whose source the canvas's tokens (and, on a rename, the renames and the
 *  instance marks they moved) change (shared/tokenCommands.ts `restyledHtml`). An annotation
 *  write: nothing a reviewer signed off on moved, so sign-off stands and no version is filed.
 *  A frame the worker prepared (server/canvas/components/tokenRestyle.ts) is taken as it is; one it did not, small or
 *  streamed into, is handled from its current state. */
function restyleTokenFrames(canvasId: string, actor: Actor, cause: RestyleCause, prepared?: PreparedRestyles): number {
  const canvas = store.getCanvas(canvasId)
  if (!canvas) return 0
  const source = {
    components: canvas.components ?? [],
    supplies: canvasSupplies(canvas),
    leanFrames: env.DOOP_LEAN_FRAME_STORAGE,
  }
  if (restylesNoFrame(cause, source.supplies, source.leanFrames)) return 0
  const steps = 'renames' in cause ? cause.renames : []
  prepared?.nextPass()
  let changed = 0
  for (const frame of [...canvas.frames])
    if (restyleWork(() => restyleTokenFrame(canvasId, actor, frame, steps, source, prepared))) changed++
  return changed
}

/** One frame of `restyleTokenFrames`: rewritten and told to the room, or left (false). */
function restyleTokenFrame(
  canvasId: string,
  actor: Actor,
  frame: Frame,
  steps: readonly RenameStep[],
  source: RestyleSource,
  prepared?: PreparedRestyles,
): boolean {
  const renames = steps.map((step) => step.rename)
  /* an open append stream gets its block, and any rename, when it closes */
  if (deferRename(memoryStreams, frame.id, renames)) return false
  let html = prepared?.htmlOf(frame)
  if (html === undefined) {
    if (source.leanFrames && !mayRestyle(frame.html, renames, source.supplies)) return false
    html = restyledHtml(frame.html, steps, source)
  }
  if (html === null) return false
  /* read only where viewers are being shown the frame bit by bit: a large one is written out to be read */
  const prevHtml = isFrameStreaming(frame.id) ? frame.html : ''
  const updated = store.updateFrame(frame.id, { html }, actor.name, { annotation: true })
  if (!updated) return false
  prepared?.wrote(updated)
  afterCommit(() => thumbs.purge(frame.id))
  if (!rewindReveal(updated, () => sharedSpan(prevHtml, updated.html).prefix))
    broadcast(canvasId, { type: 'frame:updated', frame: updated, actor })
  return true
}

export function tokenSummary(results: TokenResult[], verb: string): string {
  const names = results.filter((r) => r.result !== 'error').map((r) => r.name)
  if (!names.length) return ''
  return names.length <= 3
    ? `${verb} the design token${names.length > 1 ? 's' : ''} ${names.join(', ')}`
    : `${verb} ${names.length} design tokens`
}

/** What every token write that landed tells the canvas: the room, the activity feed (with
 *  how many frames it restyled) and the canvas's last touch. */
/** canvas-actors: the canvas's tokens as they are now, told to the room alone (an actor
 *  canvas's commit whose answer was lost: what changed them is not known). */
export function tellTokens(canvasId: string, actor: Actor) {
  broadcast(canvasId, {
    type: 'tokens',
    tokens: store.getTokens(canvasId),
    themes: store.getTokenThemes(canvasId),
    actor,
  })
}

export function announceTokens(canvasId: string, actor: Actor, summary: string, restyled: number) {
  broadcast(canvasId, {
    type: 'tokens',
    tokens: store.getTokens(canvasId),
    themes: store.getTokenThemes(canvasId),
    actor,
  })
  logActivity(
    canvasId,
    actor,
    restyled ? `${summary} (${restyled} frame${restyled === 1 ? '' : 's'} restyled)` : summary,
  )
  touch(canvasId, actor)
}

/** Add tokens; one result per entry, errors in-band so a batch with one bad
 *  entry still lands the rest (shared/tokenCommands.ts `createTokensIn`). Returns
 *  undefined when the canvas is missing. */
export const createTokens = atomic(function createTokens(
  canvasId: string,
  inputs: unknown[],
  actor: Actor,
  prepared?: PreparedRestyles,
): TokenResult[] | undefined {
  if (!store.getCanvas(canvasId)) return undefined
  const batch = createTokensIn(tokenStoreOf(canvasId, actor, prepared), inputs, actor.name)
  if (batch.touched) announceTokens(canvasId, actor, tokenSummary(batch.results, 'added'), batch.restyled)
  return batch.results
})

/** Change, rename or delete tokens by name, in order; one result per entry
 *  (shared/tokenCommands.ts `setTokensIn`). Every frame naming a changed token is
 *  restyled before this returns. */
export const setTokens = atomic(function setTokens(
  canvasId: string,
  edits: TokenEdit[],
  actor: Actor,
  prepared?: PreparedRestyles,
): TokenResult[] | undefined {
  if (!store.getCanvas(canvasId)) return undefined
  const batch = setTokensIn(tokenStoreOf(canvasId, actor, prepared), edits, actor.name)
  if (batch.touched) announceTokens(canvasId, actor, tokenSummary(batch.results, 'changed'), batch.restyled)
  return batch.results
})

export { TokenThemesError }

/** Replace the canvas's token themes (order included): a theme that leaves
 *  takes its values with it, and every frame is restyled
 *  (shared/tokenCommands.ts `setTokenThemesIn`). Throws `TokenThemesError` on bad
 *  input with a message for the caller's error channel. */
export const setTokenThemes = atomic(function setTokenThemes(
  canvasId: string,
  themes: unknown,
  actor: Actor,
  renames: unknown = [],
  prepared?: PreparedRestyles,
): string[] | undefined {
  if (!store.getCanvas(canvasId)) return undefined
  const outcome = setTokenThemesIn(tokenStoreOf(canvasId, actor, prepared), themes, renames, actor.name)
  if (!outcome.changed) return outcome.themes
  const names = outcome.themes
  announceTokens(
    canvasId,
    actor,
    `set the token themes to ${names.length ? names.join(', ') : 'none'}`,
    outcome.restyled,
  )
  return names
})
