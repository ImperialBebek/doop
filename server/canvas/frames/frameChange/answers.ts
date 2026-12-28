import { writeStoreFor } from '../../components/components.ts'
import { withLibraryAttached } from '../../components/libraryAttachment.ts'
import type { CanvasCopy, Needs } from './canvasCopy.ts'

/** A job's input again, with the answers to what it asked of the rest of the canvas and its libraries. */
export function answered<Input extends CanvasCopy>(input: Input, { mains, names }: Needs): Input {
  const { canvasId, defs } = input
  const live = writeStoreFor(canvasId)
  const homes = new Map(defs.map(({ id, mainFrameId }) => [id, mainFrameId]))
  const asked = mains.map((id) => [id, live.frameHoldsMain(homes.get(id) ?? '', id)] as const)
  const known = { ...input, mains: new Map([...(input.mains ?? []), ...asked]) }
  return names.length ? withLibraryAttached(canvasId, known, names) : known
}
