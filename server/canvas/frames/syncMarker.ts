import { indexOfAscii } from '../../../shared/asciiSearch.ts'

export const SYNC_PAGE_META = 'doop-sync-page'

/** Which key/page a synced frame belongs to: `<keyId>/<page>` or undefined.
 *  The marker carries the key's public id, never its secret — frame HTML is
 *  readable by everyone on the canvas. */
export function syncMarkerIn(html: string): string | undefined {
  /* asked of every document written, and nearly none has one */
  if (indexOfAscii(html, SYNC_PAGE_META) === -1) return undefined
  const encoded = html.match(
    new RegExp(`<meta\\s+name=["']${SYNC_PAGE_META}["']\\s+content=["']([^"']+)["']`, 'i'),
  )?.[1]
  if (!encoded) return undefined
  try {
    return decodeURIComponent(encoded)
  } catch {
    return undefined
  }
}
