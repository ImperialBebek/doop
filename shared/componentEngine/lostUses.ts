import { indexOfAscii } from '../asciiSearch.ts'
import { USE_TAG } from '../components.ts'
import { DOOP_ATTR } from '../doopAttrs.ts'
import { opaqueRanges } from '../htmlTokens.ts'
import { tagWalker, nextUse } from './useScan.ts'

/* Preserve the leading byte order mark when round-tripping stored references across hosts. */
const encoder = new TextEncoder()

const decoder = new TextDecoder('utf-8', { ignoreBOM: true })

function keepSource(use: string): string {
  const bytes = encoder.encode(use)
  let binary = ''
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

function restoreSource(source: string): string {
  /* A trailing single sextet encodes no byte. Ignore it for compatibility with the previous decoder. */
  const whole = source.length % 4 === 1 ? source.slice(0, -1) : source
  const binary = atob(whole.replaceAll('-', '+').replaceAll('_', '/'))
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return decoder.decode(bytes)
}

const LOST_USE_STYLE =
  'display:inline-block;box-sizing:border-box;padding:6px 10px;border:1px dashed #d92d20;border-radius:6px;background:#fff5f4;color:#b42318;font:12px/1.4 system-ui,sans-serif'

export function lostUsePlaceholder(use: string, name: string): string {
  const source = keepSource(use)
  const label = name.replace(/[&<>]/g, ' ')
  return `<div ${DOOP_ATTR.lostUse}="${source}" style="${LOST_USE_STYLE}">Missing component: ${label}</div>`
}

/* Editors can add attributes on either side of the placeholder marker. */
const LOST_USE = new RegExp(`<div\\b[^>]*?\\s${DOOP_ATTR.lostUse}="([A-Za-z0-9_-]*)"[^>]*>[^<]*</div>`, 'g')

function componentRef(use: string): string {
  return /\bcomponent\s*=\s*["']([^"']*)["']/i.exec(use)?.[1] ?? ''
}

export function reviveLostUses(html: string, wanted?: (ref: string, use: string) => boolean): string {
  if (!html.includes(DOOP_ATTR.lostUse)) return html
  return html.replace(LOST_USE, (placeholder, source: string) => {
    const use = restoreSource(source)
    return !wanted || wanted(componentRef(use), use) ? use : placeholder
  })
}

/** Preserve the source of each outermost reference when a frame cannot render. */
export function placeholdUses(html: string): string {
  if (indexOfAscii(html, `<${USE_TAG}`) === -1) return html
  const opaque = opaqueRanges(html)
  const insideTag = tagWalker(html, opaque)
  let out = ''
  let cursor = 0
  for (let span = nextUse(html, 0, opaque, insideTag); span; span = nextUse(html, cursor, opaque, insideTag)) {
    const use = html.slice(span.start, span.end)
    out += html.slice(cursor, span.start) + lostUsePlaceholder(use, componentRef(use))
    cursor = span.end
  }
  return out + html.slice(cursor)
}
