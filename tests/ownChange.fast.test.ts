import { describe, expect, it, vi } from 'vitest'
import { rememberFields } from '../server/canvas/ownChange.ts'

/* What an undo puts back of a record that others go on changing (server/canvas/ownChange.ts): its own change, and only that. */

interface Page {
  id: string
  name: string
  background?: string
}
interface Canvas {
  name: string
  updatedAt: number
  pages: Page[]
  colors?: string[]
}
const canvas = (): Canvas => ({
  name: 'Shop',
  updatedAt: 1,
  pages: [
    { id: 'a', name: 'Home' },
    { id: 'b', name: 'Cart' },
    { id: 'c', name: 'Till' },
  ],
})

/** Change a record as the store does; answers what takes that back. */
function change<T extends object>(record: T, work: (record: T) => void) {
  const takeBack = rememberFields(record)
  work(record)
  return takeBack
}

const names = ({ pages }: Canvas) => pages.map(({ name }) => name)

describe('a change that is taken back', () => {
  it('leaves the record as it was: fields changed, added and removed', () => {
    const it: Record<string, unknown> = { kept: 1, changed: 1, removed: 1 }
    const undo = change(it, (record) => {
      Object.assign(record, { changed: 2, added: 2 })
      delete record.removed
    })
    undo()
    expect(it).toEqual({ kept: 1, changed: 1, removed: 1 })
  })

  it('leaves the fields that somebody has changed since', () => {
    const shop = canvas()
    const undo = change(shop, (record) => Object.assign(record, { name: 'Mine', updatedAt: 2 }))
    change(shop, (record) => (record.updatedAt = 3))
    undo()
    expect(shop).toEqual({ ...canvas(), updatedAt: 3 })
  })

  it('goes item by item in a list, and field by field in an item', () => {
    const shop = canvas()
    const undo = change(shop, (record) => {
      const [home, , till] = record.pages
      /* renamed, removed, and one added */
      record.pages = [{ ...home!, name: 'Start' }, till!, { id: 'd', name: 'Mine' }]
    })
    change(shop, (record) => {
      const [home, till, mine] = record.pages
      record.pages = [{ ...home!, background: '#fff' }, { id: 'e', name: 'Theirs' }, till!, mine!]
    })
    undo()
    expect(shop.pages).toEqual([
      { id: 'a', name: 'Home', background: '#fff' },
      { id: 'b', name: 'Cart' },
      { id: 'e', name: 'Theirs' },
      { id: 'c', name: 'Till' },
    ])
  })

  it('puts an item back behind those it came after, though its neighbour is gone since', () => {
    const shop = canvas()
    const undo = change(shop, ({ pages }) => pages.pop())
    change(shop, ({ pages }) => pages.splice(1, 1, { id: 'd', name: 'Theirs' }))
    undo()
    expect(names(shop)).toEqual(['Home', 'Till', 'Theirs'])
  })

  it('goes the same way in a list that was not there before', () => {
    const shop = canvas()
    const undo = change(shop, (record) => (record.colors = ['red']))
    change(shop, (record) => (record.colors = [...record.colors!, 'blue']))
    undo()
    expect(shop.colors).toEqual(['blue'])
  })

  it('sees items that were changed in place', () => {
    const shop = canvas()
    const undo = change(shop, ({ pages }) => (pages[0]!.name = 'Start'))
    change(shop, ({ pages }) => (pages[1]!.name = 'Basket'))
    undo()
    expect(names(shop)).toEqual(['Home', 'Basket', 'Till'])
  })

  it('puts a list back as it found it, whatever was changed in its items since', () => {
    const shop = canvas()
    const removed = change(shop, ({ pages }) => pages.pop())
    const renamed = change(shop, ({ pages }) => (pages[0]!.name = 'Start'))
    renamed()
    removed()
    expect(shop).toEqual(canvas())
  })

  it('leaves nothing behind for one before it to put back', () => {
    for (const order of [
      [0, 1],
      [1, 0],
    ]) {
      const shop = canvas()
      const undos = [
        change(shop, (record) => (record.pages = record.pages.map((page) => ({ ...page, name: `${page.name}!` })))),
        change(shop, (record) => {
          record.name = 'Second'
          record.pages = [...record.pages, { id: 'd', name: 'Second' }]
        }),
      ]
      change(shop, (record) => (record.pages = [...record.pages, { id: 'e', name: 'Theirs' }]))
      for (const at of order) undos[at]!()
      expect(shop).toEqual({ ...canvas(), pages: [...canvas().pages, { id: 'e', name: 'Theirs' }] })
    }
  })

  it('touches only the fields it named, and calls no getter', () => {
    const html = vi.fn(() => '<p>written out</p>')
    const frame = Object.defineProperty({ x: 0, y: 0 }, 'html', { get: html, enumerable: true, configurable: true })
    const undo = rememberFields(frame, ['x', 'html'])
    Object.assign(frame, { x: 5, y: 5 })
    Object.defineProperty(frame, 'html', { value: '<p>mine</p>', enumerable: true, configurable: true })
    undo()
    expect(frame).toMatchObject({ x: 0, y: 5 })
    expect(html).not.toHaveBeenCalled()
    expect(Object.getOwnPropertyDescriptor(frame, 'html')!.get).toBe(html)
  })
})
