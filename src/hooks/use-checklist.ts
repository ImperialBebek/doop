import { useRef, useState, type MouseEvent } from 'react'

/**
 * The checked rows of a checklist (an import's review, the export list). A click toggles one row; a
 * shift-click gives every row from the last one clicked to this one the state this one takes; a batch
 * (Select page, Select next 25) adds rows in order. With a `limit`, a range or a batch stops when the
 * selection reaches it and says so (`capped`), so it never goes past the limit on its own. A single
 * click still may, and the list's `SelectionBar` shows the count in red.
 */

export interface Picked {
  selected: ReadonlySet<string>
  /** the last range or batch stopped at the limit */
  capped: boolean
}

/** `ids` added to `selected` in their order, up to `limit` rows in all. */
export function addInOrder(selected: ReadonlySet<string>, ids: readonly string[], limit = Infinity): Picked {
  const next = new Set(selected)
  for (const id of ids) {
    if (next.has(id)) continue
    if (next.size >= limit) return { selected: next, capped: true }
    next.add(id)
  }
  return { selected: next, capped: false }
}

/** A click on row `id`. From an `anchor` (a shift-click after another click), the rows between the
 *  two, the anchor's side first, all take the state the clicked row takes. */
export function clickRow(
  selected: ReadonlySet<string>,
  rows: readonly string[],
  id: string,
  anchor: string | null,
  limit = Infinity,
): Picked {
  const check = !selected.has(id)
  const from = anchor === null ? -1 : rows.indexOf(anchor)
  const to = rows.indexOf(id)
  const range = from < 0 || to < 0 ? [id] : from <= to ? rows.slice(from, to + 1) : rows.slice(to, from + 1).reverse()
  /* one row is a plain click, which may go past the limit: the count turns red */
  if (check) return addInOrder(selected, range, range.length === 1 ? Infinity : limit)
  const next = new Set(selected)
  for (const row of range) next.delete(row)
  return { selected: next, capped: false }
}

/** `rows` are the row ids in the order the list shows them, read when a row is clicked. */
export function useChecklist(
  rows: readonly string[],
  { initial, limit }: { initial?: () => Iterable<string>; limit?: number } = {},
) {
  const [picked, setPicked] = useState<Picked>(() => ({ selected: new Set(initial?.() ?? []), capped: false }))
  const anchor = useRef<string | null>(null)

  return {
    selected: picked.selected,
    capped: picked.capped,
    set: (ids: Iterable<string>) => {
      setPicked({ selected: new Set(ids), capped: false })
    },
    add: (ids: readonly string[]) => {
      setPicked((current) => addInOrder(current.selected, ids, limit))
    },
    /** what a row's checkbox needs: its state, and a click that reads the shift key */
    checkbox: (id: string) => {
      return {
        checked: picked.selected.has(id),
        /* the click, not the change, carries the shift key; the change is the click's own */
        readOnly: true,
        onClick(event: MouseEvent) {
          const from = event.shiftKey ? anchor.current : null
          anchor.current = id
          setPicked((current) => clickRow(current.selected, rows, id, from, limit))
        },
      }
    },
  }
}
