/* What is selected in the open text, found again in the element that takes its place once somebody else has changed it.
   Both are read as lines of characters, whatever elements these are in. */

/** Characters of a text that stand together, from `offset` in `node` on. What has none counts as one, and stands in
 *  front of that place: the end of a line, an image. */
interface Piece {
  characters: string
  node: Node
  offset: number
}

/** White space with a line break in it, which the source is laid out with. */
const SOURCE_BREAK = /([\t\r\f ]*\n[\t\n\r\f ]*)/

/** The text with `\n` between its lines, whether a line has an element of its own, a `<br>` in front or neither. How its
 *  source is laid out makes no difference, unless the text is set to keep that. */
function piecesOf(text: Element): Piece[] {
  const pieces: Piece[] = []
  /* the end of a line, or a break in the source: it counts once something follows, in the same line for a break */
  let held: Piece | undefined
  const add = (characters: string, node: Node, offset: number) => {
    if (held) pieces.push(held)
    held = undefined
    pieces.push({ characters, node, offset })
  }
  const hold = (characters: '\n' | ' ', node: Node, offset: number) => {
    const last = pieces.at(-1)
    if (!last || last.characters.endsWith('\n') || held?.characters === '\n') return
    held = { node, offset, ...held, characters }
  }
  const addText = (node: Text, parent: Element) => {
    if (getComputedStyle(parent).whiteSpace.startsWith('pre')) return add(node.data, node, 0)
    let offset = 0
    for (const part of node.data.split(SOURCE_BREAK)) {
      if (part.includes('\n')) hold(' ', node, offset)
      else if (part) add(part, node, offset)
      offset += part.length
    }
  }
  const read = (parent: Element) =>
    parent.childNodes.forEach((node, offset) => {
      if (node instanceof Text && node.data) addText(node, parent)
      if (node.nodeType !== 1) return
      if (!node.firstChild || !(node instanceof HTMLElement)) {
        add(node.nodeName === 'BR' ? '\n' : '\ufffc', parent, offset)
        return
      }
      const isLine = !getComputedStyle(node).display.startsWith('inline')
      if (isLine) hold('\n', parent, offset)
      read(node)
      if (isLine) hold('\n', node, node.childNodes.length)
    })
  read(text)
  return [...pieces, { ...(held ?? { node: text, offset: text.childNodes.length }), characters: '' }]
}

/** Without the `<br>` at the very end, which starts no line: it keeps an empty last line open. */
const charactersOf = (pieces: Piece[]) =>
  pieces
    .map(({ characters }) => characters)
    .join('')
    .replace(/\n$/, '')

function countBefore(pieces: Piece[], node: Node, offset: number): number {
  const place = document.createRange()
  place.setStart(node, offset)
  let count = 0
  for (const piece of pieces) {
    const isIn = piece.node === node && node.nodeType === 3 && offset <= piece.offset + piece.characters.length
    if (isIn) return count + Math.max(offset - piece.offset, 0)
    if (place.comparePoint(piece.node, piece.offset) >= 0) break
    count += piece.characters.length
  }
  return count
}

function placeAfter(pieces: Piece[], count: number): [Node, number] {
  for (const { characters, node, offset } of pieces) {
    if (count < characters.length) return [node, offset + count]
    count -= characters.length
  }
  const { node, offset } = pieces.at(-1)!
  return [node, offset]
}

/** How far around a place its line is compared with what is there now. */
const REACH = 100
/** How many pairs of lines or characters are compared: more would keep the page waiting. */
const MOST_COMPARED = 4_000_000

/** Where a place is in the changed text, and whether anything beside it is left to tell. */
interface Found {
  at: number
  isSure: boolean
}

/** Where a place `at` characters into `was` is in `now`: in the same line, and there at the same end or beside the same
 *  character. That is the one before it, or the one after it where a selection begins, so that what somebody else has
 *  put there is not selected with the rest. */
function followed(at: number, was: string, now: string, begins: boolean): Found {
  const [lines, linesNow] = [was.split('\n'), now.split('\n')]
  const line = lineAt(was, at)
  const from = lines[line]!
  const inLine = at - startOf(lines, line)
  const isAfter = inLine === 0 || (begins && inLine < from.length)

  const found = lineOf(line, isAfter ? inLine : inLine - 1, lines, linesNow)
  const lineNow = found ?? Math.min(line, linesNow.length - 1)
  const to = linesNow[lineNow]!
  const start = startOf(linesNow, lineNow)
  /* an end of a line is one still, unless the line may have been joined to another */
  if (linesNow.length >= lines.length) {
    if (inLine === 0) return { at: start, isSure: found !== undefined }
    if (inLine === from.length) return { at: start + to.length, isSure: found !== undefined }
  }
  if (from === to) return { at: start + inLine, isSure: true }
  const places = placesOf(from, inLine, to)
  const [before, behind] = [places[inLine - 1], places[inLine]]
  const beside = before === undefined || (isAfter && behind !== undefined) ? behind : before + 1
  if (beside !== undefined) return { at: start + beside, isSure: true }
  /* with neither side left, what it stood in was replaced: behind what is there instead */
  const next = places.slice(inLine).find((place) => place !== undefined)
  return { at: start + (next ?? to.length), isSure: false }
}

const lineAt = (text: string, at: number) => text.slice(0, at).split('\n').length - 1
const startOf = (lines: string[], line: number) => lines.slice(0, line).reduce((sum, { length }) => sum + length + 1, 0)

