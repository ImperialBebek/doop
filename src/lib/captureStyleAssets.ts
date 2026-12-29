import { tellEditFailed } from './tellEditFailed'
/** Uploaded capture CSS is immutable. Only read editor-owned asset URLs from
 * a captured document, with the same authority as a public asset request. */
let sheets = new Map<string, CSSStyleSheet>()
let loading = new Map<string, Promise<void>>()

function assetUrl(link: Element): string | undefined {
  const raw = link.getAttribute('href')
  if (!raw || !URL.canParse(raw, location.href)) return
  const url = new URL(raw, location.href)
  if (
    !/^https?:$/.test(url.protocol) ||
    !/^\/a\/[\w-]+\.css$/.test(url.pathname) ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  )
    return
  if (url.origin !== location.origin) {
    // A canvas can be opened through a different app hostname. The paste
    // policy explicitly names its uploaded stylesheet; read the public asset
    // by id through this editor's API, without fetching an arbitrary host.
    const policy = link.ownerDocument.head.querySelector<HTMLMetaElement>(
      'meta[http-equiv="Content-Security-Policy" i]',
    )
    const sources = policy?.content
      .split(';')
      .find((d) => d.trimStart().startsWith('style-src '))
      ?.trim()
      .split(/\s+/)
    if (!sources?.includes(url.href)) return
  }
  return new URL(url.pathname, location.origin).href
}

export function captureSheet(link: Element): CSSStyleSheet | undefined {
  const url = assetUrl(link)
  if (!url) return
  const sheet = sheets.get(url)
  if (!sheet && link.ownerDocument.querySelector('[data-capture-style]'))
    throw new Error('The captured layer styles are no longer available.')
  return sheet
}

function load(url: string): Promise<void> {
  const pending = loading.get(url)
  if (pending) return pending
  const cache = sheets
  const requests = loading
  const request = (async () => {
    const response = await fetch(url, { credentials: 'omit', redirect: 'error' })
    if (!response.ok || response.headers.get('content-type')?.split(';')[0] !== 'text/css')
      throw new Error('Could not load the captured layer styles.')
    const sheet = new CSSStyleSheet()
    sheet.replaceSync(await response.text())
    if (cache !== sheets) throw new Error('The source canvas was closed.')
    cache.set(url, sheet)
  })().finally(() => requests.delete(url))
  loading.set(url, request)
  return request
}

/** Ordinary frames and cached assets keep the synchronous clipboard/drag path.
 * Older captures identify their asset by its URL and capture layer markers. */
export function prepareCaptureStyles(...sources: string[]): Promise<void> | undefined {
  const requests = new Set<Promise<void>>()
  for (const html of sources) {
    if (!html.includes('.css') || !html.includes('data-capture-style') || !html.includes('<link')) continue
    const end = html.indexOf('</head>')
    const doc = new DOMParser().parseFromString(end < 0 ? html : html.slice(0, end + 7), 'text/html')
    for (const link of doc.head.querySelectorAll('link[rel~="stylesheet"][href]')) {
      const url = assetUrl(link)
      if (url && !sheets.has(url)) requests.add(load(url))
    }
  }
  if (requests.size) return Promise.all(requests).then(() => {})
}

/** The edit of a frame waited for its styles, and they did not come. */
export function captureLoadFailed(error: unknown, canvasId: string, shown = true): false {
  tellEditFailed('Could not load the captured layer styles. Please try again.', { error, canvasId, shown })
  return false
}

/** Drop multi-megabyte sheets when leaving the canvas; in-flight reads still
 * settle against the old cache. */
export function clearCaptureStyles() {
  sheets = new Map()
  loading = new Map()
}
