import { useEffect, useState } from 'react'
import { useT } from '../../lib/i18n'
import type { StageInsets } from '../../lib/viewFit'
import { DoopMark } from '../Logo'

/** A slow join can run straight into a wait for the first page. Keep one
 *  delay and one label until the stage has something it can show. */
export function StageLoading({ opening, area }: { opening: boolean; area: StageInsets }) {
  const t = useT()
  const [loadingCanvas] = useState(opening)
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    const timer = window.setTimeout(() => setVisible(true), 200)
    return () => window.clearTimeout(timer)
  }, [])
  if (!visible) return null
  const label = loadingCanvas ? t('stage.canvasLoading') : t('stage.pageLoading')
  return (
    <div className="pointer-events-none absolute grid place-items-center" style={area}>
      <div
        role="status"
        data-page-loading
        className="flex flex-col items-center gap-[7px] rounded-control bg-canvas px-3 py-2 text-body text-ink-soft motion-safe:animate-[fade-in_140ms_ease-out]"
      >
        {/* The menu's 14px mark plus a pixel of headroom for the dot's hop. */}
        <DoopMark animated size={15} className="block" />
        {/* Reveal the dots without moving the label or changing the live region's text. */}
        <span className="whitespace-nowrap">
          {label.replace(/…$/, '')}
          <span className="inline-block motion-safe:animate-[loading-dots_1.2s_steps(3,jump-start)_infinite]">…</span>
        </span>
      </div>
    </div>
  )
}
