/* a tag opener admits no space after the `<`, which keeps prose like
   "widths under &lt; 600px" out of the match */
const ESCAPED_TAG = /&(?:lt|#0*60|#[xX]0*3[cC]);[/!a-zA-Z]/

/* Decoding entities in real markup could turn an escaped code sample into live elements. */
export function looksEscapedHtml(html: string): boolean {
  return !html.includes('<') && ESCAPED_TAG.test(html)
}

/** Reverse one level of HTML escaping. `&amp;` goes last so `&amp;lt;` → `&lt;`. */
export function decodeEscapedHtml(html: string): string {
  return html
    .replace(/&(?:lt|#0*60|#[xX]0*3[cC]);/g, '<')
    .replace(/&(?:gt|#0*62|#[xX]0*3[eE]);/g, '>')
    .replace(/&(?:quot|#0*34|#[xX]0*22);/g, '"')
    .replace(/&(?:apos|#0*39|#[xX]0*27);/g, "'")
    .replace(/&(?:amp|#0*38|#[xX]0*26);/g, '&')
}

export function repairEscapedHtml(html: string): string {
  return looksEscapedHtml(html) ? decodeEscapedHtml(html) : html
}

/** Told to the agent whenever a write was repaired, so it stops escaping. */
export const ESCAPED_HTML_NOTE =
  'That HTML arrived escaped (&lt;div&gt; where <div> belongs), which renders as visible source text on the canvas. Doop decoded it so the frame still shows a design — send raw markup from here on: these tools take HTML exactly as written, no escaping.'
