import { useEffect, useRef, useState } from 'react'

/** The player's own line of text, gone after a moment: it shows over the player, where the canvas's toast cannot. */
export function useNotice() {
  const [notice, setNotice] = useState<string | null>(null)
  const timer = useRef<number | null>(null)
  function flash(message: string) {
    setNotice(message)
    if (timer.current) window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setNotice(null), 2400)
  }
  useEffect(
    () => () => {
      if (timer.current) window.clearTimeout(timer.current)
    },
    [],
  )
  return { notice, flash }
}
