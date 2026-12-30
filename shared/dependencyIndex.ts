/** One canvas and one relation per index. Sources can be frames, component
 * definitions or tokens. Keep occurrences separate from the
 * visited set used for traversal. No documents or mutable frame objects. */
export class DependencyIndex {
  private readonly forward = new Map<string, { stamp: string; counts: ReadonlyMap<string, number> }>()
  private readonly reverse = new Map<string, Map<string, number>>()

  /** Source IDs can be removed while iterating. */
  sources() {
    return this.forward.keys()
  }

  targets() {
    return this.reverse.keys()
  }

  dependencies(source: string, stamp: string) {
    const row = this.forward.get(source)
    return row?.stamp === stamp ? row.counts : undefined
  }

  consumers(component: string): ReadonlyMap<string, number> | undefined {
    return this.reverse.get(component)
  }

  /** The caller supplies all direct counts for the source, even on reset.
   * Resolve them before changing either direction so a failed read leaves
   * the old stamp intact. */
  replace(source: string, stamp: string, counts: ReadonlyMap<string, number>) {
    const next = new Map(counts)
    this.delete(source)
    this.forward.set(source, { stamp, counts: next })
    for (const [target, count] of next) {
      const consumers = this.reverse.get(target)
      if (consumers) consumers.set(source, count)
      else this.reverse.set(target, new Map([[source, count]]))
    }
  }

  delete(source: string) {
    const row = this.forward.get(source)
    if (!row) return
    for (const target of row.counts.keys()) {
      const consumers = this.reverse.get(target)!
      consumers.delete(source)
      if (!consumers.size) this.reverse.delete(target)
    }
    this.forward.delete(source)
  }
}
