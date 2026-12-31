import { useEffect, useRef } from 'react'
import { isMenuTarget, isTypingTarget, pressedKey } from '../../lib/keys'
import { useStore } from '../../lib/store'
import { toolForKey, type Tool } from '../../lib/tools'

/** The tools' letters, Esc back to Select, and Z, which is the Zoom tool only while held. */
export function useToolKeys(pageLoading: boolean) {
  /* Z held down: the tool to go back to on release */
  const zoomHeld = useRef<{ previous: Tool } | null>(null)
  useEffect(() => {
    function release() {
      const held = zoomHeld.current
      if (!held) return
      zoomHeld.current = null
      const s = useStore.getState()
      if (s.tool === 'zoom') s.setTool(held.previous)
    }
    function onKeyUp(e: KeyboardEvent) {
      if (e.code === 'KeyZ' || pressedKey(e) === 'z') release()
    }
    function onKey(e: KeyboardEvent) {
      if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return
      /* an open menu's typeahead keeps its letters, and its Esc only closes it */
      if (isMenuTarget(e.target)) return
      if (e.key === 'Escape' && !e.shiftKey) {
        if (isTypingTarget(e.target) && !e.target.closest('[data-comment-ui], [data-drawing-input]')) return
        if (e.defaultPrevented || (e.target instanceof Element && e.target.closest('[data-slot=modal]'))) return
        const state = useStore.getState()
        if (state.openCommentThreadId) state.setOpenCommentThread(null)
        if (state.tool !== 'select') state.setTool('select')
        return
      }
      if (pageLoading || isTypingTarget(e.target)) return
      const next = toolForKey(pressedKey(e), e.shiftKey)
      if (!next) return
      e.preventDefault()
      const previous = useStore.getState().tool
      if (next === 'zoom') zoomHeld.current ??= { previous }
      else zoomHeld.current = null
      useStore.getState().setTool(next)
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', release)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', release)
    }
  }, [pageLoading])
}
