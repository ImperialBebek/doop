import { referenceStyles } from '../../../shared/componentCommands.ts'
import { DOOP_ATTR } from '../../../shared/doopAttrs.ts'
import { htmlBlocks, withoutBlocks } from '../../../shared/htmlBlocks.ts'

/* What the CSS an author wrote into a frame says: its colors and its fonts. */

const DOOP_STYLE = new RegExp(`\\b(?:${DOOP_ATTR.tokens}|${DOOP_ATTR.fonts}|${DOOP_ATTR.componentCss})\\b`, 'i')

/** The CSS the author wrote: their <style> blocks and style attributes, without the blocks Doop writes. */
export function authoredCss(html: string): { sheets: string[]; inline: string[] } {
  const own = withoutBlocks(html, 'style', DOOP_STYLE)
  const sheets = [...htmlBlocks(own, 'style')].map(({ body }) => body)
  /* a quoted font name stands in the attribute as &quot;, whose semicolon would end the declaration */
  const inline = [...own.matchAll(/\sstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)].map((match) =>
    (match[1] ?? match[2] ?? '').replace(/&quot;/g, '"'),
  )
  return { sheets, inline }
}

/** `#abc` and `#AABBCC` as one key; alpha forms are left alone. */
export function normalHex(hex: string): string | null {
  const body = hex.slice(1).toLowerCase()
  if (body.length === 3) return `#${[...body].map((digit) => digit + digit).join('')}`
  return body.length === 6 ? `#${body}` : null
}

/* An escape, a comment, an unquoted url(…) or a string, whichever starts first: a `/*` in a string
   opens no comment, and the quote in `.a\"b` opens no string. One left open runs as far as CSS takes
   it (a string to its line's end, the others to the end of the text), so every match succeeds and no
   text is read twice. */
const NOT_DECLARED =
  /\\[\s\S]|\/\*[\s\S]*?(?:\*\/|$)|url\((?!\s*["'])[^)]*\)?|"(?:[^"\\\n]|\\[\s\S])*"?|'(?:[^'\\\n]|\\[\s\S])*'?/gi

/** What CSS says once comments, strings and url(…) are gone: `#abc` in those is no color. */
export function declarationsOnly(css: string): string {
  return css.replace(NOT_DECLARED, ' ')
}

/** Hex colors in declaration values: a sheet's rule bodies (never its selectors), or a style attribute. */
export function hexesIn(css: string, { sheet }: { sheet: boolean }): Set<string> {
  const clean = declarationsOnly(css)
  const bodies = sheet ? [...clean.matchAll(/\{([^{}]*)\}/g)].map((match) => match[1] ?? '') : [clean]
  const found = new Set<string>()
  for (const body of bodies) {
    for (const decl of body.matchAll(/:([^;]+)/g)) {
      for (const match of (decl[1] ?? '').matchAll(/#[0-9a-fA-F]{3,8}\b/g)) {
        const hex = normalHex(match[0])
        if (hex) found.add(hex)
      }
    }
  }
  return found
}

const GENERIC_FONTS = new Set([
  'serif',
  'sans-serif',
  'monospace',
  'cursive',
  'fantasy',
  'system-ui',
  'ui-sans-serif',
  'ui-serif',
  'ui-monospace',
  'inherit',
  'initial',
  'unset',
  '-apple-system',
  'blinkmacsystemfont',
])

/** The first named family of each font-family declaration, `var(--…)` and generics left out. */
function fontsIn(css: string): Set<string> {
  const found = new Set<string>()
  for (const match of css.matchAll(/font-family\s*:\s*([^;}]+)/gi)) {
    const first = (match[1] ?? '')
      .split(',')[0]
      ?.trim()
      .replace(/^['"]|['"]$/g, '')
    if (!first || first.startsWith('var(') || GENERIC_FONTS.has(first.toLowerCase())) continue
    found.add(first)
  }
  return found
}

/** The author's CSS with what references set on their instances, the markup they put in one read too. */
function shownCss(html: string): { sheets: string[]; inline: string[] } {
  const { declarations, markup } = referenceStyles(html)
  const within = [authoredCss(html), ...markup.map(shownCss)]
  return {
    sheets: within.flatMap(({ sheets }) => sheets),
    inline: [...within.flatMap(({ inline }) => inline), ...declarations],
  }
}

/** The colors and fonts a document names, in its own CSS and in what it changes on the instances it
 *  places, each once. */
export function styleIn(html: string): { colors: string[]; fonts: string[] } {
  const { sheets, inline } = shownCss(html)
  const colors = new Set([
    ...sheets.flatMap((sheet) => [...hexesIn(sheet, { sheet: true })]),
    ...inline.flatMap((style) => [...hexesIn(style, { sheet: false })]),
  ])
  return { colors: [...colors], fonts: [...new Set([...sheets, ...inline].flatMap((block) => [...fontsIn(block)]))] }
}
