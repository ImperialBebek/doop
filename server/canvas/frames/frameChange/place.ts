import { fail } from '../../../../shared/componentCommands.ts'
import { DOOP_ATTR } from '../../../../shared/doopAttrs.ts'
import { isElementId } from '../../../../shared/elementId.ts'
import { namesByPlace } from '../../../../shared/elementIds.ts'
import type { Frame } from '../../../../shared/types.ts'
import { htmlKey } from '../frameHtml.ts'
import { frameSnapshots } from '../frameSnapshot.ts'

/** Refuses a change that names an element by its place in the frame once the frame's own document is no longer as it is
 *  now: another element may be in that place. Moving the frame, or a change to a component it shows, leaves the place
 *  as it is. Nothing for an element named by its id. */
export function onlyInPlace(frame: Frame, element: string | undefined): (() => void) | undefined {
  if (!element || !namesByPlace(element) || isIdIn(frame, element)) return undefined
  const saved = frame.updatedAt
  const html = htmlKey(frame)
  return () => {
    if (frame.updatedAt === saved || htmlKey(frame) === html) return
    fail('The frame changed in the meantime, so nothing was changed. Pick the element again.')
  }
}

/** A bare word is an element's id where the frame has that id, and a tag name otherwise (`header` can be either). */
function isIdIn(frame: Frame, word: string): boolean {
  if (!isElementId(word)) return false
  const document = frameSnapshots()(frame)
  const text = 'html' in document ? document.html : document.source
  return new RegExp(`\\s${DOOP_ATTR.id}\\s*=\\s*["']?${word}\\b`).test(text)
}
