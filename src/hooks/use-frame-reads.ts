import { useEffect } from 'react'
import { onFrameChange, onTextSelection } from '../lib/frameBridge'

/* a burst of render and font-load events shares one read */
const READ_DELAY_MS = 120

/** Read something out of an open frame: now, and again soon after its document or the text selected in it changes.
 *  Another `read` (memoize it) starts over, null reads nothing. The frame answers in order, and only about the document
 *  the canvas has now, so the last answer heard is the one to show. */
export function useFrameReads<T>(frameId: string, read: (() => Promise<T | null>) | null, show: (answer: T) => void) {
  useEffect(() => {
    if (!read) return
    let live = true
    let timer = 0
    const now = () => {
      read()
        .then((answer) => {
          if (live && answer) show(answer)
        })
        .catch(console.error)
    }
    const soon = () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(now, READ_DELAY_MS)
    }
    now()
    const offs = [onFrameChange(frameId, soon), onTextSelection(frameId, soon)]
    return () => {
      live = false
      window.clearTimeout(timer)
      for (const off of offs) off()
    }
  }, [frameId, read, show])
}
