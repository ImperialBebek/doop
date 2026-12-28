import { expect, it } from 'vitest'
import { withoutImportIdentity } from '../server/canvas/communityOrigins.ts'
import { escapeAttr } from '../shared/componentEngine.ts'

it('strips the marker from nested markup without rewriting text or scripts', () => {
  const script = `<script>const text = 'data-figma-component="example"'</script>`
  const html = `<!doctype html>${script}<body><template><tr><td DATA-FIGMA-COMPONENT='inner'>Badge</td></tr></template></body>`
  expect(withoutImportIdentity(html)).toBe(html.replace("DATA-FIGMA-COMPONENT='inner'", ''))
})

it.each([
  ['doop-use', 'overrides'],
  ['div', 'data-doop-overrides'],
])('cleans %s override markup and keeps local styles', (tag, name) => {
  const overrides = {
    p1: {
      attrs: { 'data-figma-component': 'secret', class: 'badge' },
      slot: '<button data-figma-component="secret">Save</button>',
    },
  }
  const html = `<${tag} ${name}="${escapeAttr(JSON.stringify(overrides))}"></${tag}>`
  const copy = withoutImportIdentity(html)
  expect(copy).not.toContain('secret')
  expect(copy).toContain('badge')
  expect(copy).toContain('Save')
})
