import type { PreparedRestyles } from '../components/tokenRestyle.ts'
import { env } from '../../env.ts'
import { restyleWork } from '../workBudget.ts'
import { frameFields } from '../frames/frameHtml.ts'
import { atomic } from '../../db/writes/journal.ts'
import { store } from '../store.ts'
import { canvasSupplies } from '../frames/canvasFaces.ts'
import { annotatedFields } from '../../../shared/frameFields.ts'
import { deferRename } from '../../../shared/streamCommands.ts'
import type { TokenEdit, TokenResult } from '../../../shared/designTokens.ts'
import {
  TokenThemesError,
  restyledFrame,
  runTokenCommand,
  type TokenCommand,
  type TokenCommandOutcome,
  type TokenStore,
} from '../../../shared/tokenCommands.ts'
import type { Actor } from '../../../shared/types.ts'
import { fileAnnotation } from './annotate.ts'
import { broadcast, logActivity, touch } from './effects.ts'
import { memoryStreams } from './playback.ts'
import { broadcastComponent } from './componentEvents.ts'

/* ------------------------------------------------------------------ */
/* Design tokens: a canvas's named design values (shared/designTokens) */
/* — CSS custom properties frames use as var(--name). A change rewrites */
/* the managed block in every frame that names the token.              */
/* ------------------------------------------------------------------ */

/** The canvas's tokens as the token commands read and write them (shared/tokenCommands.ts):
 *  the store's, and the frames restyled with everything else a server write of a frame does.
 *  A frame the worker prepared (server/canvas/components/tokenRestyle.ts) is taken as it is; one it did not, small or
 *  streamed into, is handled from its current state. */
function tokenStoreOf(canvasId: string, actor: Actor, prepared?: PreparedRestyles): TokenStore {
  const canvas = store.getCanvas(canvasId)!
  return {
    tokens: () => store.getTokens(canvasId),
    themes: () => store.getTokenThemes(canvasId),
    keepTokens: (tokens, themes) => void store.setTokens(canvasId, tokens, themes),
    components: () => canvas.components ?? [],
    /* a rename's revision of a definition: stored (and so given to a canvas actor that keeps
       the canvas's content) and told to the room, as any revision is */
    saveComponent(def) {
      store.saveComponent(canvasId, def)
      broadcastComponent(canvasId, def, actor)
    },
    restyleSource: () => ({
      components: canvas.components ?? [],
      supplies: canvasSupplies(canvas),
      leanFrames: env.DOOP_LEAN_FRAME_STORAGE,
    }),
    framesFor() {
      prepared?.nextPass()
      return canvas.frames.map((frame) => frame.id)
    },
    deferRename: (frameId, renames) => deferRename(memoryStreams, frameId, renames),
    htmlAfter: (frameId, pass) =>
      restyleWork(() => {
        const frame = store.getFrame(frameId)!
        const ready = prepared?.htmlOf(frame)
        return ready === undefined ? restyledFrame(frame.html, pass) : ready
      }),
    annotateFrame: (frameId, html) =>
      restyleWork(() => {
        const frame = store.getFrame(frameId)!
        fileAnnotation(frame, { fields: annotatedFields(frameFields(frame)), html }, { actor, restyled: true })
        prepared?.wrote(frame)
      }),
  }
}

/** The canvas's tokens as they are now, told to the room alone: all there is to say of an actor
 *  canvas's commit whose answer was lost, since what changed them is not known. */
export function tellTokens(canvasId: string, actor: Actor) {
  broadcast(canvasId, {
    type: 'tokens',
    tokens: store.getTokens(canvasId),
    themes: store.getTokenThemes(canvasId),
    actor,
  })
}

/** What a token command that wrote something tells the canvas, whichever host ran it: the
 *  room, the activity feed (with how many frames it restyled) and the canvas's last touch. */
export function announceTokens(canvasId: string, actor: Actor, outcome: TokenCommandOutcome) {
  const summary = outcome.ok && tokenSummary(outcome)
  if (!summary) return
  tellTokens(canvasId, actor)
  const { restyled } = outcome
  const frames = restyled ? ` (${restyled} frame${restyled === 1 ? '' : 's'} restyled)` : ''
  logActivity(canvasId, actor, summary + frames)
  touch(canvasId, actor)
}

/** What the command did, in the activity feed's words; empty when it wrote nothing. */
function tokenSummary(outcome: Extract<TokenCommandOutcome, { ok: true }>): string {
  if (outcome.type === 'set-token-themes')
    return outcome.changed ? `set the token themes to ${outcome.themes.join(', ') || 'none'}` : ''
  const verb = outcome.type === 'create-tokens' ? 'added' : 'changed'
  const names = outcome.results.filter((r) => r.result !== 'error').map((r) => r.name)
  if (!names.length) return ''
  return names.length <= 3
    ? `${verb} the design token${names.length > 1 ? 's' : ''} ${names.join(', ')}`
    : `${verb} ${names.length} design tokens`
}

/** Run a token command on the canvas as the server keeps it, and say what it did. Undefined
 *  when the canvas is missing. */
export const runTokens = atomic(function runTokens(
  canvasId: string,
  command: TokenCommand,
  actor: Actor,
  prepared?: PreparedRestyles,
): TokenCommandOutcome | undefined {
  if (!store.getCanvas(canvasId)) return undefined
  const outcome = runTokenCommand(tokenStoreOf(canvasId, actor, prepared), command)
  announceTokens(canvasId, actor, outcome)
  return outcome
})

function resultsOf(outcome: TokenCommandOutcome | undefined): TokenResult[] | undefined {
  return outcome && 'results' in outcome ? outcome.results : undefined
}

export function createTokens(canvasId: string, tokens: unknown[], actor: Actor) {
  return resultsOf(runTokens(canvasId, { type: 'create-tokens', tokens, by: actor.name }, actor))
}

export function setTokens(canvasId: string, edits: TokenEdit[], actor: Actor) {
  return resultsOf(runTokens(canvasId, { type: 'set-tokens', edits, by: actor.name }, actor))
}

/** Throws `TokenThemesError` on a list the command refuses. */
export function setTokenThemes(canvasId: string, themes: unknown, actor: Actor, renames: unknown = []) {
  const outcome = runTokens(canvasId, { type: 'set-token-themes', themes, renames, by: actor.name }, actor)
  if (outcome && !outcome.ok) throw new TokenThemesError(outcome.themes)
  return outcome && 'themes' in outcome ? outcome.themes : undefined
}

export { TokenThemesError }
