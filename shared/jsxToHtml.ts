/* Treat imported JSX as data. Never evaluate its expressions. */

export class JsxError extends Error {
  readonly line: number
  readonly column: number

  constructor(message: string, source: string, offset: number) {
    const before = source.slice(0, offset).split('\n')
    const line = before.length
    const column = (before.at(-1)?.length ?? 0) + 1
    super(`${message} (line ${line}, column ${column})`)
    this.name = 'JsxError'
    this.line = line
    this.column = column
  }
}

type Literal = string | number | boolean | null | undefined | Literal[] | { [key: string]: Literal }

interface Attribute {
  name: string
  value: Literal
}

type Node = { kind: 'text'; text: string } | { kind: 'raw'; html: string } | Element

interface Element {
  kind: 'element'
  /** empty for a fragment */
  tag: string
  attributes: Attribute[]
  children: Node[]
}

/** an attribute value that says "leave this attribute out" (a handler, `key`, `ref`) */
const SKIPPED = Symbol('skipped')

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  copy: '©',
  reg: '®',
  trade: '™',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  middot: '·',
  bull: '•',
  rarr: '→',
  larr: '←',
  uarr: '↑',
  darr: '↓',
  times: '×',
  laquo: '«',
  raquo: '»',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  deg: '°',
  euro: '€',
  pound: '£',
  yen: '¥',
  cent: '¢',
}

const ESCAPES: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0' }

/** JSX text and quoted attributes take HTML entities; an unknown one stays as written. */
function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (whole, body: string) => {
    if (body[0] !== '#') return ENTITIES[body] ?? whole
    const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10)
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole
  })
}

/** JSX's own rule for text between tags: a line break and the indentation around it are layout
 *  of the source, not content; what is left on each line is joined by one space. */
function jsxText(raw: string): string {
  const lines = raw.split(/\r\n|\n|\r/)
  const kept: string[] = []
  lines.forEach((line, index) => {
    let text = line.replace(/\t/g, ' ')
    if (index > 0) text = text.replace(/^ +/, '')
    if (index < lines.length - 1) text = text.replace(/ +$/, '')
    if (text) kept.push(text)
  })
  return decodeEntities(kept.join(' '))
}

class Reader {
  readonly source: string
  at: number

  constructor(source: string, at: number) {
    this.source = source
    this.at = at
  }

  fail(message: string, offset = this.at): never {
    throw new JsxError(message, this.source, offset)
  }

  peek(length = 1): string {
    return this.source.slice(this.at, this.at + length)
  }

  space(): void {
    for (;;) {
      const rest = this.source.slice(this.at)
      const blank = /^\s+/.exec(rest)?.[0] ?? /^\/\/[^\n]*/.exec(rest)?.[0] ?? /^\/\*[\s\S]*?\*\//.exec(rest)?.[0]
      if (!blank) return
      this.at += blank.length
    }
  }

  take(text: string): boolean {
    if (!this.source.startsWith(text, this.at)) return false
    this.at += text.length
    return true
  }

  expect(text: string): void {
    if (!this.take(text)) this.fail(`expected "${text}"`)
  }

  match(pattern: RegExp): string | undefined {
    const found = pattern.exec(this.source.slice(this.at))?.[0]
    if (found !== undefined) this.at += found.length
    return found
  }
}

function readString(reader: Reader): string {
  const quote = reader.peek()
  const start = reader.at
  reader.at += 1
  let text = ''
  for (;;) {
    const char = reader.source[reader.at]
    if (char === undefined) reader.fail('a string is never closed', start)
    reader.at += 1
    if (char === quote) return text
    if (quote === '`' && char === '$' && reader.peek() === '{')
      reader.fail('a template literal with ${…} is not a literal', reader.at - 1)
    if (char !== '\\') {
      text += char
      continue
    }
    const escaped = reader.source[reader.at] ?? ''
    reader.at += 1
    if (escaped === 'u' || escaped === 'x') {
      const hex =
        escaped === 'x'
          ? reader.match(/^[0-9a-f]{2}/i)
          : (reader.match(/^\{[0-9a-f]+\}/i)?.slice(1, -1) ?? reader.match(/^[0-9a-f]{4}/i))
      if (!hex) reader.fail('a bad escape in a string', reader.at - 2)
      text += String.fromCodePoint(parseInt(hex, 16))
    } else if (escaped === '\n') continue
    else if (escaped === '\r') reader.take('\n')
    else text += ESCAPES[escaped] ?? escaped
  }
}

