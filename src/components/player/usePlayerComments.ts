import { useRef, useState } from 'react'
import { canCommentOpenCanvas, useStore } from '../../lib/store'

/** Comment mode (C, or the toolbar's bubble): clicks on the screen pin
 *  comments instead of playing the prototype. */
export function usePlayerComments() {
  const canComment = useStore(canCommentOpenCanvas)
  const [commenting, setCommentingState] = useState(false)
  const commentingRef = useRef(false)
  function setCommenting(next: boolean) {
    if (next) useStore.getState().showCommentPins()
    commentingRef.current = next
    setCommentingState(next)
  }
  return {
    canComment,
    /* a viewer who loses comment access mid-way leaves comment mode with it */
    on: commenting && canComment,
    toggle: () => {
      if (canComment) setCommenting(!commentingRef.current)
    },
    /** Leaves comment mode; false when it was not on. */
    leave(): boolean {
      if (!commentingRef.current || !canComment) return false
      setCommenting(false)
      return true
    },
  }
}

export type PlayerComments = ReturnType<typeof usePlayerComments>