/** Which line a line is now. One nobody has changed is told by its place among the others, or by what it says if it has
 *  been moved. A changed one is where most of what it said around this character is, in the lines that are new. */
function lineOf(line: number, character: number, lines: string[], linesNow: string[]): number | undefined {
  /* a text's start and end are where they were, which tells lines that say the same apart */
  const framed = (all: string[]) => ['\n', ...all, '\n']
  const unchanged = aligned(framed(lines), framed(linesNow), line + 1)
    .slice(1, -1)
    .map((place) => place && place - 1)
  if (unchanged[line] !== undefined) return unchanged[line]
  const others = [...linesNow.keys()].filter((index) => !unchanged.includes(index))
  const moved = others.find((index) => linesNow[index] === lines[line])
  if (moved !== undefined) return moved

  const added = others.filter((index) => !lines.includes(linesNow[index]!))
  const said = added.map((index) => linesNow[index]).join('\n')
  const places = placesOf(lines[line]!, character, said)
  const distance = (index: number) => Math.abs(index - character)
  const [nearest] = [...places.keys()]
    .filter((index) => places[index] !== undefined)
    .sort((one, other) => distance(one) - distance(other))
  return nearest === undefined ? undefined : added[lineAt(said, places[nearest]!)]
}

/** Where the characters of a line around one of them are in what is there now, by their number in the line. One that
 *  stands alone there, neither beside another nor at an end of a line, may be the same by chance. */
function placesOf(line: string, character: number, now: string): (number | undefined)[] {
  const found = aligned(`\n${line}\n`, `\n${now}\n`, character + 1, REACH)
  return Array.from({ length: line.length }, (_, index) => {
    const place = found[index + 1]
    if (place === undefined) return undefined
    return found[index] === place - 1 || found[index + 2] === place + 1 ? place - 1 : undefined
  })
}

/** Where the parts of one, its lines or characters, are in the other. What both begin or end with is where it was, but
 *  for the last of it: that much may be the same by chance. The rest is found around the part `near`: along the stretch
 *  that the two have most of in the same order, whatever was put in, taken out or changed on the way (Smith and
 *  Waterman's local alignment). */
function aligned(
  one: ArrayLike<string>,
  other: ArrayLike<string>,
  near: number,
  reach = Infinity,
): (number | undefined)[] {
  const further = other.length - one.length
  const shorter = Math.min(one.length, other.length)
  let start = 0
  while (start < shorter && one[start] === other[start]) start++
  let end = one.length
  while (end > one.length - shorter + start && one[end - 1] === other[end - 1 + further]) end--
  start = Math.max(0, start - REACH)
  end = Math.min(one.length, end + REACH)
  const found = Array.from({ length: one.length }, (_, i) => (i < start ? i : i < end ? undefined : i + further))

  const width = end + further - start + 1
  const rows = Math.min(reach, Math.floor(MOST_COMPARED / 2 / width))
  const first = Math.max(start, near - rows)
  const height = Math.max(0, Math.min(end, near + rows) - first)
  const scores = new Uint16Array((height + 1) * width)
  let best = 0
  for (let i = 0; i < height; i++) {
    const part = one[first + i]
    for (let j = 0; j < width - 1; j++) {
      const at = (i + 1) * width + j + 1
      const both = scores[at - width - 1]! + (part === other[start + j] ? 4 : -1)
      scores[at] = Math.max(0, both, scores[at - width]! - 1, scores[at - 1]! - 1)
      if (scores[at]! > scores[best]!) best = at
    }
  }
  for (let at = best; scores[at];) {
    const [i, j] = [first + Math.floor(at / width) - 1, start + (at % width) - 1]
    if (scores[at] === scores[at - 1]! - 1) at--
    else if (scores[at] === scores[at - width]! - 1) at -= width
    else {
      if (one[i] === other[j]) found[i] = j
      at -= width + 1
    }
  }
  return found
}

/** What is selected in `text`, to be selected again in the element that has its place by then. When what was at one end
 *  of it is gone, nothing is: the next key would take out what somebody else has written. */
export function selectedIn(text: Element): (now: Element) => void {
  const selection = getSelection()
  if (!selection || !text.contains(selection.anchorNode) || !text.contains(selection.focusNode)) return () => {}
  const pieces = piecesOf(text)
  const was = charactersOf(pieces)
  const anchor = Math.min(countBefore(pieces, selection.anchorNode!, selection.anchorOffset), was.length)
  const focus = Math.min(countBefore(pieces, selection.focusNode!, selection.focusOffset), was.length)
  const isAll = anchor !== focus && Math.abs(anchor - focus) === was.length
  return (element) => {
    const piecesNow = piecesOf(element)
    const now = charactersOf(piecesNow)
    const place = (at: number, begins: boolean): Found =>
      isAll ? { at: begins ? 0 : now.length, isSure: true } : followed(at, was, now, begins)
    const [first, last] = [place(Math.min(anchor, focus), anchor !== focus), place(Math.max(anchor, focus), false)]
    const start = first.isSure && last.isSure && first.at < last.at ? first : last
    const [from, to] = anchor < focus ? [start, last] : [last, start]
    getSelection()!.setBaseAndExtent(...placeAfter(piecesNow, from.at), ...placeAfter(piecesNow, to.at))
  }
}
