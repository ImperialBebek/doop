import { useMemo } from 'react'
import { useT } from '../../lib/i18n'
import { pagerPlace, type PagerPlace } from '../../lib/prototypePlayer'
import { useStore } from '../../lib/store'
import { cn } from '../../lib/utils'
import { IconButton } from '../ui/icon-button'
import { ChevronLeftIcon, ChevronRightIcon } from '../ui/icons'
import { chromeOff, playerBtn } from './playerStyles'

/** The strip under the screens: one frame back or on, and where the shown one is on its page. */
export function Pager({
  frameId,
  hidden,
  onStep,
}: {
  frameId: string
  hidden: boolean
  onStep: (frameId: string) => void
}) {
  /* the canvas's own fields, not the canvas: presence, cursors and agent
     status change it all the time under a playing prototype */
  const id = useStore((s) => s.canvas?.id)
  const pages = useStore((s) => s.canvas?.pages)
  const frames = useStore((s) => s.canvas?.frames)
  const place = useMemo(
    () => (id && frames ? pagerPlace({ id, pages, frames }, frameId) : null),
    [id, pages, frames, frameId],
  )
  /* the strip is there whether or not there is anywhere to step, so going to
     a page of one frame, or a frame added to this one, never moves the screens */
  return (
    <div className={cn('flex h-14 shrink-0 items-center justify-center', hidden && chromeOff)} data-proto-pager="">
      {place && <PagerControls place={place} onStep={onStep} />}
    </div>
  )
}

function PagerControls({ place, onStep }: { place: PagerPlace; onStep: (frameId: string) => void }) {
  const t = useT()
  const { prev, next } = place
  return (
    <div className="flex h-10 items-center rounded-panel bg-white/10 px-1 text-code-ink">
      <IconButton
        size="md"
        className={playerBtn}
        aria-label={t('panels.protoPrevFrame')}
        disabled={!prev}
        onClick={() => prev && onStep(prev)}
      >
        <ChevronLeftIcon />
      </IconButton>
      <span className="h-5 w-px bg-white/15" />
      <span className="min-w-16 px-3 text-center text-body tabular-nums" data-proto-count="">
        {t('panels.protoCount', { index: place.index, total: place.total })}
      </span>
      <span className="h-5 w-px bg-white/15" />
      <IconButton
        size="md"
        className={playerBtn}
        aria-label={t('panels.protoNextFrame')}
        disabled={!next}
        onClick={() => next && onStep(next)}
      >
        <ChevronRightIcon />
      </IconButton>
    </div>
  )
}
