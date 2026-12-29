import { importedPageSource } from '../../../shared/importSource.ts'

/* An import leaves a mark in the head of each frame it makes, saying where the frame came from. It is in the
   frame's own text, so a copy of the frame has it too, and an undo brings it back. */

export const GITHUB_META = 'doop-github-screen'
export const META_AD_META = 'doop-meta-ad'

/** Where a frame was imported from: the repository's connection, the ad, or the address of the page. */
export const fromGithub = (connectionId: string) => `github:${connectionId}`
export const fromMetaAd = (adId: string) => `meta:${adId}`
export const fromPage = (url: string) => `web:${url}`

/** The address in what `fromPage` made; undefined for a frame that came from anywhere else. */
export const pageIn = (importedFrom: string): string | undefined =>
  importedFrom.startsWith(fromPage('')) ? importedFrom.slice(fromPage('').length) : undefined

/** Where the frame with this text was imported from, '' for one that was not. */
export function importedFromIn(html: string): string {
  const connectionId = githubConnectionIn(html)
  if (connectionId) return fromGithub(connectionId)
  const adId = html.match(new RegExp(`<meta name="${META_AD_META}" content="([^"]+)"`))?.[1]
  if (adId) return fromMetaAd(adId)
  const page = importedPageSource(html)
  return page ? fromPage(page) : ''
}

/** The mark holds `connection id|kind|route|source path`. The connection's token never appears in frame HTML. */
function githubConnectionIn(html: string): string | undefined {
  const encoded = html.match(new RegExp(`<meta\\s+name=["']${GITHUB_META}["']\\s+content=["']([^"']+)["']`, 'i'))?.[1]
  if (!encoded) return undefined
  try {
    const [connectionId, kind, route] = decodeURIComponent(encoded).split('|')
    return kind && route ? connectionId : undefined
  } catch {
    return undefined
  }
}
