import { expect, it } from 'vitest'
import { lacksChange, takeTurn } from '../src/lib/saveTurns'

/** A save of the frame: written down once it is sent, and answered when it is told to. */
function saver() {
  const sent: string[] = []
  const save = (name: string, whole: boolean, frameId = 'frame') => {
    const { ready, done } = takeTurn(frameId, whole)
    if (ready) void ready.then(() => sent.push(name))
    else sent.push(name)
    return async () => {
      done()
      await new Promise((resolve) => setTimeout(resolve))
    }
  }
  return { sent, save }
}

it('sends whole documents as they are made', async () => {
  const { sent, save } = saver()
  const answers = [save('first', true), save('second', true)]
  expect(sent).toEqual(['first', 'second'])
  for (const answer of answers) await answer()
})

it('sends an element after what was made before it, and a document after the element', async () => {
  const { sent, save } = saver()
  const document = save('document', true)
  const text = save('text', false)
  const more = save('more text', false)
  const after = save('document after', true)
  expect(sent).toEqual(['document'])
  await document()
  expect(sent).toEqual(['document', 'text'])
  await text()
  expect(sent).toEqual(['document', 'text', 'more text'])
  await more()
  expect(sent).toEqual(['document', 'text', 'more text', 'document after'])
  await after()
})

it('keeps frames apart, and waits for nothing once all is answered', async () => {
  const { sent, save } = saver()
  const text = save('text', false, 'one')
  const elsewhere = save('elsewhere', true, 'two')
  await text()
  const again = save('text again', false, 'one')
  expect(sent).toEqual(['text', 'elsewhere', 'text again'])
  for (const answer of [elsewhere, again]) await answer()
})

it('remembers a save that failed until a document made after it is saved', () => {
  const older = takeTurn('frame', true)
  const text = takeTurn('frame', false)
  text.done('failed')
  expect(lacksChange('frame')).toBe(true)
  expect(lacksChange('another')).toBe(false)
  /* neither has the text in it */
  older.done('saved')
  takeTurn('frame', false).done('saved')
  expect(lacksChange('frame')).toBe(true)
  /* refused, as the frame says something else by now */
  takeTurn('frame', true).done()
  expect(lacksChange('frame')).toBe(true)
  takeTurn('frame', true).done('saved')
  expect(lacksChange('frame')).toBe(false)
})

it('ends a turn once', () => {
  const turn = takeTurn('frame', true)
  turn.done()
  turn.done('failed')
  expect(lacksChange('frame')).toBe(false)
})
