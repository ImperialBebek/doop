import type { Frame } from '../../../shared/types'
import { useStore } from '../../lib/store'
import { cn } from '../../lib/utils'
import { ErrorFallback } from '../ui/error-boundary'
import { EyeClosedIcon } from '../ui/icons'

/* Counter-scale contract: chrome that keeps constant on-screen size divides
   by the `--zoom` variable the Stage publishes (capped at 2.4× when zoomed
   far out, so a pin or label never dwarfs the frame it sits on). Preserve
   these expressions exactly. */
const COUNTER_SCALE = '[transform:scale(min(calc(1/var(--zoom,1)),2.4))]'

/** A hidden frame's place on the stage: nothing, unless it is selected —
 *  then a dashed box with its name, so a pick from the Layers panel still
 *  shows where the frame sits. It takes no pointer events: there is nothing
 *  to drag, and the eye in the Layers panel is the way back. */
export function HiddenFrameView({ frame, stack }: { frame: Frame; stack?: number }) {
  const selected = useStore((s) => s.selectedIds.includes(frame.id))
  if (!selected) return null
  return (
    <div
      className="pointer-events-none absolute"
      style={{ left: frame.x, top: frame.y, width: frame.width, height: frame.height, zIndex: stack }}
    >
      <div
        className={cn(
          'absolute -top-[26px] left-0 flex origin-bottom-left items-center gap-1.5 whitespace-nowrap text-label/4.5 font-semibold text-ink-faint',
          COUNTER_SCALE,
        )}
      >
        <EyeClosedIcon width={11} height={11} />
        <span className="[[data-hide-frame-names]_&]:hidden">{frame.name}</span>
      </div>
      <div className="absolute inset-0 border border-dashed border-ink-faint bg-paper-deep/40 outline-2 outline-offset-1 outline-dashed outline-brand" />
    </div>
  )
}

/** A frame whose view failed to render keeps its box on the board, with the
 *  fallback in the middle at screen size. The box is empty canvas to the
 *  Stage (`data-frame-failed`), so pans and marquees still start on it. */
export function FrameFailed({ frame, stack, retry }: { frame: Frame; stack?: number; retry: () => void }) {
  return (
    <div
      data-frame-failed
      className="absolute grid place-items-center border border-dashed border-line bg-surface"
      style={{ left: frame.x, top: frame.y, width: frame.width, height: frame.height, zIndex: stack }}
    >
      <div className={cn('w-max', COUNTER_SCALE)} onPointerDown={(e) => e.stopPropagation()}>
        <ErrorFallback retry={retry} />
      </div>
    </div>
  )
}
