import { actors } from './actorClient.ts'
import type { ConfigureOptions, ConfigureResult, DryRunSettings, HeldEditSettings } from '../../../actors/actor.ts'

/**
 * The settings a browser's edit runs with in a canvas actor that writes its canvas
 * (.context/plans/actor-owns-writes.md, step 5b), handed over by this server.
 *
 * On an actor canvas (server/canvas/actor/actorFrames.ts), a browser's edit arrives at
 * the actor alone, as a socket message that carries no settings, and the actor runs it as the
 * `write-frame` command the app API's save runs (`CanvasActor.configure`, `runBrowserEdit`).
 * What `run` takes from the server with every command it takes from here instead: how this
 * server stores frames, its parse budget, the fonts of the library the canvas designs with and
 * its page list (server/canvas/actor/actorDryRun.ts `browserEditSettingsFor`). They are sent:
 *
 * - when the canvas opens, a new one once its actor is seeded, and when a copy is made
 *   (`noteActorCanvasOpened` and `seedNewActorCanvas`, server/canvas/actor/actorCanvases.ts; `store.duplicateCanvas`);
 * - when they change: a canvas row saved (its pages, its workspace: server/db/persist.ts), or the
 *   font library the canvas designs with changed (`noteFontLibraryChanged`, server/assets/fonts.ts).
 *   Nothing is sent when they are what was last confirmed.
 *
 * A send carries a version one above the version the actor holds, as this server last learnt
 * it (`editSettingsHeld` the first time): the settings count as landed only when
 * the actor answers that it kept that version; one that held a newer version (another process
 * sent since) answers it, and the settings are sent again above it. A send that fails is
 * retried with backoff until it lands or the canvas goes. Until they land a
 * browser's edit is answered `unconfigured` and saved through the app API.
 *
 * The page list is only read for what a browser cannot send there (a page move goes through the
 * app API, shared/actorEdits.ts), so a list a moment stale changes nothing. Fonts a moment stale
 * are what they are today for a font uploaded later: a face missing from one write is added by
 * the frame's next write.
 */

/** A font library: a workspace's, or a person's own (server/assets/fonts.ts `fontsForCanvas`). */
export type FontLibrary = { workspaceId: string } | { ownerId: string }

/** What the settings are sent from, wired at boot (server/canvas/canvasWrites.ts), since they read the
 *  store: how they are made for a canvas, whether it is an actor canvas, and
 *  the font library it designs with. */
export function wireEditSettings(source: {
  settings: (canvasId: string) => DryRunSettings | undefined
  onActor: (canvasId: string) => boolean
  library: (canvasId: string) => FontLibrary | undefined
}) {
  settingsOf = source.settings
  onActor = source.onActor
  libraryOf = source.library
}

/** For tests: the actor settings go to. */
export function setSettingsActor(get: (canvasId: string) => SettingsActor) {
  actorFor = get
}

/** The settings of a canvas may have changed: sent if it is an actor canvas and they differ
 *  from what was last confirmed. Called whenever the canvas opens or its actor is seeded. */
export function noteEditSettings(canvasId: string) {
  void send(canvasId)
}

/** A canvas row was saved, its pages and workspace as `key`: its settings are looked at only when
 *  the key moved (most saves move neither), and sent if they changed. */
export function noteCanvasSaved(canvasId: string, key: string) {
  if (savedKeys.get(canvasId) === key) return
  savedKeys.set(canvasId, key)
  void send(canvasId)
}

/** A font library changed: the settings of the actor canvases designing with it are sent
 *  again, and only theirs. */
export function noteFontLibraryChanged(library: FontLibrary) {
  for (const canvasId of sent.keys()) if (sameLibrary(libraryOf(canvasId), library)) void send(canvasId)
}

/** The canvas is gone: nothing more is sent for it. */
export function forgetEditSettings(canvasId: string) {
  clearTimeout(sent.get(canvasId)?.retry)
  sent.delete(canvasId)
  savedKeys.delete(canvasId)
}

/** Every send this server started, settled: for tests and shutdown. */
export async function editSettingsSettled(): Promise<void> {
  while (inflight.size) await Promise.allSettled([...inflight])
}

export type SettingsActor = {
  configure(settings: DryRunSettings, options: ConfigureOptions): Promise<ConfigureResult>
  editSettingsHeld(): Promise<HeldEditSettings | null>
}

type Sent = {
  /** the settings last confirmed, as JSON */
  json?: string
  /** the version the actor holds, as last learnt; undefined until asked */
  held?: number
  sending: boolean
  /** they may have changed while a send was on its way */
  again: boolean
  attempts: number
  retry?: ReturnType<typeof setTimeout>
}

let settingsOf: (canvasId: string) => DryRunSettings | undefined = () => undefined
let onActor: (canvasId: string) => boolean = () => false
let libraryOf: (canvasId: string) => FontLibrary | undefined = () => undefined
let actorFor: (canvasId: string) => SettingsActor = (canvasId) => actors.CanvasActor.get(canvasId)
const sent = new Map<string, Sent>()
/** each canvas's pages and workspace as its last saved row had them (`noteCanvasSaved`) */
const savedKeys = new Map<string, string>()
const inflight = new Set<Promise<void>>()
const MAX_RETRY_MS = 30_000

function sameLibrary(a: FontLibrary | undefined, b: FontLibrary): boolean {
  if (!a) return false
  return 'workspaceId' in a
    ? 'workspaceId' in b && a.workspaceId === b.workspaceId
    : 'ownerId' in b && a.ownerId === b.ownerId
}

function send(canvasId: string): Promise<void> {
  if (!onActor(canvasId)) {
    forgetEditSettings(canvasId)
    return Promise.resolve()
  }
  let state = sent.get(canvasId)
  if (!state) sent.set(canvasId, (state = { sending: false, again: false, attempts: 0 }))
  if (state.sending) {
    state.again = true
    return Promise.resolve()
  }
  const settings = settingsOf(canvasId)
  if (!settings) return Promise.resolve()
  const json = JSON.stringify(settings)
  if (state.json === json) return Promise.resolve()
  const current = state
  current.sending = true
  current.again = false
  const sending = configure(canvasId, current, settings).then(
    (outcome) => {
      current.sending = false
      if (sent.get(canvasId) !== current) return
      current.attempts = 0
      if (outcome === 'kept') current.json = json
      /* the actor held a newer version, now known: above it; changed meanwhile: as they are now */
      if (outcome === 'newer' || current.again) void send(canvasId)
    },
    (error: unknown) => {
      current.sending = false
      if (sent.get(canvasId) !== current) return
      current.attempts++
      console.error('[canvas actors] sending edit settings failed; retrying', canvasId, error)
      clearTimeout(current.retry)
      current.retry = setTimeout(() => void send(canvasId), Math.min(MAX_RETRY_MS, 500 * 2 ** current.attempts))
      current.retry.unref?.()
    },
  )
  inflight.add(sending)
  void sending.finally(() => inflight.delete(sending))
  return sending
}

/** One send, above the version the actor holds: `kept`, the actor took it; `newer`, it held
 *  that version or a newer one (another process sent since), now known here. */
async function configure(canvasId: string, state: Sent, settings: DryRunSettings): Promise<'kept' | 'newer'> {
  const actor = actorFor(canvasId)
  if (state.held === undefined) {
    const held = await actor.editSettingsHeld()
    state.held = held ? held.version : 0
  }
  const version = state.held + 1
  const result = await actor.configure(settings, { version })
  state.held = result.version
  return result.kept && result.version === version ? 'kept' : 'newer'
}
