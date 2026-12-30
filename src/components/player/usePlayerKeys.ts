import { useEffect, useEffectEvent } from 'react'
import type { SideButtonStep } from '../../../shared/prototype'
import type { usePlayerFullScreen } from '../../hooks/use-player-full-screen'
import { postToFrame } from '../../lib/frameBridge'
import { pressedKey } from '../../lib/keys'
import { takeSideButtons } from '../../lib/sideButtons'
import { askKey } from './screenFocus'
import type { PlayerComments } from './usePlayerComments'
import type { PlayerFlow } from './usePlayerFlow'

/** The player's keys and the mouse's side buttons, over everything that is not a screen. Answers what Esc does,
 *  which a screen with the focus asks for too. */
export function usePlayerKeys({
  flow: { overlaysRef, closeOverlay, topWindow, sideStep },
  comments,
  fullScreen,
  release,
  onClose,
}: {
  flow: PlayerFlow
  comments: PlayerComments
  fullScreen: ReturnType<typeof usePlayerFullScreen>
  release: () => void
  onClose?: () => void
}) {
  function escape() {
    /* the shell's window: a browser leaves its own full screen on Esc
       before the page sees the key */
    if (fullScreen.leave()) return
    if (comments.leave()) return
    if (overlaysRef.current.length) return closeOverlay()
    const win = topWindow()
    if (!win) return onClose?.()
    askKey(win, 'Escape')
      .then((handled) => !handled && onClose?.())
      .catch(console.error)
  }

  /** The screen's own interaction on a letter goes first, as Escape's does;
   *  only a letter nothing on the screen takes is the player's shortcut. */
  function offerFirst(win: Window | undefined, key: string, shortcut: () => void) {
    if (!win) return shortcut()
    askKey(win, key)
      .then((handled) => !handled && shortcut())
      .catch(console.error)
  }

  const onKey = useEffectEvent((e: KeyboardEvent) => {
    /* Let the scaling menu handle its own keys. */
    const target = e.target instanceof Element ? e.target : null
    if (target?.closest('[data-proto-menu]')) return
    /* a comment being written or answered types into its own field */
    if (target?.closest('[data-proto-comment]')) return
    if (target?.closest('[data-proto-menu-trigger]') && e.key !== 'Escape') return
    /* capture phase, and modal: no key reaches the editor underneath (an
       arrow would nudge the selected frame, Delete would remove it) */
    e.stopPropagation()
    if (e.key === 'Escape') return escape()
    if (e.repeat || e.metaKey || e.ctrlKey) return
    const win = topWindow()
    const letter = e.altKey || e.shiftKey ? '' : pressedKey(e)
    if (letter === 'c' && comments.canComment) return offerFirst(win, 'c', comments.toggle)
    if (letter === 'f' && fullScreen.available) return offerFirst(win, 'f', fullScreen.toggle)
    postToFrame(win, { type: 'doop:proto-key', key: e.key })
  })
  const onUp = useEffectEvent(() => release())
  const onSideButton = useEffectEvent((direction: SideButtonStep) => sideStep(direction))

  useEffect(() => {
    const key = (e: KeyboardEvent) => onKey(e)
    const up = () => onUp()
    /* the side buttons over the player's own bar and letterbox; over a screen
       its runtime hears them and sends doop:proto-step */
    const releaseSideButtons = takeSideButtons((direction) => onSideButton(direction))
    window.addEventListener('keydown', key, true)
    window.addEventListener('pointerup', up)
    return () => {
      window.removeEventListener('keydown', key, true)
      window.removeEventListener('pointerup', up)
      releaseSideButtons()
    }
  }, [])

  return escape
}
