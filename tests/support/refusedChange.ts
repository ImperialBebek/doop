import { vi } from 'vitest'
import { canvases } from '../../server/db/schema.ts'
import { RowBatch } from '../../server/db/writes/rowBatch.ts'
import { storeRow, transaction } from '../../server/db/writes/journal.ts'

/** Somebody's change of a canvas, with whatever `also` does, on its way to Postgres. That takes it once `take` is
 *  called, or not once `refuse` is; each resolves when the change is stored, or undone. */
export function changeOnItsWay(
  canvasId: string,
  also?: () => void,
): { take(): Promise<void>; refuse(): Promise<void> } {
  const sent = new Promise<(error?: Error) => void>((resolve) => {
    vi.spyOn(RowBatch.prototype, 'store').mockImplementationOnce(
      () => new Promise((stored, refused) => resolve((error) => (error ? refused(error) : stored()))),
    )
  })
  const change = transaction(async () => {
    also?.()
    storeRow(canvasId, (rows) => rows.put(canvases, { id: canvasId, name: 'Refused', createdAt: 1, updatedAt: 1 }))
  }).then(
    () => 'stored',
    () => 'undone',
  )
  const ends = async (wanted: string, error?: Error) => {
    const answer = await sent
    answer(error)
    if ((await change) !== wanted) throw new Error(`the change was not ${wanted}`)
  }
  return {
    take: () => ends('stored'),
    refuse: () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      return ends('undone', new Error('database unavailable'))
    },
  }
}