/** One literal: text, a number, true / false / null / undefined, an object or a list of them. */
function readLiteral(reader: Reader): Literal {
  reader.space()
  const start = reader.at
  const next = reader.peek()
  if (next === '"' || next === "'" || next === '`') return readString(reader)
  if (next === '{') {
    reader.at += 1
    const object: { [key: string]: Literal } = {}
    for (;;) {
      reader.space()
      if (reader.take('}')) return object
      const quoted = reader.peek() === '"' || reader.peek() === "'"
      const key = quoted ? readString(reader) : reader.match(/^[\w$-]+/)
      if (key === undefined) reader.fail('expected a property name')
      reader.space()
      reader.expect(':')
      object[key] = readLiteral(reader)
      reader.space()
      if (!reader.take(',') && reader.peek() !== '}') reader.fail('expected "," or "}"')
    }
  }
  if (next === '[') {
    reader.at += 1
    const list: Literal[] = []
    for (;;) {
      reader.space()
      if (reader.take(']')) return list
      list.push(readLiteral(reader))
      reader.space()
      if (!reader.take(',') && reader.peek() !== ']') reader.fail('expected "," or "]"')
    }
  }
  const number = reader.match(/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?(?![\w$])/i)
  if (number !== undefined) return Number(number)
  const word = reader.match(/^[A-Za-z_$][\w$]*/)
  if (word === 'true') return true
  if (word === 'false') return false
  if (word === 'null') return null
  if (word === 'undefined') return undefined
  return reader.fail('only literal values can be converted, and this is an expression', start)
}

/** Steps over `{ … }` without reading it: braces balanced, strings and comments passed over. */
function skipBraces(reader: Reader): void {
  const start = reader.at
  reader.expect('{')
  let depth = 1
  while (depth > 0) {
    const char = reader.peek()
    if (!char) reader.fail('a "{" is never closed', start)
    if (char === '"' || char === "'") readString(reader)
    else if (char === '`') skipTemplate(reader)
    else if (reader.peek(2) === '//' || reader.peek(2) === '/*') reader.space()
    else {
      if (char === '{') depth += 1
      if (char === '}') depth -= 1
      reader.at += 1
    }
  }
}

function skipTemplate(reader: Reader): void {
  const start = reader.at
  reader.at += 1
  for (;;) {
    const char = reader.peek()
    if (!char) reader.fail('a template literal is never closed', start)
    if (char === '\\') reader.at += 2
    else if (reader.peek(2) === '${') {
      reader.at += 1
      skipBraces(reader)
    } else {
      reader.at += 1
      if (char === '`') return
    }
  }
}

/** what React keeps out of markup, whatever its value */
function isLeftOut(name: string): boolean {
  return name === 'key' || name === 'ref' || /^on[A-Z]/.test(name) || name.startsWith('suppress') || name === 'children'
}

function readAttribute(reader: Reader): Attribute | typeof SKIPPED {
  const start = reader.at
  if (reader.peek() === '{') reader.fail('a spread ({...props}) cannot be converted')
  const name = reader.match(/^[A-Za-z_$][\w$.:-]*/)
  if (!name) return reader.fail('expected an attribute name')
  reader.space()
  if (!reader.take('=')) return isLeftOut(name) ? SKIPPED : { name, value: true }
  reader.space()
  const next = reader.peek()
  if (next === '"' || next === "'") {
    reader.at += 1
    const end = reader.source.indexOf(next, reader.at)
    if (end < 0) reader.fail('an attribute value is never closed', start)
    const value = decodeEntities(reader.source.slice(reader.at, end))
    reader.at = end + 1
    return isLeftOut(name) ? SKIPPED : { name, value }
  }
  if (next !== '{') reader.fail('expected an attribute value')
  if (isLeftOut(name)) {
    skipBraces(reader)
    return SKIPPED
  }
  reader.at += 1
  const value = readLiteral(reader)
  reader.space()
  reader.expect('}')
  return { name, value }
}

