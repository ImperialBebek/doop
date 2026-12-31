import { useEffect } from 'react'
import { editorSession } from '../lib/editorSession'
import { canEditOpenCanvas, useStore } from '../lib/store'
import { ARROW_NUDGE, isControlTarget, isMenuTarget, isTypingTarget, pressedKey } from '../lib/keys'
import { enterSelection, exitSelection, selectSibling } from '../lib/selectionKeys'
import { dispatchActionKey, isCanvasChord } from '../lib/actions/registry'
import { deleteSelection, nudgeSelection } from '../lib/layerEdits'

export function useCanvasKeyboard(presenting: boolean) {
  /* the canvas's keyboard: every chord in the action registry (the ⌘K
     palette's commands), then the keys with rules of their own — ⌫, the
     selection walk on ↩ and Tab, the arrow nudge and Esc (copy, cut and
     paste are handled by useCanvasClipboard) */
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const typing = isTypingTarget(e.target)
      /* an open menu has the keyboard, as in Figma: a letter is its
         typeahead and no shortcut runs. The canvas's own chords are still
         kept from the browser, and Backspace, "back" to some engines (below) */
      if (isMenuTarget(e.target)) {
        if (e.key === 'Backspace' || isCanvasChord(e)) e.preventDefault()
        return
      }
      if (dispatchActionKey(e, typing)) return
      if (typing) return
      /* a held ⌘X cuts once: the auto-repeat would cut the frame left
         selected around a cut element next, as a held ⌫ would */
      if ((e.metaKey || e.ctrlKey) && e.repeat && pressedKey(e) === 'x') {
        e.preventDefault()
        return
      }
      /* a picked element (from the canvas or the layers tree) is what ⌫
         removes — the frame it lives in only goes when nothing inside it is
         selected. Auto-repeat is ignored: a held key must not take the
         element and then, on the next repeat, the frame under it. The key is
         always claimed, deleted something or not: an unhandled Backspace is
         "back" to some engines (WebKitGTK, the Linux desktop app), and a
         canvas must never leave the page for it. */
      const canEdit = canEditOpenCanvas(useStore.getState())
      if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault()
        if (canEdit && !e.repeat) deleteSelection()
      }
      /* Figma's walk of the selection: ↩ into it, ⇧↩ out to the parent, Tab
         and ⇧Tab along the siblings. Only the bare keys, and only when no
         control (a button, a menu, the Layers tree) has the keyboard — there
         ↩ presses and Tab moves focus, as they must. An unhandled key is left
         alone, so Tab still walks the chrome when nothing is selected. */
      const bare = !e.metaKey && !e.ctrlKey && !e.altKey
      if (bare && !presenting && (e.key === 'Enter' || e.key === 'Tab') && !isControlTarget(e.target)) {
        const moved =
          e.key === 'Enter' ? (e.shiftKey ? exitSelection() : enterSelection()) : selectSibling(e.shiftKey ? -1 : 1)
        if (moved) {
          e.preventDefault()
          return
        }
      }
      const nudge = ARROW_NUDGE[e.key]
      if (canEdit && nudge && !e.defaultPrevented && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const step = e.shiftKey ? 10 : 1
        if (nudgeSelection(nudge[0] * step, nudge[1] * step)) e.preventDefault()
        return
      }
      if (e.key === 'Escape' && !editorSession().sectionPreview) {
        useStore.getState().select(null)
        useStore.getState().setFollowing(null)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [presenting])
}
