import { parseStyle, serializeStyle } from './components.ts'
import { DOOP_ATTR, DOOP_ATTR_PREFIX } from './doopAttrs.ts'

/* The canvas keeps marks on a layer's own tag: its lock, its name, whether it is hidden, what a click on it does. A text
   is saved with its tag (elementEdit.ts) and says nothing of these: whatever somebody else marks while it is open for
   typing stays on the layer. */

const isMark = (name: string) => name.startsWith(DOOP_ATTR_PREFIX) && name !== DOOP_ATTR.id && name !== DOOP_ATTR.text

type Attributes = ReadonlyMap<string, string>

/** What to change on the tag of a text as it was typed, so that it has the marks its layer has in the frame: the value of
 *  each attribute, or null for one to take off. */
export function keptMarks(typed: Attributes, layer: Attributes): Map<string, string | null> {
  const kept = new Map<string, string | null>()
  for (const name of [...typed.keys(), ...layer.keys()])
    if (isMark(name) && typed.get(name) !== layer.get(name)) kept.set(name, layer.get(name) ?? null)
  if (typed.has(DOOP_ATTR.hidden) !== layer.has(DOOP_ATTR.hidden)) {
    /* what hides it is its inline display */
    const [style, there] = [parseStyle(typed.get('style')), parseStyle(layer.get('style'))]
    const display = there.get('display')
    if (display === undefined) style.delete('display')
    else style.set('display', display)
    const written = serializeStyle(style)
    /* as the layer has it written, where the rest of the style is the same */
    kept.set('style', (written === serializeStyle(there) ? layer.get('style') : written) || null)
  }
  return kept
}
