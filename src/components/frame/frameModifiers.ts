import { useSyncExternalStore } from 'react'
import { MOD_KEY } from '../../lib/keys'

interface ModifierState {
  metaKey: boolean
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
}

/** ⌘ alone on a Mac, Ctrl alone elsewhere: the chord that follows a link. */
export function linkModifier(e: ModifierState): boolean {
  return (MOD_KEY === '⌘' ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) && !e.altKey && !e.shiftKey
}

/** The link and duplicate modifiers, shared by every frame: one set of
 *  listeners for the page, not one per frame on the pointer's hottest path.
 *  Every key and every pointer move or press re-reads the chord from the event
 *  itself, so a key-up the page never saw (released while another window or a
 *  frame had focus) cannot leave it stuck on. */
const modifiers = (() => {
  type Modifier = 'duplicate' | 'link' | null
  let held: Modifier = null
  const listeners = new Set<() => void>()
  const set = (next: Modifier) => {
    if (next === held) return
    held = next
    for (const listener of listeners) listener()
  }
  const read = (e: KeyboardEvent | PointerEvent) => set(e.altKey ? 'duplicate' : linkModifier(e) ? 'link' : null)
  const reset = () => set(null)
  const onKey = (e: KeyboardEvent) => read(e)
  const onPointer = (e: PointerEvent) => read(e)
  function attach() {
    window.addEventListener('keydown', onKey)
    window.addEventListener('keyup', onKey)
    window.addEventListener('pointermove', onPointer, true)
    window.addEventListener('pointerdown', onPointer, true)
    window.addEventListener('blur', reset)
    document.addEventListener('visibilitychange', reset)
  }
  function detach() {
    window.removeEventListener('keydown', onKey)
    window.removeEventListener('keyup', onKey)
    window.removeEventListener('pointermove', onPointer, true)
    window.removeEventListener('pointerdown', onPointer, true)
    window.removeEventListener('blur', reset)
    document.removeEventListener('visibilitychange', reset)
  }
  return {
    subscribe: (listener: () => void) => {
      if (!listeners.size) attach()
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
        if (listeners.size) return
        detach()
        held = null
      }
    },
    link: () => held === 'link',
    duplicate: () => held === 'duplicate',
  }
})()

/** True while the link chord is held, so links only look followable when a
 *  click would follow them. */
export function useLinkModifier(): boolean {
  return useSyncExternalStore(modifiers.subscribe, modifiers.link)
}

/** True while ⌥ is held. The duplicate cursor must be showing BEFORE the
 *  drag starts: Chromium freezes the effective cursor for the duration of a
 *  pointer drag, so a swap at drag-start never paints. */
export function useDupModifier(): boolean {
  return useSyncExternalStore(modifiers.subscribe, modifiers.duplicate)
}
