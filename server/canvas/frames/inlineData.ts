/**
 * What to tell an agent whose write added base64 to a frame, worded for the surface it wrote
 * through, and what a frame already holds by that surface's rule. The detection is
 * shared/inlineData.ts, which explains why such writes are refused.
 */

import { heldText } from '../../../shared/frameCommands.ts'
import { EMBEDDED, newInlineData, type Existing, type InlineData, type Surface } from '../../../shared/inlineData.ts'
import type { Frame } from '../../../shared/types.ts'
import { findComponent, serverFrameForms } from '../components/componentActions.ts'
import { store } from '../store.ts'

type Kind = 'font' | 'svg' | 'image' | 'media' | 'embedded' | 'other'

function kindOf(mime: string): Kind {
  if (mime === EMBEDDED) return 'embedded'
  if (mime.startsWith('font/') || /font|fontobject|opentype|truetype|woff/.test(mime)) return 'font'
  if (mime === 'image/svg+xml') return 'svg'
  if (mime.startsWith('image/')) return 'image'
  if (mime.startsWith('video/') || mime.startsWith('audio/')) return 'media'
  return 'other'
}

function size(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`
}

function advice(kind: Kind, surface: Surface): string {
  switch (kind) {
    case 'font':
      return surface === 'mcp'
        ? 'a font: add the file with upload_font (local_file=true for a file on your machine, source_url for a public one), then name its family in CSS (font-family: "Family", sans-serif); Doop writes the @font-face. A family on Google Fonts can load with a <link> instead.'
        : 'a font: add the file with upload_font (source_url of a public copy of the file), then name its family in CSS (font-family: "Family", sans-serif); Doop writes the @font-face. A family on Google Fonts can load with a <link> instead.'
    case 'svg':
      return 'an SVG: write the <svg> element into the markup, or URL-encode it as data:image/svg+xml,… (no base64) when it is a small CSS background.'
    case 'image':
      return surface === 'mcp'
        ? 'a picture: upload it with upload_asset and use the URL it returns, or find one with search_images, search_icons or generate_image.'
        : 'a picture: find one with search_images, search_icons or generate_image and use the URL it returns, or draw it as inline SVG/CSS.'
    case 'media':
      return 'video or audio: frames are designs, so show a poster image (search_images, generate_image) or link a hosted file by URL.'
    case 'embedded':
      return 'a block of base64 text (a packed script bundle, a compressed data file, a file as a string): a library loads from a CDN with <script src> or <link>; data in a design is a few representative rows written out, not the dataset; a picture goes in by the URL upload_asset, search_images or generate_image returns, and a font with upload_font. A frame is one screen of a design: an application with its code and all its pages packed inside does not belong in one. Put each screen in a frame of its own and wire them as a prototype.'
    case 'other':
      return 'a file: reference it by a hosted URL, or leave it out of the design.'
  }
}

/** What to tell an agent whose write added base64 data, or null when it added none. */
export function inlineDataRefusal(
  submitted: string | undefined,
  existing: Existing = '',
  surface: Surface = 'mcp',
): string | null {
  if (!submitted) return null
  return describeInlineData(newInlineData(submitted, existing), surface)
}

/** nextHtml checks the template after applying the replacement. Counting
 * either fragment here would mistake search text or a partial URI for an upload. */
export function componentUpdateFields(input: { find?: unknown; replace?: unknown }) {
  const { find: _find, replace: _replace, ...fields } = input
  return fields
}

/** Every string a call submits (markup, CSS, prop values), for the base64 check. */
export function submittedText(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(submittedText).join('\n')
  if (value && typeof value === 'object') return Object.values(value).map(submittedText).join('\n')
  return ''
}

/** What a component edit can carry over from the target definition or frame. */
export function componentMarkup(canvasId: string, component?: unknown, frameId?: unknown) {
  const html = (id: unknown) => {
    if (typeof id !== 'string') return ''
    const frame = store.getFrame(id)
    return frame?.canvasId === canvasId ? storedHtmlOf(frame) : ''
  }
  const def = typeof component === 'string' ? findComponent(canvasId, component) : undefined
  return def ? [def.template, def.css, def.rawCss, ...def.head, html(def.mainFrameId), html(frameId)] : html(frameId)
}

/** What to tell an agent about what its write added (`newInlineData`, wherever that was
 *  found: here, or in a canvas actor that answered the finding), or null for nothing. */
export function describeInlineData(found: readonly InlineData[], surface: Surface = 'mcp'): string | null {
  if (!found.length) return null
  const uris = found.filter((item) => item.mime !== EMBEDDED)
  const blocks = found.filter((item) => item.mime === EMBEDDED)
  const sum = (items: readonly InlineData[]) => size(items.reduce((total, item) => total + item.bytes, 0))
  const count = (many: number, one: string) => `${many} ${one}${many === 1 ? '' : 's'}`
  const embeds = [
    ...(uris.length
      ? [
          `${count(uris.length, 'base64 data: URI')} (${[...new Set(uris.map((item) => item.mime))].join(', ')}; ${sum(uris)})`,
        ]
      : []),
    ...(blocks.length ? [`${count(blocks.length, 'block')} of base64 text (${sum(blocks)})`] : []),
  ]
  const kinds = [...new Set(found.map((item) => kindOf(item.mime)))]
  return [
    `Refused, nothing was written: this HTML embeds ${embeds.join(' and ')}.`,
    'A frame is sent whole to every viewer and agent on each edit, and every earlier state of it is kept, so files go in by URL, never inline. For each one:',
    ...kinds.map((kind) => `- ${advice(kind, surface)}`),
    `Then send the HTML again without the ${uris.length ? 'data: URIs' : 'base64'}${uris.length && blocks.length ? ' and the base64 blocks' : ''}.`,
  ].join('\n')
}

/** A frame's HTML in every form an agent may have read it in (stored, compact, and the full
 *  form with what the canvas supplies): what a write may carry over without adding it, for
 *  `inlineDataRefusal`'s `existing`. One rule for MCP set_frame_html and the canvas write
 *  entry's edits (server/canvas/canvasWrites.ts). */
export function heldForms(frame: Frame): string[] {
  return heldText(serverFrameForms(frame))
}

/** A frame's stored HTML, what the resident counts as already in a frame, or nothing while
 *  its HTML is not in memory. */
export function storedHtmlOf(frame: { html: string }): string {
  try {
    return typeof frame.html === 'string' ? frame.html : ''
  } catch {
    return ''
  }
}
