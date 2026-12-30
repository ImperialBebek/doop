import { isRecord } from '../../shared/isRecord'
import { api } from './api'
import { useStore } from './store'
import { useCamera } from './camera'
import { recordCreate } from './history'
import { frameCenterPosition, stageViewportSize } from './framePlacement'

export const CAPTURE_PREFIX = 'DOOP_CAPTURE_V1\n'
const STYLED_CAPTURE_PREFIX = 'DOOP_CAPTURE_V2\n'
export function isWebCapture(text: string) {
  return text.startsWith(CAPTURE_PREFIX) || text.startsWith(STYLED_CAPTURE_PREFIX)
}

const MAX_FRAME_HTML_BYTES = 3_000_000

/** Clipboard content is untrusted, including content bearing our marker. */
function readCapture(text: string) {
  if (!isWebCapture(text)) throw new Error('Not a Doop capture')
  const styled = text.startsWith(STYLED_CAPTURE_PREFIX)
  if (text.length > (styled ? 16_000_000 : 6_100_000)) throw new Error('Capture is too large')
  const value: unknown = JSON.parse(text.slice(styled ? STYLED_CAPTURE_PREFIX.length : CAPTURE_PREFIX.length))
  if (
    !isRecord(value) ||
    typeof value.html !== 'string' ||
    (styled &&
      (typeof value.stylesheet !== 'string' ||
        !value.stylesheet ||
        new TextEncoder().encode(value.stylesheet).length > 5_000_000)) ||
    typeof value.name !== 'string' ||
    typeof value.width !== 'number' ||
    typeof value.height !== 'number' ||
    !Number.isInteger(value.width) ||
    !Number.isInteger(value.height) ||
    value.width < 1 ||
    value.width > 30000 ||
    value.height < 1 ||
    value.height > 100000 ||
    new TextEncoder().encode(value.html).length > MAX_FRAME_HTML_BYTES
  )
    throw new Error('Invalid capture. Try a smaller section.')
  const doc = new DOMParser().parseFromString(value.html, 'text/html')
  doc
    .querySelectorAll(
      'script, iframe, frame, frameset, object, embed, applet, portal, fencedframe, meta, base, link, template, foreignObject',
    )
    .forEach((el) => el.remove())
  for (const el of doc.querySelectorAll('*')) {
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase()
      if (name.startsWith('on') || ['srcdoc', 'action', 'formaction', 'ping', 'srcset', 'autofocus'].includes(name))
        el.removeAttribute(attr.name)
      if (
        ['href', 'src', 'xlink:href', 'poster'].includes(name) &&
        !/^(https?:|data:image\/(?:png|jpeg|webp|gif);|#)/i.test(attr.value)
      )
        el.removeAttribute(attr.name)
    }
  }
  const csp = doc.createElement('meta')
  csp.httpEquiv = 'Content-Security-Policy'
  csp.content =
    "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src https: http: data:; media-src https: http:; font-src https: http: data:; form-action 'none'; base-uri 'none'"
  doc.head.prepend(csp)
  return {
    name: value.name.slice(0, 200),
    width: value.width,
    height: value.height,
    doc,
    csp,
    stylesheet: styled && typeof value.stylesheet === 'string' ? value.stylesheet : undefined,
  }
}

function serializeCapture(doc: Document) {
  const html = '<!doctype html>' + doc.documentElement.outerHTML
  if (new TextEncoder().encode(html).length > MAX_FRAME_HTML_BYTES)
    throw new Error('Captured frame exceeds 3 MB. Select a smaller section.')
  return html
}

export function parseWebCapture(text: string) {
  const { doc, csp: _csp, ...capture } = readCapture(text)
  return { ...capture, html: serializeCapture(doc) }
}

export async function pasteWebCapture(canvasId: string, text: string) {
  const { doc, csp, stylesheet, ...capture } = readCapture(text)
  const html = serializeCapture(doc)
  const state = useStore.getState()
  const position = frameCenterPosition(useCamera.getState().viewport, stageViewportSize(), capture)
  const pageId = state.activePageId ?? undefined
  if (stylesheet) {
    const { url } = await api.uploadAsset(canvasId, new Blob([stylesheet], { type: 'text/css' }))
    const asset = new URL(url)
    if (
      !/^https?:$/.test(asset.protocol) ||
      !/^\/a\/[\w-]+\.css$/.test(asset.pathname) ||
      asset.search ||
      asset.hash ||
      asset.username ||
      asset.password
    )
      throw new Error('Unexpected capture stylesheet URL')
    csp.content = csp.content.replace("style-src 'unsafe-inline'", "style-src 'unsafe-inline' " + asset.href)
    const link = doc.createElement('link')
    link.rel = 'stylesheet'
    link.href = asset.href
    doc.head.append(link)
  }
  const frame = await api.createFrame(canvasId, {
    ...capture,
    html: stylesheet ? serializeCapture(doc) : html,
    ...position,
    pageId,
  })
  const current = useStore.getState()
  if (current.canvas?.id !== canvasId) return
  recordCreate(frame)
  if (current.activePageId === state.activePageId) current.selectMany([frame.id])
}
