import { useRef } from 'react'
import { opensOverlay, type Interaction } from '../../../shared/prototype'
import type { FrameMessage } from '../../frame-runtime/protocol'
import { sanitizeInteraction } from '../../lib/prototypePlayer'
import type { OverlayAnchor } from './entries'
import type { useOverlayAnchors } from './useOverlayAnchors'
import type { PlayerFlow } from './usePlayerFlow'

/** Does what a screen's interactions ask for, and undoes on release what a press opened. */
export function usePlayerActions(
  { stackRef, overlaysRef, navigate, back, openOverlay, closeOverlay }: PlayerFlow,
  anchorFor: ReturnType<typeof useOverlayAnchors>['anchorFor'],
) {
  /* what letting go of a press undoes: the overlay or the navigation it
     opened, by the key of the entry it made — once the flow has moved past
     that entry there is nothing left to undo */
  const pressRevert = useRef<{ action: 'overlay' | 'navigate'; key: number } | null>(null)

  function run(data: Extract<FrameMessage, { type: 'doop:proto-action' }>, senderKey: number) {
    const interaction = sanitizeInteraction(data.interaction)
    if (!interaction) return
    /* any other interaction leaves a held press pending: release checks the
       entry it opened is still on top, so it cannot undo a different screen */
    perform(interaction, anchorFor(interaction, data.rect, senderKey, data.anchorId))
    const overlay = opensOverlay(interaction.action)
    if (!data.press || (!overlay && interaction.action !== 'navigate')) return
    const opened = overlay ? overlaysRef.current.at(-1) : stackRef.current.at(-1)
    if (opened) pressRevert.current = { action: overlay ? 'overlay' : 'navigate', key: opened.key }
  }

  function perform(i: Interaction, anchor?: OverlayAnchor) {
    switch (i.action) {
      case 'navigate':
        return navigate(i.target!, i.transition, i.duration)
      case 'overlay':
        return openOverlay(i, anchor)
      case 'swap-overlay':
        return openOverlay(i, anchor, true)
      case 'back':
        return back()
      case 'close-overlay':
        return closeOverlay()
      case 'url':
        window.open(i.target, '_blank', 'noopener,noreferrer')
        return
      case 'scroll-to':
        return // the frame scrolls itself
    }
  }

  function release() {
    const revert = pressRevert.current
    pressRevert.current = null
    if (revert?.action === 'overlay' && overlaysRef.current.at(-1)?.key === revert.key) closeOverlay()
    else if (
      revert?.action === 'navigate' &&
      !overlaysRef.current.length &&
      stackRef.current.at(-1)?.key === revert.key
    )
      back()
  }

  return { run, release }
}
