/** The built-in agent stages large documents on a frame it already has an ID for. */
export const MAX_REWRITE_CHUNK_CHARS = 12_000
export const MAX_REWRITE_CHARS = 100_000
const MIN_HTML_CHARS = 80

export const CHUNK_HINT = `at most ${MAX_REWRITE_CHUNK_CHARS.toLocaleString('en-US')} characters`
export const DOCUMENT_HINT = `Complete, self-contained HTML document ending in </html>, ${MIN_HTML_CHARS} to ${MAX_REWRITE_CHUNK_CHARS.toLocaleString('en-US')} characters after trimming.`
export const LARGE_FRAME_HINT =
  `For a large new design with no frame yet, call create_frame with a small, complete first version (${MIN_HTML_CHARS} characters minimum) at the intended size. ` +
  `Use the returned frame ID or the existing frame ID for begin_frame_rewrite, then append_frame_rewrite in chunks of ${CHUNK_HINT} (${MAX_REWRITE_CHARS.toLocaleString('en-US')} total), then commit_frame_rewrite.`

export function completeHtml(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const html = value.trim()
  if (html.length < MIN_HTML_CHARS || !/<html(?:\s|>)/i.test(html) || !/<\/html>\s*$/i.test(html)) return undefined
  return html
}
