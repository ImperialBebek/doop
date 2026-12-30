import { USE_TAG } from './components.ts'
import { tagEndAt } from './htmlTokens.ts'

const MAX_EXCERPT = 480

/** Only for explaining a miss. Never used to select the target of an edit. */
export function frameEditExcerpt(html: string, find: string): string | undefined {
  if (find.length > 4096) return
  const attributes = [...find.matchAll(/(?:^|\s)([\w:.-]+="[^"]{1,160}")(?=[\s/>]|$)/g)].map((hit) => hit[1]!)
  const id = attributes.find((attr) => attr.startsWith('id=') || attr.startsWith('data-doop-id='))
  const props = attributes.filter((attr) => !attr.startsWith('component='))
  const fragments = (id ? [id] : props.length ? props : attributes).map((attr) => ` ${attr}`)
  const text = />([^<>\n]{6,160})</.exec(find)?.[1]?.trim()
  if (!fragments.length && text && text.length >= 6) fragments.push(text)

  let at: number | undefined
  for (const fragment of fragments.slice(0, 6)) {
    const index = html.indexOf(fragment)
    if (index < 0 || html.includes(fragment, index + 1)) continue
    // Do not suggest a single location when different attributes point at different tags.
    if (at !== undefined && html.lastIndexOf('<', at) !== html.lastIndexOf('<', index)) return
    at = index
  }
  if (at === undefined) return

  const start = html.lastIndexOf(`<${USE_TAG} `, at)
  if (start >= 0 && at - start < MAX_EXCERPT) {
    const tag = html.slice(start, start + MAX_EXCERPT)
    const end = tagEndAt(tag, 0)
    const close = `</${USE_TAG}>`
    if (end >= at - start && tag.startsWith(close, end + 1)) return tag.slice(0, end + 1 + close.length)
  }
  const from = Math.max(0, at - MAX_EXCERPT / 2)
  return html.slice(from, from + MAX_EXCERPT)
}
