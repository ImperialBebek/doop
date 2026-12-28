/** `items` in runs of at most `count`. */
export function chunksOf<Item>(items: readonly Item[], count: number): Item[][] {
  const out: Item[][] = []
  for (let at = 0; at < items.length; at += count) out.push(items.slice(at, at + count))
  return out
}

/** `items` in runs whose sizes add up to at most `limit`, in order; one item larger than
 *  that is a run of its own. */
export function chunksBySize<Item>(items: readonly Item[], sizeOf: (item: Item) => number, limit: number): Item[][] {
  const out: Item[][] = []
  let size = Infinity
  for (const item of items) {
    const length = sizeOf(item)
    if (size + length > limit) {
      out.push([])
      size = 0
    }
    out.at(-1)!.push(item)
    size += length
  }
  return out
}
