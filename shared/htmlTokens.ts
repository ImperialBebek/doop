export type HtmlToken =
  /** text between tags; `raw` for a raw-text element's content */
  | { kind: 'text'; start: number; end: number; raw?: true }
  /** `name` in ASCII lowercase; `end` is just past the `>` */
  | { kind: 'tag'; name: string; closing: boolean; start: number; end: number }
  /** a comment, or what the tokenizer reads as one (`<?xml …>`, `<!x>`, `</ 3>`) */
  | { kind: 'comment'; start: number; end: number }
  | { kind: 'doctype'; start: number; end: number }
  /** a tag, comment or raw-text element whose end has not arrived: it runs to the end */
  | { kind: 'unfinished'; start: number; end: number }

const RAW_TEXT = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript'])

const isAsciiAlpha = (code: number) => (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
/* the tokenizer's whitespace: tab, line feed, form feed, carriage return, space */
const isSpace = (code: number) => code === 32 || code === 9 || code === 10 || code === 12 || code === 13
const ends = (code: number) => isSpace(code) || code === 47 /* / */ || code === 62 /* > */

function asciiLower(text: string): string {
  return /[A-Z]/.test(text) ? text.replace(/[A-Z]/g, (char) => String.fromCharCode(char.charCodeAt(0) + 32)) : text
}

/** The `>` that ends the tag whose `<` is at `lt`, or -1 when it has not arrived. */
export function tagEndAt(html: string, lt: number): number {
  let value = false
  for (let i = lt + 1; i < html.length; i++) {
    const code = html.charCodeAt(i)
    if (code === 62) return i
    if (value && (code === 34 || code === 39)) {
      const close = html.indexOf(html[i]!, i + 1)
      if (close === -1) return -1
      i = close
      value = false
    } else if (code === 61 /* = */) value = true
    else if (!isSpace(code)) value = false
  }
  return -1
}

/* the end of a comment opened at `lt` (just past its `>`), or -1 */
function commentEnd(html: string, lt: number): number {
  const body = lt + 4
  if (html[body] === '>') return body + 1
  if (html.startsWith('->', body)) return body + 2
  /* the first `--` followed by `>` or `!>`: never searched past it, so reading stays linear */
  for (let at = html.indexOf('--', body); at !== -1; at = html.indexOf('--', at + 1)) {
    if (html[at + 2] === '>') return at + 3
    if (html[at + 2] === '!' && html[at + 3] === '>') return at + 4
  }
  return -1
}

/* where the end tag closing raw text named `name` starts, from `from`, or -1 */
function rawTextEnd(html: string, name: string, from: number): number {
  for (let at = html.indexOf('</', from); at !== -1; at = html.indexOf('</', at + 2)) {
    const after = at + 2 + name.length
    if (asciiLower(html.slice(at + 2, after)) === name && (after === html.length || ends(html.charCodeAt(after))))
      return at
  }
  return -1
}

/** The tokens of `html` in order, from its start. */
export function* htmlTokens(html: string): Generator<HtmlToken> {
  let i = 0
  while (i < html.length) {
    const lt = html.indexOf('<', i)
    if (lt === -1) {
      yield { kind: 'text', start: i, end: html.length }
      return
    }
    if (lt > i) yield { kind: 'text', start: i, end: lt }
    i = lt
    const next = html.charCodeAt(lt + 1)
    const closing = next === 47 /* / */
    if (isAsciiAlpha(closing ? html.charCodeAt(lt + 2) : next)) {
      const end = tagEndAt(html, lt)
      if (end === -1) {
        yield { kind: 'unfinished', start: lt, end: html.length }
        return
      }
      const from = closing ? lt + 2 : lt + 1
      let nameEnd = from
      while (nameEnd < end && !ends(html.charCodeAt(nameEnd))) nameEnd++
      const name = asciiLower(html.slice(from, nameEnd))
      i = end + 1
      if (closing || !RAW_TEXT.has(name)) {
        yield { kind: 'tag', name, closing, start: lt, end: i }
        if (name === 'plaintext' && !closing) {
          if (i < html.length) yield { kind: 'text', start: i, end: html.length, raw: true }
          return
        }
        continue
      }
      const close = rawTextEnd(html, name, i)
      /* the element is unfinished until its end tag's `>` has arrived too */
      if (close === -1 || tagEndAt(html, close) === -1) {
        yield { kind: 'unfinished', start: lt, end: html.length }
        return
      }
      yield { kind: 'tag', name, closing, start: lt, end: i }
      if (close > i) yield { kind: 'text', start: i, end: close, raw: true }
      i = close
      continue
    }
    /* `<` before anything that cannot start markup is text; at the very end it may yet */
    if (lt + 1 >= html.length || (closing && lt + 2 >= html.length)) {
      yield { kind: 'unfinished', start: lt, end: html.length }
      return
    }
    if (next !== 33 /* ! */ && next !== 63 /* ? */ && !closing) {
      yield { kind: 'text', start: lt, end: lt + 1 }
      i = lt + 1
      continue
    }
    const comment = html.startsWith('<!--', lt)
    const end = comment ? commentEnd(html, lt) : html.indexOf('>', lt + 2) + 1
    if (end <= 0) {
      yield { kind: 'unfinished', start: lt, end: html.length }
      return
    }
    const doctype = !comment && asciiLower(html.slice(lt + 2, lt + 9)) === 'doctype'
    yield { kind: doctype ? 'doctype' : 'comment', start: lt, end }
    i = end
  }
}

/**
 * The stretches of `html` in which no tag can start: every comment and doctype, and every
 * raw-text element whole, from its start tag to the end of its end tag. One still open at the
 * end is not counted (mid-stream, it may yet close). In document order.
 */
export function opaqueRanges(html: string): [number, number][] {
  const ranges: [number, number][] = []
  let rawOpen = -1
  for (const token of htmlTokens(html)) {
    if (token.kind === 'comment' || token.kind === 'doctype') ranges.push([token.start, token.end])
    else if (token.kind === 'tag' && !token.closing && RAW_TEXT.has(token.name)) rawOpen = token.start
    else if (token.kind === 'tag' && token.closing && rawOpen !== -1) {
      ranges.push([rawOpen, token.end])
      rawOpen = -1
    }
  }
  return ranges
}
