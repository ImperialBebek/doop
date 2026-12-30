import { memo, useLayoutEffect, useMemo } from 'react'
import type { Frame } from '../../../shared/types'
import { usePageCanvas } from '../../lib/pages'
import { useStore } from '../../lib/store'
import { FrameFailed, FrameView, HiddenFrameView } from '../FrameView'
import { ErrorBoundary } from '../ui/error-boundary'
import { Pressable } from '../ui/pressable'

const NO_FRAMES: Frame[] = []

/* the order frames mount in: creation, then id (frames copied together
   share a creation time), neither of which ever changes */
function byCreation(a: Frame, b: Frame) {
  return a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

/** Restack via z-index. Reordering iframe nodes can reload their documents. */
export const FrameStack = memo(function FrameStack({
  layoutZoom,
  onFollowLink,
  onDrawn,
}: {
  layoutZoom: number
  onFollowLink: (source: Frame, href: string) => void
  /** told the frames once their boxes are in (useParkedFrames) */
  onDrawn: (frames: readonly Frame[]) => void
}) {
  const frames = usePageCanvas()?.frames ?? NO_FRAMES
  const pending = useStore((s) => s.pendingFrames)
  useLayoutEffect(() => onDrawn(frames), [frames, onDrawn])
  const mounted = useMemo(() => [...frames].sort(byCreation), [frames])
  const rank = useMemo(() => new Map(frames.map((f, i) => [f.id, i + 1])), [frames])
  return (
    <div className="absolute top-0 left-0 isolate">
      {mounted.map((f) =>
        f.hidden ? (
          <HiddenFrameView key={f.id} frame={f} stack={rank.get(f.id)} />
        ) : pending[f.id] && !f.html ? (
          <Pressable
            type="button"
            key={f.id}
            data-frame-pending={f.id}
            aria-label={f.name}
            className="absolute overflow-hidden bg-paper-deep/40 text-ink-faint"
            style={{
              left: f.x,
              top: f.y,
              width: f.width,
              height: f.height,
              zIndex: rank.get(f.id),
              transform: f.rotation ? 'rotate(' + f.rotation + 'deg)' : undefined,
            }}
            onClick={() => useStore.getState().select(f.id)}
          >
            {f.name}
          </Pressable>
        ) : (
          /* one frame that fails to draw shows in its own box; the rest of
             the page keeps working. A new version of it gets a fresh try. */
          <ErrorBoundary
            key={f.id}
            resetKey={f}
            fallback={(retry) => <FrameFailed frame={f} stack={rank.get(f.id)} retry={retry} />}
          >
            <FrameView frame={f} stack={rank.get(f.id)} layoutZoom={layoutZoom} onFollowLink={onFollowLink} />
          </ErrorBoundary>
        ),
      )}
    </div>
  )
})
