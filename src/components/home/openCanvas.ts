import { openCanvasTab } from '../../lib/desktop'
import { navigate } from '../../lib/navigate'

/** Figma-style in the desktop shell: the canvas gets its own tab and Home stays put.
 *  In the browser it's a plain in-page navigation. */
export function openCanvas(id: string, title?: string) {
  if (!openCanvasTab(id, title)) navigate(`/c/${id}`)
}