function literalNodes(value: Literal, reader: Reader, at: number): Node[] {
  if (typeof value === 'string') return value ? [{ kind: 'text', text: value }] : []
  if (typeof value === 'number') return [{ kind: 'text', text: String(value) }]
  if (value === null || value === undefined || typeof value === 'boolean') return []
  if (Array.isArray(value)) return value.flatMap((item) => literalNodes(item, reader, at))
  return reader.fail('an object is not something to render', at)
}

function readChildren(reader: Reader, tag: string, opened: number): Node[] {
  const children: Node[] = []
  for (;;) {
    const text = reader.match(/^[^<{]+/)
    if (text !== undefined) {
      if (/[>}]/.test(text) && tag !== 'style' && tag !== 'script')
        reader.fail('">" and "}" in text must be written as {\'>\'} or an entity', reader.at - text.length)
      const cleaned = jsxText(text)
      if (cleaned) children.push({ kind: 'text', text: cleaned })
      continue
    }
    if (!reader.peek()) reader.fail(`<${tag}> is never closed`, opened)
    if (reader.peek() === '{') {
      const at = reader.at
      reader.at += 1
      reader.space()
      if (reader.take('}')) continue
      const value = readLiteral(reader)
      reader.space()
      reader.expect('}')
      children.push(...literalNodes(value, reader, at))
      continue
    }
    if (reader.peek(2) === '</') {
      reader.at += 2
      reader.space()
      const closing = reader.match(/^[\w$.:-]*/) ?? ''
      if (closing !== tag) reader.fail(`</${closing}> closes <${tag}>`)
      reader.space()
      reader.expect('>')
      return children
    }
    children.push(readElement(reader))
  }
}

function readElement(reader: Reader): Element {
  const opened = reader.at
  reader.expect('<')
  const tag = reader.match(/^[\w$.:-]*/) ?? ''
  if (/^[A-Z]/.test(tag) || tag.includes('.'))
    reader.fail(`<${tag}> is a component, and only plain elements can be converted`, opened)
  const attributes: Attribute[] = []
  for (;;) {
    reader.space()
    if (reader.take('/>')) return { kind: 'element', tag, attributes, children: [] }
    if (reader.take('>')) break
    if (!reader.peek()) reader.fail(`<${tag}> is never closed`, opened)
    const attribute = readAttribute(reader)
    if (attribute !== SKIPPED) attributes.push(attribute)
  }
  return { kind: 'element', tag, attributes, children: readChildren(reader, tag, opened) }
}

/** Where the markup starts: the source may be the bare JSX, or a component around it
 *  (`export default function Hero() { return ( <div>…</div> ) }`). */
function readRoots(source: string): Node[] {
  const lead = /^\s*/.exec(source)?.[0].length ?? 0
  if (source[lead] === '<') {
    const reader = new Reader(source, lead)
    const roots: Node[] = []
    while (reader.peek()) {
      roots.push(readElement(reader))
      reader.space()
    }
    return roots
  }
  const returned = /\breturn\s*\(?\s*(?=<)/.exec(source)
  const arrow = /=>\s*\(?\s*(?=<)/.exec(source)
  // Paper's get_jsx answers the expression alone, in parentheses: `( <div>…</div> )`.
  const wrapped = /^\s*\(\s*(?=<)/.exec(source)
  const found = wrapped ?? returned ?? arrow
  if (!found) throw new JsxError('no JSX found', source, 0)
  const reader = new Reader(source, found.index + found[0].length)
  const root = readElement(reader)
  /* one design a file: markup returned further down would be another component, and which of the
     two is the design cannot be told, so neither is taken */
  /* comments are not code: blanked, at their own length, so a place found is still the source's */
  const rest = source.slice(reader.at).replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (comment) => ' '.repeat(comment.length))
  const second = /\breturn\s*\(?\s*<|=>\s*\(?\s*</.exec(rest)
  if (second)
    throw new JsxError('more than one component: keep the design alone in its file', source, reader.at + second.index)
  if (wrapped && /[^\s);]/.test(rest)) {
    const stray = /[^\s);]/.exec(rest)?.index ?? 0
    throw new JsxError('only one expression can be converted', source, reader.at + stray)
  }
  return [root]
}

const VOID = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'source',
  'track',
  'wbr',
])

