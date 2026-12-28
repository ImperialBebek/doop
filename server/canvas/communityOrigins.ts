import { parse, parseFragment, type DefaultTreeAdapterTypes as Tree } from 'parse5'
import { USE_TAG } from '../../shared/components.ts'
import { DOOP_ATTR, FIGMA_COMPONENT_ATTR } from '../../shared/doopAttrs.ts'
import { escapeAttr, kidsOf } from '../../shared/componentEngine.ts'
import { pushAll } from '../../shared/pushAll.ts'

const marker = new RegExp(FIGMA_COMPONENT_ATTR, 'i')

/** Does the markup say which imported component any of it is? */
export const namesImport = (html: string) => marker.test(html)

/** Community shares the design, but never the key that ties it to an imported component.
 *  Remove attributes by source range so text, scripts and the rest of the design stay byte for byte. */
export function withoutImportIdentity(html: string): string {
  if (!namesImport(html)) return html
  const read = /^\s*<(?:!doctype|html|head|body)\b/i.test(html) ? parse : parseFragment
  const stack = kidsOf(read(html, { sourceCodeLocationInfo: true }))
  const edits: { start: number; end: number; value: string }[] = []
  for (let el = stack.pop(); el; el = stack.pop()) {
    pushAll(stack, kidsOf('content' in el ? (el as Tree.Template).content : el))
    for (const { name, value } of el.attrs) {
      const location = el.sourceCodeLocation?.attrs?.[name]
      if (!location) continue
      const { startOffset: start, endOffset: end } = location
      if (name === FIGMA_COMPONENT_ATTR) edits.push({ start, end, value: '' })
      else if (
        (name === DOOP_ATTR.overrides || (el.tagName === USE_TAG && name === 'overrides')) &&
        marker.test(value)
      ) {
        // Compact uses and rendered instances may carry nested markup in a slot or part override.
        try {
          const clean: unknown = JSON.parse(value, (key, entry: unknown) => {
            if (key === FIGMA_COMPONENT_ATTR) return undefined
            if ((key === 'html' || key === 'slot') && typeof entry === 'string') return withoutImportIdentity(entry)
            return entry
          })
          edits.push({ start, end, value: `${name}="${escapeAttr(JSON.stringify(clean))}"` })
        } catch {
          // A malformed override is ignored by the renderer. Don't copy its unparsed keys.
          edits.push({ start, end, value: '' })
        }
      }
    }
  }
  let out = ''
  let cursor = 0
  for (const { start, end, value } of edits.sort((a, b) => a.start - b.start)) {
    out += html.slice(cursor, start) + value
    cursor = end
  }
  return out + html.slice(cursor)
}
