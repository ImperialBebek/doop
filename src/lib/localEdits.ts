/**
 * Frames this tab has changed and not had confirmed: from the moment a local HTML change lands in
 * the store (`noteLocalHtml`, from `patchFrameLocal`) until the save that carries it is answered
 * (`beginLocalEdit`, from `api.updateFrame`). No read from the canvas's actor is laid over such a
 * frame (src/lib/actorReads.ts): it would replace an edit not saved yet. A change no save follows
 * (rolled back, dropped) lets go after `DROPPED_MS`. Imports nothing, so the store can use it.
 */

/** how long a local change may wait for its save before it counts as dropped */
const DROPPED_MS = 10_000

/** changed locally, and no save has started since */
const unsaved = new Map<string, ReturnType<typeof setTimeout>>()
/** saves on their way, counted */
const saving = new Map<string, number>()
/** the versions that saves of this page have made of each frame it saved */
const saved = new Map<string, Set<number>>()
const settledListeners = new Set<(frameId: string) => void>()
const answerListeners = new Set<(frameId: string, versions: readonly number[]) => void>()

/** A local HTML change landed in the store: the frame holds an edit not saved yet. */
export function noteLocalHtml(frameId: string) {
  const before = unsaved.get(frameId)
  if (before) clearTimeout(before)
  unsaved.set(
    frameId,
    setTimeout(() => {
      unsaved.delete(frameId)
      settled(frameId)
    }, DROPPED_MS),
  )
}

/** A local HTML change that is not going to be saved: the frame no longer waits for its save. */
export function dropLocalHtml(frameId: string) {
  const pending = unsaved.get(frameId)
  if (!pending) return
  clearTimeout(pending)
  unsaved.delete(frameId)
  settled(frameId)
}

/** A save of this frame leaves this tab, carrying what was changed locally: until the returned
 *  function is called (its answer is in, with the version it made, or it failed), the frame
 *  counts as edited here. */
export function beginLocalEdit(frameId: string): (...versions: number[]) => void {
  const pending = unsaved.get(frameId)
  if (pending) clearTimeout(pending)
  unsaved.delete(frameId)
  saving.set(frameId, (saving.get(frameId) ?? 0) + 1)
  let done = false
  return (...versions) => {
    if (done) return
    done = true
    const left = (saving.get(frameId) ?? 1) - 1
    if (left > 0) saving.set(frameId, left)
    else saving.delete(frameId)
    if (versions.length) saved.set(frameId, new Set([...(saved.get(frameId) ?? []), ...versions]))
    for (const run of answerListeners) run(frameId, versions)
    if (left <= 0) settled(frameId)
  }
}

/** The newest version that a save of this page has made of the frame, 0 if none has. */
export const lastSavedHere = (frameId: string) => Math.max(0, ...(saved.get(frameId) ?? []))

/** Whether a save of this page has made this version of the frame. */
export const isSavedHere = (frameId: string, version: number) => !!saved.get(frameId)?.has(version)

/** Whether a save of this frame is on its way. */
export function isSaving(frameId: string): boolean {
  return saving.has(frameId)
}

/** Run when a save of a frame is answered, with the versions it made (none where it failed). */
export function onSaveAnswered(run: (frameId: string, versions: readonly number[]) => void): () => void {
  answerListeners.add(run)
  return () => answerListeners.delete(run)
}

/** Whether this frame has a local change not yet confirmed. */
export function hasLocalEdit(frameId: string): boolean {
  return unsaved.has(frameId) || saving.has(frameId)
}

/** Run when a frame no longer has a local change unconfirmed. */
export function onLocalEditSettled(run: (frameId: string) => void): () => void {
  settledListeners.add(run)
  return () => settledListeners.delete(run)
}

/** Forget every mark (tests). */
export function resetLocalEdits() {
  for (const timer of unsaved.values()) clearTimeout(timer)
  unsaved.clear()
  saving.clear()
  saved.clear()
}

function settled(frameId: string) {
  if (hasLocalEdit(frameId)) return
  for (const run of settledListeners) run(frameId)
}
