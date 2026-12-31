import type { SectionDestination } from '../../shared/prototype'
import { PrototypePlayer } from './PrototypePlayer'

/* Full-screen presentation over the editor: the prototype player, starting on
   the frame it was launched from, still connected to the room so edits
   streaming in render live. Esc closes (after any open overlay). */
export function PresentMode({
  frameId,
  startSection,
  onClose,
}: {
  frameId: string
  startSection?: SectionDestination
  onClose: () => void
}) {
  return <PrototypePlayer key={frameId} startFrameId={frameId} startSection={startSection} onClose={onClose} />
}
