/** How much is shown around a change where no tag is near it, as in a stylesheet. */
const CONTEXT_CHARS = 200

/**
 * The part of a document two of its versions differ in, with the tags around it. Several changes come as one part,
 * from the first to the last; nothing when that is longer than `limit` in either.
 */
export function changedMarkup(was: string, now: string, limit: number): { was: string; now: string } | undefined {
  const shorter = Math.min(was.length, now.length)
  let start = 0
  while (start < shorter && was[start] === now[start]) start++
  let after = 0
  while (after < shorter - start && was[was.length - 1 - after] === now[now.length - 1 - after]) after++

  const from = Math.max(0, start - CONTEXT_CHARS, was.lastIndexOf('<', start - 1))
  const part = (html: string) => {
    const end = html.length - after
    const tagEnd = html.indexOf('>', end)
    return html.slice(from, Math.min(end + CONTEXT_CHARS, tagEnd < 0 ? html.length : tagEnd + 1))
  }
  const change = { was: part(was), now: part(now) }
  return Math.max(change.was.length, change.now.length) > limit ? undefined : change
}
