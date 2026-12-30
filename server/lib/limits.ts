/** The largest HTML document any acquisition path turns into a frame: a
 *  webpage import, a Context.dev capture, or a snippet snapshot. */
export const MAX_FRAME_HTML_BYTES = 3_000_000

/** CSS that stays in an imported frame after unused rules are pruned. Sized
 *  to leave room for the page's own markup under MAX_FRAME_HTML_BYTES. */
export const MAX_IMPORT_CSS_BYTES = 2_000_000

/** Bound downloads before pruning because a single remote stylesheet can be several megabytes. */
export const MAX_IMPORT_CSS_FETCH_BYTES = 8_000_000

/** Sitemap and HTML bytes read per document while discovering a site's pages. */
export const MAX_DISCOVERY_BYTES = 2_000_000
