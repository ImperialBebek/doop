import { describe, expect, it } from 'vitest'
import { deleteFrameRow, frameDigestRows, writeComponent, writeFrameDigest } from '../actors/actor-db/rows.ts'
import { renderedView, viewReader } from '../actors/actorViews.ts'
import type { ComponentDef } from '../shared/components.ts'
import { maxFrameViewBytes, maxWorkerSourceChars } from '../shared/frameViews.ts'
import { wakingHtml } from '../shared/frameWake.ts'
import { viewDigest } from '../shared/viewDigest.ts'
import { actorDatabase, sqliteUnavailable } from './actorSqlite.ts'

/* What a canvas actor sends a browser of a frame it stores (actors/actorViews.ts). */

const badge = {
  id: 'cbadge0000',
  name: 'Badge',
  description: '',
  template: '<span class="badge"><b data-doop-prop="label">New</b></span>',
  css: '',
  rawCss: '',
  head: [],
  props: [{ name: 'label', type: 'text', default: 'New' }],
  slots: [],
  mainFrameId: null,
  rev: 1,
  history: [],
  createdAt: 1,
  updatedAt: 1,
} as unknown as ComponentDef
const quiet = { notify: () => {} }
const viewOf = (html: string, defs = [badge]) => renderedView({ id: 'f1', updatedAt: 7, html }, defs, quiet)

const REFERENCE = '<main><doop-use component="cbadge0000" id="abc123" label="One"></doop-use></main>'

describe('a stored frame as a browser is sent it', () => {
  it('is its source, with the digest of what that renders', () => {
    const rendered = wakingHtml(REFERENCE, [badge], 'f1')
    expect(rendered).toContain('class="badge"')
    expect(viewOf(REFERENCE)).toMatchObject({
      view: { frameId: 'f1', updatedAt: 7, kind: 'source', source: REFERENCE, digest: viewDigest(rendered) },
      chars: rendered.length,
    })
  })

  it('is its HTML where it holds no reference, a main, or more source than a browser renders', () => {
    const plain = '<main><p>Plain</p></main>'
    expect(viewOf(plain).view).toEqual({ frameId: 'f1', updatedAt: 7, kind: 'expanded', html: plain })
    const main = REFERENCE.replace('<main>', '<main data-doop-component="cother0000">')
    expect(viewOf(main).view).toMatchObject({ kind: 'expanded', html: expect.stringContaining('class="badge"') })
    const long = REFERENCE.replace('<main>', `<main><p>${'x'.repeat(maxWorkerSourceChars)}</p>`)
    expect(viewOf(long).view.kind).toBe('expanded')
  })

  it('is left to the server when a reference has nothing to render it, and refused past the largest view', () => {
    expect(viewOf(REFERENCE, [])).toEqual({ view: { frameId: 'f1', kind: 'unavailable' }, chars: 0 })
    expect(viewOf('x'.repeat(maxFrameViewBytes + 1)).view).toEqual({ frameId: 'f1', kind: 'too-large' })
  })
})

describe.skipIf(sqliteUnavailable)('the digests kept beside the frames', () => {
  const db = () => {
    const made = actorDatabase()
    save(made, badge)
    return made
  }
  type Database = ReturnType<typeof db>
  const save = (to: Database, { id, rev, updatedAt, ...def }: ComponentDef) =>
    writeComponent(to, { id, rev, updatedAt, def: { ...def, id, rev, updatedAt } as never }, [])
  /* a read as the actor makes it: what it worked out is kept afterwards */
  const read = (from: Database, html: string, defs = [badge], whole = false) => {
    const { digest, ...answer } = viewReader(from, ['f1'], () => defs, { ...quiet, whole })({
      id: 'f1',
      updatedAt: 7,
      html,
    })
    if (digest) writeFrameDigest(from, digest)
    return answer
  }

  it('answers a frame it rendered before without rendering it again', () => {
    const held = db()
    const first = read(held, REFERENCE)
    expect(first).toMatchObject({ rendered: true, view: { kind: 'source' } })
    expect(read(held, REFERENCE)).toEqual({ ...first, rendered: false })
  })

  it.each(['{', '{}', '[]', '[null]', '[["missing"]]'])('rebuilds a digest with invalid versions %s', (components) => {
    const held = db()
    const first = read(held, REFERENCE)
    const [row] = frameDigestRows(held, ['f1'])
    writeFrameDigest(held, { ...row!, components })
    expect(read(held, REFERENCE)).toEqual(first)
    expect(read(held, REFERENCE)).toEqual({ ...first, rendered: false })
  })

  it('renders it again once its source is another', () => {
    const held = db()
    const { view: before } = read(held, REFERENCE)
    const { view, rendered } = read(held, REFERENCE.replace('One', 'Two'))
    expect(rendered).toBe(true)
    expect(view).not.toHaveProperty('digest', (before as { digest: string }).digest)
  })

  it('renders it again once a component it uses is another, whatever became of the rest', () => {
    const held = db()
    read(held, REFERENCE)
    save(held, { ...badge, id: 'cother0000', name: 'Other' })
    expect(read(held, REFERENCE).rendered).toBe(false)
    const changed = {
      ...badge,
      rev: 2,
      updatedAt: 2,
      template: badge.template.replace('class="badge"', 'class="pill"'),
    }
    save(held, changed)
    const { view, rendered } = read(held, REFERENCE, [changed])
    expect(rendered).toBe(true)
    expect(view).toHaveProperty('digest', viewDigest(wakingHtml(REFERENCE, [changed], 'f1')))
  })

  it('renders it again once a component inside one it uses is another', () => {
    const held = db()
    const card = { ...badge, id: 'ccard00000', name: 'Card', props: [], template: `<div>${REFERENCE}</div>` }
    save(held, card)
    const html = '<main><doop-use component="ccard00000" id="def456"></doop-use></main>'
    expect(read(held, html, [badge, card])).toMatchObject({ rendered: true, view: { kind: 'source' } })
    expect(read(held, html, [badge, card]).rendered).toBe(false)
    const changed = { ...badge, rev: 2, updatedAt: 2 }
    save(held, changed)
    expect(read(held, html, [changed, card]).rendered).toBe(true)
  })

  it('writes the frame out for a browser that made something else of it, and replaces the digest', () => {
    const held = db()
    const { view } = read(held, REFERENCE)
    const [row] = frameDigestRows(held, ['f1'])
    /* as a deploy that renders differently would leave it */
    writeFrameDigest(held, { ...row!, digest: 'f'.repeat(64) })
    expect(read(held, REFERENCE).view).toHaveProperty('digest', 'f'.repeat(64))
    expect(read(held, REFERENCE, [badge], true).view).toEqual({
      frameId: 'f1',
      updatedAt: 7,
      kind: 'expanded',
      html: wakingHtml(REFERENCE, [badge], 'f1'),
    })
    expect(read(held, REFERENCE)).toMatchObject({ rendered: false, view })
  })

  it('says it rendered a frame of which it keeps no digest', () => {
    const held = db()
    const gone = REFERENCE.replace('cbadge0000', 'cgone00000')
    for (let again = 0; again < 2; again++)
      expect(read(held, gone)).toMatchObject({ rendered: true, view: { kind: 'unavailable' } })
    expect(frameDigestRows(held, ['f1'])).toEqual([])
  })

  it('goes with the frame', () => {
    const held = db()
    read(held, REFERENCE)
    deleteFrameRow(held, 'f1')
    expect(frameDigestRows(held, ['f1'])).toEqual([])
  })
})
