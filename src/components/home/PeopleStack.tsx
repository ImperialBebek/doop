import { colorFor, type CanvasMeta } from '../../../shared/types'
import { AvatarStack } from '../ui/avatar'

/** the people on a canvas — owner first — as overlapping initial discs */
export function PeopleStack({ canvas }: { canvas: CanvasMeta }) {
  const people = canvas.people ?? []
  return (
    <AvatarStack
      size={18}
      people={people.map((p) => ({ id: p.id, name: p.name, image: p.image, color: colorFor(p.id) }))}
    />
  )
}
