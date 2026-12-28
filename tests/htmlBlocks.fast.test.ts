import { describe, expect, it } from 'vitest'
import { declarationsOnly, styleIn } from '../server/canvas/frames/authoredCss.ts'
import { frameReuseNotes } from '../server/canvas/components/reuseNotes.ts'
import { placeTokenBlock, tokenDependencyNames } from '../shared/designTokens.ts'
import { withFontFaces } from '../shared/fonts.ts'
import { stripSharedBlocks } from '../shared/frameCompose.ts'
import { htmlBlocks, withoutBlocks } from '../shared/htmlBlocks.ts'
import type { Canvas, Frame } from '../shared/types.ts'

const MARK = /\bdata-mark\b/i
const bodies = (html: string, mark?: RegExp) => [...htmlBlocks(html, 'style', mark)].map(({ body }) => body)

describe('htmlBlocks', () => {
  it('finds each block in either letter case, and no longer tag name', () => {
    expect(bodies('<style>a{}</style><STYLE media="print">b{}</Style><styled>c</styled>')).toEqual(['a{}', 'b{}'])
  })

  it('finds a marked block after an unmarked one that is never closed', () => {
    expect(bodies('<style>a{}<style data-mark>b{}</style>', MARK)).toEqual(['b{}'])
  })

  it('stops at a tag or a block that does not end', () => {
    expect(bodies('<style>a{}</style><style>b{}')).toEqual(['a{}'])
    expect(bodies('<style>a{}</style><style media="print"')).toEqual(['a{}'])
  })

  it('drops the blocks it is told to, with the newline after each', () => {
    const html = 'İ<style data-mark="1">a{}</style>\n<style data-mark="2">b{}</style>\n<p>x</p>'
    const drop = ({ tag }: { tag: string }) => tag.includes('"1"')
    expect(withoutBlocks(html, 'style', MARK, { line: true, drop })).toBe('İ<style data-mark="2">b{}</style>\n<p>x</p>')
    expect(withoutBlocks('<p>x</p>', 'style', MARK)).toBe('<p>x</p>')
  })
})

describe('declarationsOnly', () => {
  it('opens no comment in a string, and no string in a comment', () => {
    const css = `input[accept="image/*"]{color:#111111} /* it's */ b{color:#222222} /* end */`
    expect(styleIn(`<style>${css}</style>`).colors).toEqual(['#111111', '#222222'])
  })

  it('opens no string at an escaped quote', () => {
    const css = '.quote\\"mark{color:#111111} b{color:#222222}'
    expect(styleIn(`<style>${css}</style>`).colors).toEqual(['#111111', '#222222'])
  })

  it('leaves out what an open comment, url or string runs over', () => {
    expect(declarationsOnly('a /* #111')).toBe('a  ')
    expect(declarationsOnly('a url(#111')).toBe('a  ')
    expect(declarationsOnly('a "#111\n#222')).toBe('a  \n#222')
  })
})

/* What each of these repeats was once searched for its end from every place it occurs, so a
   document this long held the server for seconds, some of them for minutes. Reading it once takes
   milliseconds. Counted as this thread's CPU time, so that a loaded machine does not fail it. */
describe('a long document of tags and values that never end', () => {
  const LENGTH = 1_000_000
  const LIMIT_MS = 2000
  const cpuMs = (work: () => void) => {
    const before = process.threadCpuUsage()
    work()
    const { user, system } = process.threadCpuUsage(before)
    return (user + system) / 1000
  }
  const font = { family: 'Foo', url: '/a/foo.woff2', format: 'woff2', weight: '400', style: 'normal' }
  const library = [{ ...font, createdAt: 1 }] as unknown as Parameters<typeof withFontFaces>[1]
  const notes = (html: string) => {
    const frame = { id: 'f1', canvasId: 'c1', name: 'F', html } as Frame
    return frameReuseNotes({ id: 'c1', frames: [frame], tokens: [], components: [] } as unknown as Canvas, frame)
  }

  it.each([
    '<style>',
    '<style ',
    '<style data-doop-tokens>',
    '<style data-doop-fonts>',
    '<style data-doop-component-css="a">',
    '<script data-doop-component-head ',
    '<link data-doop-component-head ',
    '<head ',
    '<body ',
    '<a ',
  ])('reads %s once', (piece) => {
    const html = piece.repeat(LENGTH / piece.length)
    const spent = cpuMs(() => {
      stripSharedBlocks(html)
      placeTokenBlock(html, ':root{--a:1px}')
      tokenDependencyNames(`${html}var(--a)`, [])
      withFontFaces(html, library)
      styleIn(html)
      notes(html)
    })
    expect(spent).toBeLessThan(LIMIT_MS)
  })

  it.each(['/* ', 'url( ', '\\"', '"\\"\n', "'\\'\n", ':root{'])('reads %s in a stylesheet once', (piece) => {
    const html = `<style>${piece.repeat(LENGTH / piece.length)}</style>`
    const spent = cpuMs(() => {
      styleIn(html)
      notes(html)
    })
    expect(spent).toBeLessThan(LIMIT_MS)
  })
})
