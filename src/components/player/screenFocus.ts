import { askFrameWindow } from '../../lib/frameBridge'

/** The screen whose turn it is to take the keys: the topmost overlay, else
 *  the base screen that is not on its way out. */
export function interactiveScreen(): HTMLIFrameElement | null {
  const overlays = document.querySelectorAll<HTMLIFrameElement>('[data-prototype-player] [data-proto-overlay] iframe')
  return (
    overlays[overlays.length - 1] ??
    document.querySelector<HTMLIFrameElement>(
      '[data-prototype-player] [data-proto-screen]:not([data-proto-role="from"]) iframe',
    )
  )
}

/** Whether one of the player's screens holds the keyboard focus. */
export function screenHasFocus(): boolean {
  const focused = document.activeElement
  return focused instanceof HTMLIFrameElement && !!focused.closest('[data-prototype-player]')
}

const KEY_REPLY_MS = 400

/** Offer a key to the screen's own key interactions; true when one took it. */
export async function askKey(win: Window, key: string): Promise<boolean> {
  const reply = await askFrameWindow(win, 'doop:proto-key', { key }, KEY_REPLY_MS)
  return reply?.handled === true
}