/** on in markup when true, gone when false */
const BOOLEAN = new Set(
  'allowfullscreen async autofocus autoplay checked controls default defer disabled formnovalidate hidden inert itemscope loop multiple muted nomodule novalidate open playsinline readonly required reversed selected'.split(
    ' ',
  ),
)

/** written as the words "true" and "false" */
const SPELLED = new Set(['contenteditable', 'draggable', 'spellcheck', 'focusable', 'autoReverse', 'preserveAlpha'])

const RENAMED: Record<string, string> = {
  className: 'class',
  htmlFor: 'for',
  acceptCharset: 'accept-charset',
  httpEquiv: 'http-equiv',
  defaultValue: 'value',
  defaultChecked: 'checked',
  xlinkHref: 'xlink:href',
  xlinkTitle: 'xlink:title',
  xmlnsXlink: 'xmlns:xlink',
  xmlSpace: 'xml:space',
  xmlLang: 'xml:lang',
}

/** SVG's presentation attributes, which React spells in camelCase and SVG with hyphens; every
 *  other SVG attribute (viewBox, gradientUnits, stdDeviation) keeps its capitals */
const SVG_HYPHENATED = new Set(
  'accentHeight alignmentBaseline arabicForm baselineShift capHeight clipPath clipRule colorInterpolation colorInterpolationFilters colorProfile colorRendering dominantBaseline enableBackground fillOpacity fillRule floodColor floodOpacity fontFamily fontSize fontSizeAdjust fontStretch fontStyle fontVariant fontWeight glyphName glyphOrientationHorizontal glyphOrientationVertical horizAdvX horizOriginX imageRendering letterSpacing lightingColor markerEnd markerMid markerStart overlinePosition overlineThickness paintOrder panose1 pointerEvents renderingIntent shapeRendering stopColor stopOpacity strikethroughPosition strikethroughThickness strokeDasharray strokeDashoffset strokeLinecap strokeLinejoin strokeMiterlimit strokeOpacity strokeWidth textAnchor textDecoration textRendering transformOrigin underlinePosition underlineThickness unicodeBidi unicodeRange unitsPerEm vAlphabetic vHanging vIdeographic vMathematical vectorEffect vertAdvY vertOriginX vertOriginY wordSpacing writingMode xHeight'.split(
    ' ',
  ),
)

/** CSS properties whose bare number is a number, not a length in px (React DOM's list) */
const UNITLESS = new Set(
  'animationIterationCount aspectRatio borderImageOutset borderImageSlice borderImageWidth boxFlex boxFlexGroup boxOrdinalGroup columnCount columns flex flexGrow flexPositive flexShrink flexNegative flexOrder gridArea gridRow gridRowEnd gridRowSpan gridRowStart gridColumn gridColumnEnd gridColumnSpan gridColumnStart fontWeight lineClamp lineHeight opacity order orphans scale tabSize widows zIndex zoom fillOpacity floodOpacity stopOpacity strokeDasharray strokeDashoffset strokeMiterlimit strokeOpacity strokeWidth MozAnimationIterationCount MozBoxFlex MozBoxFlexGroup MozLineClamp msAnimationIterationCount msFlex msZoom msFlexGrow msFlexNegative msFlexOrder msFlexPositive msFlexShrink msGridColumn msGridColumnSpan msGridRow msGridRowSpan WebkitAnimationIterationCount WebkitBoxFlex WebKitBoxFlexGroup WebkitBoxOrdinalGroup WebkitColumnCount WebkitColumns WebkitFlex WebkitFlexGrow WebkitFlexPositive WebkitFlexShrink WebkitLineClamp'.split(
    ' ',
  ),
)

