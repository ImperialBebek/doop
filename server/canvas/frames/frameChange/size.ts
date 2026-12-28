import { findComponent, USE_TAG } from '../../../../shared/components.ts'
import { nestedRefs } from '../../../../shared/libraryCommands.ts'
import type { Canvas, Frame } from '../../../../shared/types.ts'
import { findInLibraries } from '../../components/componentLibrary.ts'
import { loadedHtmlLength } from '../frameHtml.ts'
import { WORKER_THRESHOLD } from '../frameThread.ts'

export const isLargeFrame = (frame: Frame) => loadedHtmlLength(frame) >= WORKER_THRESHOLD

/** Is a change of this frame, or one that puts these texts in it, work for a worker? */
export function isLarge(canvas: Canvas, frame: Frame | undefined, texts: readonly string[]): boolean {
  if (frame && isLargeFrame(frame)) return true
  return texts.some((text) => text.length >= WORKER_THRESHOLD || writtenLength(canvas, text) >= WORKER_THRESHOLD)
}

const USED = new RegExp(`<${USE_TAG}\\b[^>]*?\\scomponent\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'gi')

/** About how long a text is with its references written out: a few of them can stand for a large document. */
function writtenLength(canvas: Canvas, text: string): number {
  const lengths = new Map<string, number>()
  const lengthOf = (ref: string): number => {
    const known = lengths.get(ref)
    if (known !== undefined) return known
    /* what nests itself is rendered nowhere */
    lengths.set(ref, 0)
    const template = (findComponent(canvas.components ?? [], ref) ?? findInLibraries(canvas, ref)[0])?.template ?? ''
    const length = nestedRefs(template).reduce((sum, nested) => sum + lengthOf(nested), template.length)
    lengths.set(ref, length)
    return length
  }
  let length = text.length
  for (const [, double, single, bare] of text.matchAll(USED)) length += lengthOf(double ?? single ?? bare ?? '')
  return length
}
