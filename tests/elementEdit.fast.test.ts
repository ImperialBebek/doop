import { describe, expect, it } from 'vitest'
import { editElement } from '../shared/elementEdit.ts'

const TITLE = '<h1 class="big" data-doop-id="title0">Headline</h1>'
const HTML = `<!doctype html>
<html><head><style>p { color: red }</style></head>
<body>
  <main class='hero'>
    ${TITLE}
    <p>Price&nbsp;10 <br/> each</p>
  </main>
</body></html>`

const edited = (html: string, change: Parameters<typeof editElement>[1]) => {
  const edit = editElement(html, change)
  return edit.ok ? edit.html : edit.left
}
const inBody = (body: string) => `<!doctype html><html><head></head><body>${body}</body></html>`

describe('editElement', () => {
  it('puts the new markup in and leaves every other character as it was written', () => {
    const now = '<h1 class="big" data-doop-id="title0">Summer <b>sale</b></h1>'
    expect(edited(HTML, { element: 'title0', html: now })).toBe(HTML.replace(TITLE, now))
  })

  it('keeps the id on the element, whatever id the markup carries', () => {
    for (const id of ['', ' data-doop-id="other0"'])
      expect(edited(HTML, { element: 'title0', html: `<h2${id}>Sale</h2>` })).toBe(
        HTML.replace(TITLE, '<h2 data-doop-id="title0">Sale</h2>'),
      )
  })

  it('writes nothing where the element reads as asked already', () => {
    expect(edited(HTML, { element: 'title0', html: TITLE })).toBe('same')
    /* a save sent again after its answer was lost: its own first try is what stands there now */
    expect(edited(HTML, { element: 'title0', html: TITLE, was: '<h1>Before</h1>' })).toBe('same')
  })

  it('writes nothing where no element carries the id, however alike one is', () => {
    const lost = HTML.replace(' data-doop-id="title0"', '')
    expect(edited(lost, { element: 'title0', html: '<h1 class="big">Sale</h1>' })).toBe('gone')
  })

  it('writes nothing where two elements carry the id', () => {
    const twice = inBody(`${TITLE}${TITLE}`)
    expect(edited(twice, { element: 'title0', html: '<h1>Sale</h1>' })).toBe('gone')
  })

  it('puts an element back only while it is what the undo expects', () => {
    const undo = { element: 'title0', html: '<h1 class="big">Before</h1>' }
    expect(edited(HTML, { ...undo, was: '<h1 class="big">Headline</h1>' })).toBe(
      HTML.replace(TITLE, '<h1 class="big" data-doop-id="title0">Before</h1>'),
    )
    expect(edited(HTML, { ...undo, was: '<h1 class="big">Headline!</h1>' })).toBe('changed')
    expect(edited(HTML, { ...undo, was: '<h1>Headline</h1>' })).toBe('changed')
  })

  it('compares what the markup says, not how it is spelled', () => {
    const html = inBody(`<p class='a' data-doop-id=text00>Fish &amp; chips&nbsp;<br/></p>`)
    const was = '<p class="a" data-doop-id="text00">Fish &amp; chips\u00a0<br></p>'
    expect(edited(html, { element: 'text00', html: '<p>Salad</p>', was })).toBe(
      inBody('<p data-doop-id="text00">Salad</p>'),
    )
  })

  it.each([
    ['nothing', ''],
    ['text alone', 'Sale'],
    ['two elements', '<h1>Sale</h1><p>now</p>'],
    ['an element and text', '<h1>Sale</h1> now'],
    ['a paragraph closed by the block in it', '<p>Sale<div>now</div></p>'],
    ['the id once more inside it', '<h1><span data-doop-id="title0">Sale</span></h1>'],
  ])('refuses %s', (_what, html) => {
    expect(edited(HTML, { element: 'title0', html })).toBe('malformed')
  })

  it('refuses a block that would end the paragraph around the element', () => {
    const html = inBody('<p>Go: <a style="display:inline-block" data-doop-id="link00">Buy now</a></p>')
    expect(edited(html, { element: 'link00', html: '<a><ul><li>Buy now</li></ul></a>' })).toBe('malformed')
  })

  it.each(['pre', 'textarea'])('keeps a blank line a <%s> begins with', (tag) => {
    const html = inBody(`<${tag} data-doop-id="code00">\n\none</${tag}><p data-doop-id="text00">Text</p>`)
    const two = `<${tag} data-doop-id="code00">\n\ntwo</${tag}>`
    expect(edited(html, { element: 'code00', html: two })).toBe(html.replace('one', 'two'))
    /* an undo that takes the line out again, and one that puts it back */
    const without = `<${tag} data-doop-id="code00">one</${tag}>`
    const undone = html.replace('\n\none', 'one')
    expect(edited(html, { element: 'code00', html: without, was: two.replace('two', 'one') })).toBe(undone)
    expect(edited(undone, { element: 'code00', html: two.replace('two', 'one'), was: without })).toBe(html)
    /* and where the whole document is written out for something else */
    const loose = html.replace('<p data-doop-id="text00">Text</p>', '<div data-doop-id="text00">One <b>two</div>three')
    expect(edited(loose, { element: 'text00', html: '<div>One</div>' })).toContain(`>\n\none</${tag}>`)
  })

  it('takes a cell in its row and a shape in its drawing', () => {
    const cell = inBody('<table><tbody><tr><td data-doop-id="cell00">1</td><td>2</td></tr></tbody></table>')
    expect(edited(cell, { element: 'cell00', html: '<td>10</td>' })).toBe(
      cell.replace('<td data-doop-id="cell00">1</td>', '<td data-doop-id="cell00">10</td>'),
    )
    const label = inBody(
      '<svg viewBox="0 0 9 9"><text data-doop-id="label0" textLength="4">A</text><path d="M0 0"/></svg>',
    )
    expect(edited(label, { element: 'label0', html: '<text textLength="4">B</text>' })).toBe(
      label.replace(
        '<text data-doop-id="label0" textLength="4">A</text>',
        '<text textLength="4" data-doop-id="label0">B</text>',
      ),
    )
  })

  describe('the marks that the canvas keeps on the layer', () => {
    const marked = (attributes: string, text = 'Headline') =>
      HTML.replace(TITLE, `<h1 class="big" data-doop-id="title0"${attributes}>${text}</h1>`)
    const typed = (attributes = '') => `<h1 class="big" data-doop-id="title0"${attributes}>Sale</h1>`

    it('stay as somebody has set them while it was typed in', () => {
      const marks = ' data-doop-locked="true" data-doop-name="Hero" data-doop-action="back"'
      for (const was of [undefined, TITLE])
        expect(edited(marked(marks), { element: 'title0', html: typed(), was })).toBe(marked(marks, 'Sale'))
      const renamed = { html: typed(' data-doop-name="Title"'), was: TITLE.replace('>H', ' data-doop-name="Title">H') }
      expect(edited(marked(' data-doop-name="Hero"'), { element: 'title0', ...renamed })).toBe(
        marked(' data-doop-name="Hero"', 'Sale'),
      )
    })

    it('are found wherever they stand in the tag', () => {
      const first = HTML.replace(TITLE, '<h1 data-doop-locked="true" class="big" data-doop-id="title0">Headline</h1>')
      const change = { element: 'title0', html: typed(), was: TITLE }
      expect(edited(first, change)).toBe(marked(' data-doop-locked="true"', 'Sale'))
      expect(edited(first, { ...change, html: TITLE })).toBe('same')
    })

    it('do not come back with a text typed before somebody took them off', () => {
      const lock = ' data-doop-locked="true"'
      const was = TITLE.replace('>H', `${lock}>H`)
      expect(edited(HTML, { element: 'title0', html: typed(lock), was })).toBe(marked('', 'Sale'))
    })

    it('are no change of the text for whoever hides it, however its style is written', () => {
      const [red, hidden] = [
        ' style="color:red"',
        ' style="color: red; display: none !important;" data-doop-hidden="true"',
      ]
      const was = TITLE.replace('>H', `${red}>H`)
      expect(edited(marked(hidden), { element: 'title0', html: typed(red), was })).toBe(marked(hidden, 'Sale'))
      expect(edited(marked(hidden), { element: 'title0', html: was })).toBe('same')
    })

    it('hide it as they do with an inline display, and leave the rest of its style as it was typed', () => {
      const hidden = ' style="color: red; display: none !important;" data-doop-hidden="true"'
      expect(edited(marked(hidden), { element: 'title0', html: typed(' style="color: blue"') })).toBe(
        marked(' style="color: blue; display: none !important" data-doop-hidden="true"', 'Sale'),
      )
      expect(edited(marked(' style="display: flex"'), { element: 'title0', html: typed(hidden) })).toBe(
        marked(' style="color: red; display: flex"', 'Sale'),
      )
      expect(edited(HTML, { element: 'title0', html: typed(' style="display: none" data-doop-hidden="true"') })).toBe(
        marked('', 'Sale'),
      )
    })
  })

  it('does not take the body or the document for a text', () => {
    const html = '<!doctype html><html><head></head><body data-doop-id="body00">Hello</body></html>'
    expect(edited(html, { element: 'body00', html: '<div>Bye</div>' })).toBe('gone')
  })

  describe('in markup that is not nested as it is written', () => {
    /* what a browser shows of a document, whichever way it is written */
    it('leaves the text after it in the bold the element left open', () => {
      const html = inBody('<div data-doop-id="open00">One <b>two</div>three')
      expect(edited(html, { element: 'open00', html: '<div>One</div>' })).toBe(
        '<!DOCTYPE html><html><head></head><body><div data-doop-id="open00">One</div><b>three</b></body></html>',
      )
    })

    it('keeps what a table held outside its rows', () => {
      const html = inBody('<table data-doop-id="table0"><div>Note</div><tbody><tr><td>1</td></tr></tbody></table>')
      const now = '<table><tbody><tr><td>2</td></tr></tbody></table>'
      expect(edited(html, { element: 'table0', html: now })).toBe(
        '<!DOCTYPE html><html><head></head><body><div>Note</div><table data-doop-id="table0"><tbody><tr><td>2</td></tr></tbody></table></body></html>',
      )
    })

    it('ends an element where the next one ends it', () => {
      const html = inBody('<p data-doop-id="first0">One<p>Two')
      expect(edited(html, { element: 'first0', html: '<p>1</p>' })).toBe(inBody('<p data-doop-id="first0">1</p><p>Two'))
    })
  })
})