function escapeText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function escapeAttribute(text: string): string {
  return escapeText(text).replace(/"/g, '&quot;')
}

function cssName(property: string): string {
  if (property.startsWith('--')) return property
  if (property === 'cssFloat') return 'float'
  return property.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`).replace(/^ms-/, '-ms-')
}

/** A `style` object as React writes it: camelCase to hyphens, px on a bare length. */
function cssText(style: { [key: string]: Literal }): string {
  const declarations: string[] = []
  for (const [property, value] of Object.entries(style)) {
    if (value === null || value === undefined || typeof value === 'boolean' || value === '') continue
    if (typeof value === 'object') throw new TypeError(`style.${property} is not a text or a number`)
    const custom = property.startsWith('--')
    const text =
      typeof value === 'number' && value !== 0 && !custom && !UNITLESS.has(property)
        ? `${value}px`
        : String(value).trim()
    declarations.push(`${cssName(property)}:${text}`)
  }
  return declarations.join(';')
}

function attributeName(name: string, svg: boolean): string {
  const renamed = RENAMED[name]
  if (renamed) return renamed
  if (name.startsWith('data-') || name.startsWith('aria-')) return name
  if (svg) return SVG_HYPHENATED.has(name) ? cssName(name) : name
  return name.toLowerCase()
}

/** One attribute as markup, or nothing when React would leave it out. */
function writeAttribute({ name, value }: Attribute, svg: boolean): string {
  if (name === 'dangerouslySetInnerHTML') return ''
  if (name === 'style' && typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const css = cssText(value)
    return css ? ` style="${escapeAttribute(css)}"` : ''
  }
  const written = attributeName(name, svg)
  if (value === null || value === undefined) return ''
  if (typeof value === 'object') throw new TypeError(`${name} is not a text or a number`)
  if (BOOLEAN.has(written)) return value ? ` ${written}=""` : ''
  if (typeof value === 'boolean') {
    if (written === 'download' || written === 'capture') return value ? ` ${written}=""` : ''
    const spelled = SPELLED.has(written) || written.startsWith('data-') || written.startsWith('aria-')
    return spelled ? ` ${written}="${value}"` : ''
  }
  return ` ${written}="${escapeAttribute(String(value))}"`
}

function innerHtmlOf(element: Element): string | undefined {
  const inner = element.attributes.find((attribute) => attribute.name === 'dangerouslySetInnerHTML')?.value
  if (typeof inner !== 'object' || inner === null || Array.isArray(inner)) return undefined
  return typeof inner.__html === 'string' ? inner.__html : undefined
}

function write(node: Node, svg: boolean, raw: boolean): string {
  if (node.kind === 'text') return raw ? node.text : escapeText(node.text)
  if (node.kind === 'raw') return node.html
  if (!node.tag) return node.children.map((child) => write(child, svg, raw)).join('')
  const inSvg = node.tag === 'svg' || (svg && node.tag !== 'foreignObject')
  const attributes = node.attributes.map((attribute) => writeAttribute(attribute, inSvg)).join('')
  if (VOID.has(node.tag) && !inSvg) return `<${node.tag}${attributes}>`
  /* a style or script element holds text as it is, never entities */
  const rawInside = !inSvg && (node.tag === 'style' || node.tag === 'script')
  const inside =
    innerHtmlOf(node) ??
    node.children.map((child) => write(child, node.tag === 'foreignObject' ? false : inSvg, rawInside)).join('')
  return `<${node.tag}${attributes}>${inside}</${node.tag}>`
}

/** The HTML React DOM would render for this JSX. Throws `JsxError` for JSX that is not static. */
export function jsxToHtml(source: string): string {
  try {
    return readRoots(source)
      .map((root) => write(root, false, false))
      .join('')
  } catch (error) {
    if (error instanceof TypeError) throw new JsxError(error.message, source, 0)
    throw error
  }
}

/** A frame's document around converted markup: no margin on the body, so the design starts at
 *  the frame's corner as it starts at its artboard's. */
export function jsxDocument(markup: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0}</style></head><body>${markup}</body></html>`
}
