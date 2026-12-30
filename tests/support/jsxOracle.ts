import { transformSync } from 'esbuild'
import { createRequire } from 'node:module'
import { parseFragment, serialize } from 'parse5'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

/**
 * What a piece of JSX means, by the one authority on it: compiled by esbuild and rendered by
 * React DOM's server renderer. The converter (shared/jsxToHtml.ts) runs no code, so its output is
 * held against this, as markup here and as pixels in paperImport.server.test.ts.
 */
export function reactMarkup(source: string): string {
  const module = /^\s*</.test(source) ? `export default () => (<>${source}</>)` : source
  const { code } = transformSync(module, { loader: 'jsx', format: 'cjs', jsx: 'transform' })
  const exported: { exports: { default?: () => React.ReactElement } } = { exports: {} }
  // oxlint-disable-next-line typescript/no-implied-eval -- the test's own fixtures, compiled a line above
  const run = new Function('module', 'exports', 'React', 'require', code) as (
    module: typeof exported,
    exports: typeof exported.exports,
    react: typeof React,
    require: NodeJS.Require,
  ) => void
  run(exported, exported.exports, React, createRequire(import.meta.url))
  const component = exported.exports.default
  if (!component) throw new Error('the fixture has no default export')
  return renderToStaticMarkup(React.createElement(component))
}

interface Parsed {
  nodeName: string
  attrs?: { name: string; value: string }[]
  childNodes?: Parsed[]
  content?: Parsed
}

/** React's renderer adds a preload hint for an image and writes an input's `value` after its
 *  other attributes: neither is the design, so neither counts. */
function normalise(node: Parsed): void {
  node.attrs?.sort((a, b) => (a.name < b.name ? -1 : 1))
  node.childNodes = node.childNodes?.filter(
    (child) => !(child.nodeName === 'link' && child.attrs?.some((attr) => attr.value === 'preload')),
  )
  for (const child of node.childNodes ?? []) normalise(child)
}

/** Markup as an HTML parser reads it and writes it back, attributes in name order: two spellings
 *  of one tree compare equal. */
export function parsed(markup: string): string {
  const tree = parseFragment(markup)
  normalise(tree as Parsed)
  return serialize(tree)
}
