import { createHash } from 'node:crypto'
import { parse, parseFragment } from 'parse5'
import { expect, it } from 'vitest'
import {
  forgetKeptTemplates,
  parseTemplateRoot,
  setEngineParsers,
  lostUsePlaceholder,
  reviveLostUses,
  nestedInstanceId,
} from '../shared/componentEngine.ts'

it('keeps historical nested instance IDs byte-identical for workers, actors and the server', () => {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789'
  for (const key of ['header', '5', '🚀 café 日本語', 'ø'.repeat(160), '\ud800']) {
    const digest = createHash('sha256')
      .update('a4f7xm:' + key)
      .digest()
    expect(nestedInstanceId('a4f7xm', key)).toBe(
      Array.from(digest.subarray(0, 6), (byte) => alphabet[byte % 36]).join(''),
    )
  }
})

it('round trips historical missing uses without a Node buffer in the renderer', () => {
  for (const use of [
    '',
    '\ufeff<doop-use component="a"/>',
    '<doop-use component="🧩"></doop-use>',
    '日ä😀'.repeat(30000),
  ]) {
    const placeholder = lostUsePlaceholder(use, 'Missing')
    expect(placeholder).toContain('="' + Buffer.from(use).toString('base64url') + '"')
    expect(reviveLostUses(placeholder)).toBe(use)
  }
})

it('parses over-budget templates each time without evicting a small compiled template', () => {
  forgetKeptTemplates()
  const small = '<i>saved</i>'
  const large = '<b>' + 'x'.repeat(16_000_000) + '</b>'
  const sizes: number[] = []
  setEngineParsers({
    parse,
    parseFragment: (...args: unknown[]) => {
      const source = args.find((arg) => typeof arg === 'string') as string
      sizes.push(source.length)
      // Only cache admission is under test. Avoid building a 16 MB text node.
      return parseFragment(source === large ? '<b>big</b>' : source)
    },
  })
  for (const input of [small, large, large, small])
    expect(parseTemplateRoot(input)?.tagName).toBe(input === large ? 'b' : 'i')
  expect(sizes).toEqual([small.length, large.length, large.length])
  forgetKeptTemplates()
})
