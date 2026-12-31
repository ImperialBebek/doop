import { memo } from 'react'
import { screenPx } from '../lib/layoutZoom'
import { formatDistance } from '../lib/measure'
import type { SnapGuide } from '../lib/snap'
import { useStore } from '../lib/store'

function Gap({ guide }: { guide: SnapGuide }) {
  const horizontal = guide.axis === 'h'
  const length = guide.to - guide.from
  const cap = horizontal ? { width: screenPx(1), height: screenPx(7) } : { height: screenPx(1), width: screenPx(7) }
  return (
    <div
      data-spacing-guide={guide.axis}
      className="pointer-events-none absolute z-[45] bg-accent-ink"
      style={
        horizontal
          ? { left: guide.from, top: guide.at, width: length, height: screenPx(1) }
          : { top: guide.from, left: guide.at, height: length, width: screenPx(1) }
      }
    >
      {[0, 100].map((percent) => (
        <span
          key={percent}
          className="absolute -translate-x-1/2 -translate-y-1/2 bg-accent-ink"
          style={{ ...cap, left: horizontal ? `${percent}%` : '50%', top: horizontal ? '50%' : `${percent}%` }}
        />
      ))}
      <span
        className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 rounded-tag bg-accent-ink px-1.5 py-0.5 text-label font-medium whitespace-nowrap text-white tabular-nums"
        style={{ scale: 'calc(1 / var(--zoom, 1))', transform: horizontal ? 'translateY(-16px)' : 'translateX(24px)' }}
      >
        {formatDistance(length)}
      </span>
    </div>
  )
}

/* Alignment guide lines, drawn in world coordinates inside the world layer.
   Thickness counter-scales via --zoom (like .remote-cursor) so lines stay
   hairline at any zoom. Only re-renders while a drag is actually snapped.
   They paint above the dragged copy MoveMarks portals into the world
   (z-40), or the line a layer snaps to would hide under the layer itself. */
export const SnapGuides = memo(function SnapGuides() {
  const guides = useStore((s) => s.snapGuides)
  return (
    <>
      {guides.map((g, i) =>
        g.spacing ? (
          <Gap key={i} guide={g} />
        ) : (
          <div
            key={i}
            data-snap-guide
            className={`pointer-events-none absolute z-[45] bg-brand ${
              g.axis === 'v' ? 'w-[calc(1px/var(--zoom,1))]' : 'h-[calc(1px/var(--zoom,1))]'
            }`}
            style={
              g.axis === 'v'
                ? { left: g.at, top: g.from, height: g.to - g.from }
                : { top: g.at, left: g.from, width: g.to - g.from }
            }
          />
        ),
      )}
    </>
  )
})
