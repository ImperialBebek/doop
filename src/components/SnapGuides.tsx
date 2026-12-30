import { memo } from 'react'
import { useStore } from '../lib/store'

/* Alignment guide lines, drawn in world coordinates inside the world layer.
   Thickness counter-scales via --zoom (like .remote-cursor) so lines stay
   hairline at any zoom. Only re-renders while a drag is actually snapped.
   They paint above the dragged copy MoveMarks portals into the world
   (z-40), or the line a layer snaps to would hide under the layer itself. */
export const SnapGuides = memo(function SnapGuides() {
  const guides = useStore((s) => s.snapGuides)
  return (
    <>
      {guides.map((g, i) => (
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
      ))}
    </>
  )
})
