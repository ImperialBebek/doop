export type Rect = { x: number; y: number; width: number; height: number }

/** A link without a connector, waiting for its badge's place (world space). */
export type BadgeAnchor = {
  /** the frame the hotspot is in: neighbours merge only inside one frame */
  column: string
  /** what the badge stands for; neighbours that say the same thing share one */
  text: string
  /** the hotspot: its badge's connector leaves from the middle of its right edge */
  box: Rect
}

/** One badge, its top-left corner, with every hotspot it stands for. */
export type PlacedBadge<A extends BadgeAnchor> = { x: number; y: number; anchors: A[] }

export type BadgeMetrics = { size: number; gap: number; lift: number; space: number }

const overlaps = (a: Rect, b: Rect, pad = 0) =>
  a.x < b.x + b.width + pad && b.x < a.x + a.width + pad && a.y < b.y + b.height + pad && b.y < a.y + a.height + pad

const encloses = (outer: Rect, inner: Rect) =>
  outer.x <= inner.x &&
  outer.y <= inner.y &&
  outer.x + outer.width >= inner.x + inner.width &&
  outer.y + outer.height >= inner.y + inner.height

const middle = (box: Rect) => box.y + box.height / 2
const right = (box: Rect) => box.x + box.width

/* the rows tried around the preferred one, nearest first; down before up */
const ROWS = [0, 1, -1, 2, -2, 3]
/* how many hotspots in a row a badge hops past before it gives up on them */
const HOPS = 4

/** Nearby hotspots can share a badge when their actions match. Try alternate rows to avoid collisions. */
export function layoutBadges<A extends BadgeAnchor>(
  anchors: readonly A[],
  spots: readonly Rect[],
  { size, gap, lift, space }: BadgeMetrics,
): PlacedBadge<A>[] {
  const sorted = [...anchors].sort((a, b) => middle(a.box) - middle(b.box) || a.box.x - b.box.x)
  const groups: A[][] = []
  for (const anchor of sorted) {
    const near = groups.find((g) => {
      const last = g[g.length - 1]!
      return last.column === anchor.column && last.text === anchor.text && middle(anchor.box) - middle(last.box) < size
    })
    if (near) near.push(anchor)
    else groups.push([anchor])
  }

  const placed: PlacedBadge<A>[] = []
  const square = (x: number, y: number): Rect => ({ x, y, width: size, height: size })
  const clearOfBadges = (r: Rect) => !placed.some((p) => overlaps(r, square(p.x, p.y), space))
  const step = size + space

  for (const group of groups) {
    const lead = group.reduce((a, b) => (right(b.box) > right(a.box) ? b : a))
    const own = group.map((a) => a.box)
    /* hotspots in the way: not the group's own, nor one wrapped around them */
    const others = spots.filter((s) => !own.some((o) => encloses(s, o)))
    const want = { x: right(lead.box) + gap, y: middle(lead.box) - lift - size / 2 }
    let spot: Rect | undefined
    let x = want.x
    for (let hop = 0; hop <= HOPS && !spot; hop++) {
      spot = ROWS.map((row) => square(x, want.y + row * step)).find(
        (r) => clearOfBadges(r) && !others.some((s) => overlaps(r, s)),
      )
      const blockers = others.filter((s) => overlaps(square(x, want.y), s))
      if (!blockers.length) break
      x = Math.max(...blockers.map(right)) + gap
    }
    if (!spot) {
      spot = square(want.x, want.y)
      while (!clearOfBadges(spot)) spot = square(want.x, spot.y + step)
    }
    placed.push({ x: spot.x, y: spot.y, anchors: group })
  }
  return placed
}

/** Where a hotspot's hollow node sits, and how big it is (world units). */
export type NodeSpot = { x: number; y: number; r: number }

/** Shrink the connector node to fit narrow gaps without covering a neighboring hotspot. */
export function placeNode(
  box: Rect,
  spots: readonly Rect[],
  { radius, offset, stroke }: { radius: number; offset: number; stroke: number },
): NodeSpot {
  const edge = right(box)
  const y = middle(box)
  const neighbour = Math.min(
    Infinity,
    ...spots.filter((s) => s.x >= edge && s.y <= y && s.y + s.height >= y).map((s) => s.x),
  )
  const want = edge + offset
  if (neighbour - want >= radius + stroke / 2) return { x: want, y, r: radius }
  const gap = Math.max(neighbour - edge, 0)
  return { x: edge + gap / 2, y, r: Math.max(Math.min(radius, gap / 2 - stroke / 2), radius / 2) }
}
