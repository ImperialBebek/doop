import type { Rect, SnapGuide } from './snap'

type Span = { start: number; end: number }

function neighbors(row: Span[], start: number, end: number) {
  let before: Span | undefined
  let after: Span | undefined
  for (const span of row) {
    if (span.end <= start && (!before || span.end > before.end)) before = span
    if (span.start >= end && (!after || span.start < after.start)) after = span
  }
  return { before, after }
}

export function equalSpacing(rect: Rect, peers: readonly Rect[], key: 'x' | 'y', tolerance: number) {
  const horizontal = key === 'x'
  const size = horizontal ? 'width' : 'height'
  const cross = horizontal ? 'y' : 'x'
  const depth = horizontal ? 'height' : 'width'
  const at = rect[cross] + rect[depth] / 2
  const start = rect[key]
  const end = start + rect[size]
  const row: Span[] = []
  for (const peer of peers) {
    if (peer[cross] >= at || peer[cross] + peer[depth] <= at) continue
    const span = { start: peer[key], end: peer[key] + peer[size] }
    if (span.start < end && span.end > start) return
    row.push(span)
  }
  if (row.length < 2) return
  const { before, after } = neighbors(row, start, end)
  const line = (from: number, to: number): SnapGuide => ({ axis: horizontal ? 'h' : 'v', at, from, to, spacing: true })
  let best: { delta: number; guides: SnapGuide[] } | undefined
  function consider(delta: number, a: SnapGuide, b: SnapGuide) {
    if (Math.abs(delta) > tolerance || (best && Math.abs(best.delta) <= Math.abs(delta))) return
    if (a.to <= a.from || b.to <= b.from) return
    if ((before && start + delta < before.end) || (after && end + delta > after.start)) return
    best = { delta, guides: [a, b] }
  }
  if (before && after) {
    const delta = (after.start - end - (start - before.end)) / 2
    consider(delta, line(before.end, start + delta), line(end + delta, after.start))
  }
  if (before) {
    const prior = neighbors(row, before.start, before.end).before
    if (prior) {
      const x = before.end + (before.start - prior.end)
      consider(x - start, line(prior.end, before.start), line(before.end, x))
    }
  }
  if (after) {
    const next = neighbors(row, after.start, after.end).after
    if (next) {
      const x = after.start - (next.start - after.end)
      consider(x - end, line(x, after.start), line(after.end, next.start))
    }
  }
  return best
}
