import { componentsUsedBy, syncComponentHead } from '../../shared/frameCompose'
import { useStore } from './store'
import { captureSheet } from './captureStyleAssets'
import { DOOP_ATTR } from '../../shared/doopAttrs'

const GENERIC_FONTS = new Set([
  'serif',
  'sans-serif',
  'monospace',
  'cursive',
  'fantasy',
  'system-ui',
  'ui-serif',
  'ui-sans-serif',
  'ui-monospace',
  'ui-rounded',
  'inherit',
  'initial',
  'unset',
])

/* Detached nodes cannot reproduce interaction states. Keep rules they could match in those states. */
const STATE_PSEUDO =
  /::?(hover|focus|focus-within|focus-visible|active|visited|link|target|checked|disabled|enabled|placeholder-shown|empty|before|after|first-line|first-letter|placeholder|selection|marker|backdrop|file-selector-button|-webkit-[\w-]+|-moz-[\w-]+)(\([^)]*\))?/g
/* a pseudo-element has to stay at the end of the scoped selector */
const TRAILING_PSEUDO_ELEMENT =
  /(::?(before|after|first-line|first-letter|placeholder|selection|marker|backdrop|file-selector-button|-webkit-[\w-]+|-moz-[\w-]+)(\([^)]*\))?)$/
const ANIMATION_KEYWORD =
  /^(none|infinite|ease|ease-in|ease-out|ease-in-out|linear|step-start|step-end|steps\(|cubic-bezier\(|normal|reverse|alternate|alternate-reverse|forwards|backwards|both|running|paused|[\d.])/

export function newScope(): string {
  return Math.random().toString(36).slice(2, 8)
}

function parse(html: string): Document {
  return new DOMParser().parseFromString(html, 'text/html')
}

function serialize(doc: Document): string {
  return '<!doctype html>\n' + doc.documentElement.outerHTML
}

function splitSelectors(text: string): string[] {
  const parts: string[] = []
  let depth = 0
  let quote: string | null = null
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (quote) {
      if (ch === quote && text[i - 1] !== '\\') quote = null
    } else if (ch === '"' || ch === "'") quote = ch
    else if (ch === '(' || ch === '[') depth++
    else if (ch === ')' || ch === ']') depth--
    else if (ch === ',' && depth === 0) {
      parts.push(text.slice(start, i).trim())
      start = i + 1
    }
  }
  parts.push(text.slice(start).trim())
  return parts.filter(Boolean)
}

const STATE = new RegExp(STATE_PSEUDO.source)

/* Match the base selector without requiring the detached subtree to be hovered or focused. */
function withoutStates(selector: string): string {
  return splitSelectors(selector)
    .map((part) => {
      const lead = /^\s*[>+~]\s*/.exec(part)?.[0] ?? ''
      const { items, joins } = compounds(part.slice(lead.length))
      /* a compound that was nothing but state still names an element when
         it stands next to a combinator: `> :hover` reads `> *` */
      const alone = items.length === 1 && !lead.trim()
      const body = items
        .map(
          (item, i) =>
            `${i ? (joins[i - 1] === ' ' ? ' ' : ` ${joins[i - 1]} `) : ''}${stripStates(item) || (alone ? '' : '*')}`,
        )
        .join('')
      return `${lead.trim() ? `${lead.trim()} ` : ''}${body}`
    })
    .join(', ')
}

function stripStates(compound: string): string {
  let out = compound
  for (const pseudo of pseudoClasses(compound)) {
    const m = /^:(not|is|where|has)\((.*)\)$/s.exec(pseudo)
    let replacement = pseudo
    if (m) {
      const [, name, inner] = m
      const args = splitSelectors(inner!)
      if (name === 'not') {
        const rest = args.filter((arg) => !STATE.test(arg))
        replacement = rest.length ? `:not(${rest.join(', ')})` : ''
      } else {
        const stripped = args.map((arg) => withoutStates(arg).trim())
        if (name !== 'has' && stripped.some((arg) => !arg)) replacement = ''
        else {
          const kept = stripped.filter(Boolean)
          replacement = kept.length ? `:${name}(${kept.join(', ')})` : ''
        }
      }
    } else if (STATE.test(pseudo)) replacement = ''
    if (replacement !== pseudo) out = out.replace(pseudo, replacement)
  }
  return out.replace(TRAILING_PSEUDO_ELEMENT, '')
}

function matchIndexes(els: Element[], selector: string): Set<number> {
  /* the union over both readings: whatever the rule could reach in any
     state (a detached clone's root is also, by accident, a first child) */
  const hits = new Set<number>()
  for (const candidate of [selector, withoutStates(selector)]) {
    const sel = candidate.trim()
    if (!sel) continue
    try {
      els.forEach((el, i) => {
        if (el.matches(sel)) hits.add(i)
      })
    } catch {
      /* a selector the engine cannot parse styles nothing here */
    }
  }
  return hits
}

function matchesAny(els: Element[], selector: string): boolean {
  return matchIndexes(els, selector).size > 0
}

function sameSet(a: Set<number>, b: Set<number>): boolean {
  return a.size === b.size && [...a].every((i) => b.has(i))
}

function pathSelector(els: Element[], index: number, scope: string): string {
  const steps: string[] = []
  for (let el = els[index]!; el !== els[0]; el = el.parentElement!) {
    const parent = el.parentElement!
    steps.unshift(`:nth-child(${[...parent.children].indexOf(el) + 1})`)
  }
  return [`[${DOOP_ATTR.carriedScope}="${scope}"]`, ...steps].join(' > ')
}

/* A functional pseudo-class can contain its own pseudo-classes. Inspect only the outer level here. */
function pseudoClasses(compound: string): string[] {
  const out: string[] = []
  let depth = 0
  let quote: string | null = null
  for (let i = 0; i < compound.length; i++) {
    const ch = compound[i]!
    /* an escaped character is part of a name (`.sm\:block`), never syntax */
    if (ch === '\\') {
      i++
      continue
    }
    if (quote) {
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") quote = ch
    else if (ch === '(' || ch === '[') depth++
    else if (ch === ')' || ch === ']') depth--
    else if (ch === ':' && depth === 0) {
      const element = compound[i + 1] === ':'
      let j = i + (element ? 2 : 1)
      while (j < compound.length && /[\w-]/.test(compound[j]!)) j++
      if (compound[j] === '(') {
        let d = 0
        let q: string | null = null
        do {
          const c = compound[j]!
          if (c === '\\') j++
          else if (q) {
            if (c === q) q = null
          } else if (c === '"' || c === "'") q = c
          else if (c === '(') d++
          else if (c === ')') d--
          j++
        } while (j < compound.length && d > 0)
      }
      if (!element) out.push(compound.slice(i, j))
      i = j - 1
    }
  }
  return out
}

/* The moved root loses its old sibling position. */
const POSITIONAL = /^:(nth-|first-|last-|only-)/

/* Resolve positional tests in the source while preserving state tests such as :hover in the destination. */
function resolvePositional(pseudo: string, root: Element): string {
  if (POSITIONAL.test(pseudo)) return ''
  const m = /^:(not|is|where)\((.*)\)$/s.exec(pseudo)
  if (!m) return pseudo
  const [, name, inner] = m
  const args = splitSelectors(inner!)
  const rest = args.filter((arg) => !POSITIONAL.test(arg))
  if (name !== 'not') {
    const satisfied = args.some((arg) => {
      if (!POSITIONAL.test(arg)) return false
      try {
        return root.matches(arg)
      } catch {
        return false
      }
    })
    if (satisfied || !rest.length) return ''
  }
  return rest.length ? `:${name}(${rest.join(', ')})` : ''
}

/* Reusing the previous scope would require the moved layer to match both marks. */
const SCOPE = `\\[${DOOP_ATTR.carriedScope}="[^"]*"\\]`
const SCOPED = new RegExp(`^:is\\(${SCOPE}, ${SCOPE} \\*\\):is\\((.*)\\)((?:::?[\\w-]+(?:\\([^)]*\\))?)?)$`)
const SCOPE_MARK = new RegExp(`^${SCOPE}$`)
const SCOPE_VALUE = new RegExp(`${DOOP_ATTR.carriedScope}="([^"]*)"`)

/* Ignore rules scoped to a different layer on a previous move. */
function unscope(selector: string, marks: Set<string>): string[] {
  const parts: string[] = []
  for (const part of splitSelectors(selector)) {
    const m = SCOPED.exec(part)
    if (!m) parts.push(part)
    else if (marks.has(SCOPE_VALUE.exec(part)?.[1] ?? '')) parts.push(`${m[1]}${m[2]}`)
  }
  return parts
}

type Specificity = [number, number, number]

const add = (a: Specificity, b: Specificity): Specificity => [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
const higher = (a: Specificity, b: Specificity): Specificity =>
  a[0] !== b[0] ? (a[0] > b[0] ? a : b) : a[1] !== b[1] ? (a[1] > b[1] ? a : b) : a[2] >= b[2] ? a : b

function listSpecificity(list: string): Specificity {
  return splitSelectors(list)
    .map((part) => compounds(part).items.reduce<Specificity>((sum, item) => add(sum, specificity(item)), [0, 0, 0]))
    .reduce<Specificity>(higher, [0, 0, 0])
}

/* Functional pseudo-classes can take the specificity of their strongest argument. :where() contributes zero. */
function specificity(compound: string): Specificity {
  let total: Specificity = [0, 0, 0]
  let rest = compound
  for (const pseudo of pseudoClasses(compound)) {
    rest = rest.replace(pseudo, '')
    const m = /^:(not|is|has|where|nth-child|nth-last-child)\((.*)\)$/s.exec(pseudo)
    if (!m) {
      total = add(total, [0, 1, 0])
      continue
    }
    const [, name, inner] = m
    if (name === 'where') continue
    if (name === 'nth-child' || name === 'nth-last-child') {
      total = add(total, [0, 1, 0])
      const of = /\sof\s+(.*)$/s.exec(inner!)
      if (of) total = add(total, listSpecificity(of[1]!))
      continue
    }
    total = add(total, listSpecificity(inner!))
  }
  /* an escaped character is part of a name: `.sm\:block` is one class */
  const bare = rest.replace(/\\./g, 'x').replace(/\[[^\]]*\]/g, '[]')
  const ids = (bare.match(/#[\w-]+/g) ?? []).length
  const classes = (bare.match(/\.[\w-]+/g) ?? []).length + (bare.match(/\[\]/g) ?? []).length
  const types = (bare.match(/(^|[\s>+~])[a-zA-Z][\w-]*/g) ?? []).length + (bare.match(/::[\w-]+/g) ?? []).length
  return add(total, [ids, classes, types])
}

/* Restore lost specificity without requiring extra matches. */
function padding([ids, classes, types]: [number, number, number]): string {
  return ':not(#\\0)'.repeat(ids) + ':not(.\\0)'.repeat(classes) + ':not(doop-nil)'.repeat(types)
}

function compounds(part: string): { items: string[]; joins: string[] } {
  const items: string[] = []
  const joins: string[] = []
  let depth = 0
  let quote: string | null = null
  let start = 0
  for (let i = 0; i < part.length; i++) {
    const ch = part[i]!
    if (ch === '\\') {
      i++
      continue
    }
    if (quote) {
      if (ch === quote) quote = null
    } else if (ch === '"' || ch === "'") quote = ch
    else if (ch === '(' || ch === '[') depth++
    else if (ch === ')' || ch === ']') depth--
    else if (depth === 0 && /[\s>+~]/.test(ch)) {
      let j = i
      while (j < part.length && /[\s>+~]/.test(part[j]!)) j++
      const join = part.slice(i, j).trim() || ' '
      if (i > start) {
        items.push(part.slice(start, i))
        joins.push(join)
      }
      start = j
      i = j - 1
    }
  }
  items.push(part.slice(start))
  return { items, joins }
}

/*
 * Shorten a selector only if it still matches exactly the same elements. Otherwise target the original matches
 * by path within the moved subtree.
 */
function localize(part: string, els: Element[], localEls: Element[], scope: string): string {
  const matched = matchIndexes(els, part)
  const pseudo = TRAILING_PSEUDO_ELEMENT.exec(part)?.[1] ?? ''
  const { items, joins } = compounds(pseudo ? part.slice(0, -pseudo.length) : part)
  for (let k = 0; k < items.length; k++) {
    const suffix = items
      .slice(k)
      .map((item, i) => (i === 0 ? item : `${joins[k + i - 1] === ' ' ? ' ' : ` ${joins[k + i - 1]} `}${item}`))
      .join('')
    const local = matchIndexes(localEls, `${suffix}${pseudo}`)
    if (!local.size) continue
    if (k === 0) return part
    if (!sameSet(local, matched)) break
    /* Dropping an ancestor's hover condition would make the rule unconditional. */
    if (items.slice(0, k).some(stateful)) return ''
    /* Removing an ancestor must preserve the rule's priority in the cascade. */
    const lost = items.slice(0, k).reduce<[number, number, number]>(
      (sum, item) => {
        const [a, b, c] = specificity(item)
        return [sum[0] + a, sum[1] + b, sum[2] + c]
      },
      [0, 0, 0],
    )
    return `${suffix}${padding(lost)}${pseudo}`
  }
  if (!matched.size) return part
  let inside = items.length - 1
  for (let j = 0; j < items.length; j++) {
    const prefix = items
      .slice(0, j + 1)
      .map((item, i) => (i === 0 ? item : `${joins[i - 1] === ' ' ? ' ' : ` ${joins[i - 1]} `}${item}`))
      .join('')
    if (matchesAny(els, prefix)) {
      inside = j
      break
    }
  }
  if (items.slice(0, inside).some(stateful)) return ''
  const lost = items.slice(0, inside).reduce<[number, number, number]>(
    (sum, item) => {
      const [a, b, c] = specificity(item)
      return [sum[0] + a, sum[1] + b, sum[2] + c]
    },
    [0, 0, 0],
  )
  const kept = items.slice(inside)
  /* The first remaining compound can match the root itself. */
  const firstOnRoot =
    kept.length > 1 &&
    matchesAny(
      [els[0]!],
      items
        .slice(0, inside + 1)
        .map((item, i) => (i === 0 ? item : `${joins[i - 1] === ' ' ? ' ' : ` ${joins[i - 1]} `}${item}`))
        .join(''),
    )
  const first = firstOnRoot ? resolveOnRoot(kept[0]!, els[0]!) : { text: kept[0] ?? '', lost: [0, 0, 0] as Specificity }
  const head = kept
    .slice(0, -1)
    .map(
      (item, i) =>
        `${i === 0 && firstOnRoot ? first.text : item}${joins[inside + i] === ' ' ? ' ' : ` ${joins[inside + i]} `}`,
    )
    .join('')
  const subject = kept[kept.length - 1] ?? ''
  return [...matched]
    .map((i) => {
      /* Only the root loses its original sibling position. */
      const own =
        i === 0 && kept.length === 1
          ? resolveOnRoot(subject, els[0]!)
          : { text: subject, lost: [0, 0, 0] as Specificity }
      const pad = padding(add(add(lost, first.lost), own.lost))
      return `${head}${own.text}:where(${pathSelector(localEls, i, scope)})${pad}${pseudo}`
    })
    .join(', ')
}

function resolveOnRoot(compound: string, root: Element): { text: string; lost: Specificity } {
  const all = pseudoClasses(compound)
  const base = all.reduce((rest, p) => rest.replace(p, ''), compound)
  const states = all.map((p) => resolvePositional(p, root)).join('')
  /* Neutralize the rewritten tests with :where() before restoring their original specificity. */
  return { text: `${base}${states ? `:where(${states})` : ''}`, lost: specificity(all.join('')) }
}

function stateful(compound: string): boolean {
  return pseudoClasses(compound).some((p) => STATE.test(p))
}

function scopeSelector(selector: string, scope: string): string {
  const mark = `[${DOOP_ATTR.carriedScope}="${scope}"]`
  return splitSelectors(selector)
    .map((part) => {
      const pseudo = TRAILING_PSEUDO_ELEMENT.exec(part)?.[1] ?? ''
      const base = pseudo ? part.slice(0, -pseudo.length) : part
      return `:is(${mark}, ${mark} *):is(${base})${pseudo}`
    })
    .join(', ')
}

function fontNames(value: string): string[] {
  return value
    .split(',')
    .map((f) =>
      f
        .trim()
        .replace(/^["']|["']$/g, '')
        .toLowerCase(),
    )
    .filter((f) => f && !GENERIC_FONTS.has(f) && !/^(normal|bold|italic|oblique|\d)/.test(f))
}

function declarations(cssText: string, property: string): string[] {
  const re = new RegExp(`(?:^|[;{\\s])${property.replace(/-/g, '\\-')}\\s*:\\s*([^;}]+)`, 'gi')
  return [...cssText.matchAll(re)].map((m) => m[1]!.trim())
}

function block(cssText: string): string {
  const open = cssText.indexOf('{')
  const close = cssText.lastIndexOf('}')
  return open >= 0 && close > open ? cssText.slice(open + 1, close).trim() : ''
}

function head(cssText: string): string {
  const open = cssText.indexOf('{')
  return (open >= 0 ? cssText.slice(0, open) : cssText).trim()
}

function wrap(wrappers: string[], text: string): string {
  return wrappers.reduceRight((inner, outer) => `${outer} {\n${inner}\n}`, text)
}

type Uses = {
  fonts: Set<string>
  animations: Set<string>
  vars: Set<string>
  /* A font or animation name can come from a custom property. */
  fontVars: Set<string>
  animationVars: Set<string>
}

const VAR = /var\(\s*(--[\w-]+)/g

function noteUses(uses: Uses, cssText: string) {
  const fontValues = [
    ...declarations(cssText, 'font-family'),
    ...declarations(cssText, 'font').map(
      (font) => /(?:^|\s)[\d.]+[a-z%]*(?:\s*\/\s*[\w.%-]+)?\s+(.+)$/i.exec(font)?.[1] ?? '',
    ),
  ]
  for (const value of fontValues) {
    for (const f of fontNames(value)) uses.fonts.add(f)
    for (const m of value.matchAll(VAR)) uses.fontVars.add(m[1]!)
  }
  const animationValues = [...declarations(cssText, 'animation-name'), ...declarations(cssText, 'animation')]
  for (const value of animationValues) {
    for (const n of animationNames(value)) uses.animations.add(n)
    for (const m of value.matchAll(VAR)) uses.animationVars.add(m[1]!)
  }
  for (const m of cssText.matchAll(VAR)) uses.vars.add(m[1]!)
}

function animationNames(value: string): string[] {
  return value.split(',').flatMap((part) =>
    part
      .trim()
      .split(/\s+/)
      .filter((t) => t && !ANIMATION_KEYWORD.test(t) && !t.startsWith('var(')),
  )
}

type Deferred = {
  keyframes: { rule: CSSRule; wrappers: string[] }[]
  fonts: { rule: CSSRule; wrappers: string[] }[]
  /* Include ancestor declarations that supply inherited variables. */
  roots: { body: string; wrappers: string[]; rank: number }[]
}

/* Nested selectors without an explicit parent still depend on the enclosing rule. */
function nestedSelector(parent: string, child: string): string {
  const base = splitSelectors(parent).length > 1 ? `:is(${parent})` : parent
  return splitSelectors(child)
    .map((part) => (part.includes('&') ? part.replace(/&/g, base) : `${base} ${part}`))
    .join(', ')
}

function ownDeclarations(rule: CSSRule): string {
  const style = (rule as { style?: { cssText?: string } }).style
  return typeof style?.cssText === 'string' && style.cssText ? style.cssText : block(rule.cssText)
}

function keepRules(
  rules: CSSRuleList,
  els: Element[],
  localEls: Element[],
  ancestors: Element[],
  marks: Set<string>,
  scope: string,
  uses: Uses,
  deferred: Deferred,
  wrappers: string[],
  parent?: string,
): string[] {
  const out: string[] = []
  const rootMark = els[0]?.getAttribute(DOOP_ATTR.carriedScope)
  for (const rule of [...rules]) {
    const text = rule.cssText
    if (text.startsWith('@font-face')) deferred.fonts.push({ rule, wrappers })
    else if (/^@(-webkit-)?keyframes/.test(text)) deferred.keyframes.push({ rule, wrappers })
    else if ('selectorText' in rule && typeof rule.selectorText === 'string') {
      const selectorText = parent ? nestedSelector(parent, rule.selectorText) : rule.selectorText
      const selectors = unscope(selectorText, marks)
      const body = ownDeclarations(rule)
      /* Root declarations can supply inherited values even when no descendant matches the selector. */
      const global = selectors.filter(
        (s) => /^(:root|html|body|\*)$/i.test(s) || (SCOPE_MARK.test(s) && marks.has(/"([^"]*)"/.exec(s)?.[1] ?? '')),
      )
      const own = selectors.filter((s) => !global.includes(s))
      const nearest = own.length ? ancestors.findIndex((el) => matchesAny([el], own.join(', '))) : -1
      if (global.length || nearest >= 0) {
        const rank = global.some((s) => s === '*' || SCOPE_MARK.test(s))
          ? -1
          : nearest >= 0
            ? nearest
            : ancestors.length + 1
        deferred.roots.push({ body, wrappers, rank })
      }
      const matching = own.filter((part) => matchesAny(els, part))
      if (matching.length) {
        const local = matching
          .map((part) => localize(part, els, localEls, scope))
          .filter(Boolean)
          /* Rebind rules from an earlier move to the new scope. */
          .map((part) =>
            rootMark
              ? part.split(`[${DOOP_ATTR.carriedScope}="${rootMark}"]`).join(`[${DOOP_ATTR.carriedScope}="${scope}"]`)
              : part,
          )
          .join(', ')
        if (local) {
          out.push(`${scopeSelector(local, scope)} { ${body} }`)
          noteUses(uses, `{${body}}`)
        }
      }
      const nested = (rule as { cssRules?: CSSRuleList }).cssRules
      if (nested && nested.length)
        out.push(...keepRules(nested, els, localEls, ancestors, marks, scope, uses, deferred, wrappers, selectorText))
    } else if ('cssRules' in rule && rule.cssRules && typeof rule.cssRules === 'object') {
      const inner = keepRules(
        rule.cssRules as CSSRuleList,
        els,
        localEls,
        ancestors,
        marks,
        scope,
        uses,
        deferred,
        [...wrappers, head(text)],
        parent,
      )
      if (inner.length) out.push(`${head(text)} {\n${inner.join('\n')}\n}`)
    }
  }
  return out
}

export function scopeMarkup(outerHtml: string, scope: string): string {
  const tpl = document.createElement('template')
  tpl.innerHTML = outerHtml
  for (const el of tpl.content.children) el.setAttribute(DOOP_ATTR.carriedScope, scope)
  return tpl.innerHTML
}

export function renameInCss(css: string, renamed: Record<string, string> | undefined): string {
  if (!renamed || !Object.keys(renamed).length) return css
  const rename = (id: string) => renamed[id] ?? id
  /* Rewrite ID selectors in selectors and fragment URLs in declarations. Leave color literals alone. */
  return css.replace(/[^{};]*([{};]|$)/g, (chunk, end: string) =>
    end === '{'
      ? chunk.replace(/#([\w-]+)/g, (_, id: string) => `#${rename(id)}`)
      : chunk.replace(
          /url\(\s*(['"]?)#([^'")\s]+)\1\s*\)/g,
          (_, q: string, id: string) => `url(${q}#${rename(id)}${q})`,
        ),
  )
}

/* The capture reset records exactly which properties rely on inheritance.
 * Recover those values down the source ancestry, including indexed styles
 * and a root previously carried into this frame. Geometry never inherits. */
function captureInheritance(root: Element, ancestors: Element[], sheets: CSSStyleSheet[], scope: string): string {
  if (!root.hasAttribute('data-capture-style')) return ''
  const properties = new Set<string>()
  const indexed = new Map<string, CSSStyleDeclaration>()
  const scoped = new Map<string, { mark: string; style: CSSStyleDeclaration }[]>()
  const previous = new Map<string, CSSStyleDeclaration>()
  for (const sheet of sheets) {
    for (const rule of sheet.cssRules) {
      if (!('selectorText' in rule) || !('style' in rule)) continue
      const styleRule = rule as CSSStyleRule
      const { selectorText, style } = styleRule
      if (selectorText.includes(':where([data-capture-style])')) {
        for (let i = 0; i < style.length; i++) {
          const prop = style.item(i)
          if (style.getPropertyValue(prop) === 'inherit') properties.add(prop)
        }
      }
      const carried = SCOPED.exec(selectorText)
      const id = /^\[data-capture-style="([a-z0-9]+)"\]$/.exec(carried?.[1] ?? selectorText)?.[1]
      if (id && carried) {
        const rules = scoped.get(id) ?? []
        rules.push({ mark: SCOPE_VALUE.exec(selectorText)![1]!, style })
        scoped.set(id, rules)
      } else if (id) indexed.set(id, style)
      else if (SCOPE_MARK.test(selectorText)) previous.set(SCOPE_VALUE.exec(selectorText)![1]!, style)
    }
  }
  const inherited = document.createElement('span').style
  const activeScopes = new Set<string>()
  for (const el of [...ancestors].reverse().concat(root)) {
    const mark = el.getAttribute(DOOP_ATTR.carriedScope)
    if (mark) activeScopes.add(mark)
    const id = el.getAttribute('data-capture-style') ?? ''
    const chain = [indexed.get(id), previous.get(mark ?? '')]
    for (const rule of scoped.get(id) ?? []) if (activeScopes.has(rule.mark)) chain.push(rule.style)
    chain.push((el as HTMLElement | SVGElement).style)
    for (const prop of properties) {
      // Only a declaration on this element wins over inheritance. An explicit
      // 'inherit' overrides a lower-priority declaration on the same element.
      let value = ''
      for (const style of chain) value = style?.getPropertyValue(prop) || value
      if (value && value !== 'inherit' && value !== 'unset') inherited.setProperty(prop, value)
    }
  }
  return inherited.length
    ? `[${DOOP_ATTR.carriedScope}="${scope}"] { ${inherited.cssText.replaceAll('<', '\\3c ')} }`
    : ''
}

/** Scope transferred rules to the moved subtree so they cannot restyle unrelated layers. */
export function carriedCss(sourceHtml: string, selector: string, scope: string): string {
  /* A frame's source can omit the styles supplied by its components. */
  const components = useStore.getState().canvas?.components ?? []
  const doc = parse(syncComponentHead(sourceHtml, componentsUsedBy(sourceHtml, components)))
  let root: Element | null
  try {
    root = doc.querySelector(selector)
  } catch {
    root = null
  }
  if (!root || typeof CSSStyleSheet === 'undefined' || !('replaceSync' in CSSStyleSheet.prototype)) return ''
  const els = [root, ...root.querySelectorAll('*')]
  const detached = document.createElement('template')
  detached.content.append(root.cloneNode(true))
  const localRoot = detached.content.firstElementChild!
  const localEls = [localRoot, ...localRoot.querySelectorAll('*')]
  const ancestors: Element[] = []
  for (let el = root.parentElement; el && el !== doc.documentElement; el = el.parentElement) ancestors.push(el)
  const marks = new Set(
    [...els, ...ancestors].map((el) => el.getAttribute(DOOP_ATTR.carriedScope)).filter((m): m is string => !!m),
  )
  const uses: Uses = {
    fonts: new Set(),
    animations: new Set(),
    vars: new Set(),
    fontVars: new Set(),
    animationVars: new Set(),
  }
  for (const el of els) {
    const inline = el.getAttribute('style')
    if (inline) noteUses(uses, `{${inline}}`)
  }
  const deferred: Deferred = { keyframes: [], fonts: [], roots: [] }
  const out: string[] = []
  const sheets: CSSStyleSheet[] = []
  for (const node of doc.querySelectorAll('style, head link[rel~="stylesheet"]')) {
    if (root.contains(node)) continue
    let sheet
    if (node.localName === 'link') {
      sheet = captureSheet(node)
      if (!sheet) continue
    } else {
      sheet = new CSSStyleSheet()
      try {
        sheet.replaceSync(node.textContent ?? '')
      } catch {
        continue
      }
    }
    sheets.push(sheet)
    out.push(...keepRules(sheet.cssRules, els, localEls, ancestors, marks, scope, uses, deferred, []))
  }
  const inherited = captureInheritance(root, ancestors, sheets, scope)
  if (inherited) {
    out.push(inherited)
    noteUses(uses, inherited)
  }
  /* Follow variable references transitively to include indirect dependencies. */
  const defined = new Map<string, { value: string; wrappers: string[] }[]>()
  /* Apply the closest ancestor last to preserve inheritance. */
  const sources = deferred.roots.map((root, order) => ({ ...root, order }))
  sources.sort((a, b) => b.rank - a.rank || a.order - b.order)
  for (const { body, wrappers } of sources)
    for (const m of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+)/g)) {
      const list = defined.get(m[1]!) ?? []
      list.push({ value: m[2]!.trim(), wrappers })
      defined.set(m[1]!, list)
    }
  const vars = new Map<string, { value: string; wrappers: string[] }[]>()
  const queue = [...uses.vars]
  while (queue.length) {
    const name = queue.pop()!
    if (vars.has(name)) continue
    const definitions = defined.get(name)
    if (!definitions) continue
    vars.set(name, definitions)
    for (const { value } of definitions) {
      for (const m of value.matchAll(VAR)) {
        queue.push(m[1]!)
        /* A variable used as a font or animation name can itself reference another variable. */
        if (uses.fontVars.has(name)) uses.fontVars.add(m[1]!)
        if (uses.animationVars.has(name)) uses.animationVars.add(m[1]!)
      }
      noteUses(uses, `{x:${value}}`)
      if (uses.fontVars.has(name)) for (const f of fontNames(value)) uses.fonts.add(f)
      if (uses.animationVars.has(name)) for (const n of animationNames(value)) uses.animations.add(n)
    }
  }
  const byGroup = new Map<string, { wrappers: string[]; lines: string[] }>()
  for (const [name, definitions] of vars)
    for (const { value, wrappers } of definitions) {
      const key = wrappers.join('|')
      const group = byGroup.get(key) ?? { wrappers, lines: [] }
      group.lines.push(`  ${name}: ${value};`)
      byGroup.set(key, group)
    }
  const varBlocks = [...byGroup.values()].map(({ wrappers, lines }) =>
    wrap(wrappers, `[${DOOP_ATTR.carriedScope}="${scope}"] {\n${lines.join('\n')}\n}`),
  )
  out.unshift(...varBlocks)
  for (const { rule, wrappers } of deferred.keyframes) {
    const name = 'name' in rule && typeof rule.name === 'string' ? rule.name : head(rule.cssText).split(/\s+/)[1]
    if (name && uses.animations.has(name)) out.push(wrap(wrappers, rule.cssText))
  }
  for (const { rule, wrappers } of deferred.fonts) {
    const [family] = declarations(rule.cssText, 'font-family')
    if (family && fontNames(family).some((f) => uses.fonts.has(f))) out.push(wrap(wrappers, rule.cssText))
  }
  return out.join('\n')
}

const KEYFRAMES = /@(-webkit-)?keyframes\s+([\w-]+)/g

function renameAnimations(text: string, renamed: Map<string, string>, animationVars: Set<string>): string {
  const swap = (value: string) => value.replace(/[\w-]+/g, (token) => renamed.get(token) ?? token)
  return text
    .replace(KEYFRAMES, (hit, prefix: string, name: string) =>
      renamed.has(name) ? `@${prefix ?? ''}keyframes ${renamed.get(name)}` : hit,
    )
    .replace(ANIMATION_DECLARATION, (_, head: string, value: string) => `${head}${swap(value)}`)
    .replace(/((--[\w-]+)\s*:\s*)([^;}]*)/g, (hit, head: string, name: string, value: string) =>
      animationVars.has(name) ? `${head}${swap(value)}` : hit,
    )
}

const ANIMATION_DECLARATION = /((?<![\w-])(?:-webkit-)?animation(?:-name)?\s*:\s*)([^;}]*)/g

function fontFaceFamilies(css: string): string[] {
  const out: string[] = []
  for (const face of css.matchAll(/@font-face\s*\{[^}]*\}/g)) {
    const m = /font-family\s*:\s*(["']?)([^;"']+)\1/i.exec(face[0])
    if (m) out.push(m[2]!.trim())
  }
  return out
}

function fontVariables(text: string): Set<string> {
  return variablesReadIn(text, /font(?:-family)?\s*:\s*([^;}]*)/gi)
}

function animationVariables(text: string): Set<string> {
  return variablesReadIn(text, ANIMATION_DECLARATION)
}

function variablesReadIn(text: string, declaration: RegExp): Set<string> {
  const vars = new Set<string>()
  for (const m of text.matchAll(declaration)) for (const v of m[m.length - 1]!.matchAll(VAR)) vars.add(v[1]!)
  let grew = true
  while (grew) {
    grew = false
    for (const m of text.matchAll(/(--[\w-]+)\s*:\s*([^;}]*)/g))
      if (vars.has(m[1]!))
        for (const v of m[2]!.matchAll(VAR))
          if (!vars.has(v[1]!)) {
            vars.add(v[1]!)
            grew = true
          }
  }
  return vars
}

function renameFamilies(text: string, renamed: Map<string, string>, fontVars: Set<string>): string {
  const lower = new Map([...renamed].map(([k, v]) => [k.toLowerCase(), v]))
  const swapList = (value: string) =>
    value
      .split(',')
      .map((item) => {
        const bare = item.trim().replace(/^["']|["']$/g, '')
        const next = lower.get(bare.toLowerCase())
        return next ? item.replace(bare, next) : item
      })
      .join(',')
  return (
    text
      .replace(/(font-family\s*:\s*)([^;}]*)/gi, (_, head: string, value: string) => `${head}${swapList(value)}`)
      /* A renamed font can be referenced indirectly through a custom property. */
      .replace(/((--[\w-]+)\s*:\s*)([^;}]*)/g, (hit, head: string, name: string, value: string) =>
        fontVars.has(name) ? `${head}${swapList(value)}` : hit,
      )
      .replace(/(\bfont\s*:\s*)([^;}]*)/gi, (_, head: string, value: string) => {
        const m = /^(.*?[\d.]+[a-z%]*(?:\s*\/\s*[\w.%-]+)?\s+)(.+)$/i.exec(value)
        return m ? `${head}${m[1]}${swapList(m[2]!)}` : `${head}${value}`
      })
  )
}

/**
 * Keep the last copy of repeated rules to preserve the cascade. Leave statements such as @import and @layer in
 * place because their order is significant.
 */
export function joinCarriedSheets(sheets: readonly string[]): string {
  const rules = sheets.flatMap(topLevelRules)
  const last = new Map(rules.map((rule, i) => [rule, i]))
  return rules.filter((rule, i) => rule.endsWith(';') || last.get(rule) === i).join('\n')
}

function topLevelRules(css: string): string[] {
  const rules: string[] = []
  let depth = 0
  let quote: string | null = null
  let start = 0
  const take = (end: number) => {
    const rule = css.slice(start, end).trim()
    if (rule) rules.push(rule)
    start = end
  }
  for (let i = 0; i < css.length; i++) {
    const ch = css[i]!
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote) quote = null
    } else if (ch === '"' || ch === "'") quote = ch
    else if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2)
      i = end < 0 ? css.length : end + 1
    } else if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) take(i + 1)
    } else if (ch === ';' && depth === 0) take(i + 1)
  }
  take(css.length)
  return rules
}

export function withCarriedCss(destHtml: string, css: string, scopes?: string | string[]): string {
  if (!css.trim()) return destHtml
  const doc = parse(destHtml)
  for (const style of doc.querySelectorAll(`style[${DOOP_ATTR.carried}]`))
    if (style.textContent === css) return destHtml
  const marks = scopes === undefined ? [] : Array.isArray(scopes) ? scopes : [scopes]
  const suffix = marks[0] ?? 'carried'
  const existing = [...doc.querySelectorAll('style')].map((style) => style.textContent ?? '').join('\n')
  const fresh = (name: string, taken: Set<string>) => {
    let next = `${name}-${suffix}`
    for (let n = 2; taken.has(next); n++) next = `${name}-${suffix}-${n}`
    taken.add(next)
    return next
  }
  const animations = new Set([...existing.matchAll(KEYFRAMES)].map((m) => m[2]!))
  const renamedAnimations = new Map<string, string>()
  for (const m of css.matchAll(KEYFRAMES)) {
    const name = m[2]!
    if (animations.has(name) && !renamedAnimations.has(name)) renamedAnimations.set(name, fresh(name, animations))
  }
  const families = new Set(fontFaceFamilies(existing).map((f) => f.toLowerCase()))
  const renamedFamilies = new Map<string, string>()
  for (const family of fontFaceFamilies(css))
    if (families.has(family.toLowerCase()) && !renamedFamilies.has(family))
      renamedFamilies.set(family, fresh(family, families))
  const inlineStyles = marks
    .flatMap((mark) => [
      ...doc.querySelectorAll(
        `[${DOOP_ATTR.carriedScope}="${mark}"] [style], [${DOOP_ATTR.carriedScope}="${mark}"][style]`,
      ),
    ])
    .map((el) => `{${el.getAttribute('style') ?? ''}}`)
    .join('\n')
  const fontVars = fontVariables(`${css}\n${inlineStyles}`)
  const animationVars = animationVariables(`${css}\n${inlineStyles}`)
  let sheet = css
  if (renamedAnimations.size) sheet = renameAnimations(sheet, renamedAnimations, animationVars)
  if (renamedFamilies.size) sheet = renameFamilies(sheet, renamedFamilies, fontVars)
  if (renamedAnimations.size || renamedFamilies.size)
    for (const mark of marks)
      for (const root of doc.querySelectorAll(`[${DOOP_ATTR.carriedScope}="${mark}"]`))
        for (const el of [root, ...root.querySelectorAll('[style]')]) {
          const inline = el.getAttribute('style')
          if (!inline || !/animation|font|--/.test(inline)) continue
          let next = `{${inline}}`
          if (renamedAnimations.size) next = renameAnimations(next, renamedAnimations, animationVars)
          if (renamedFamilies.size) next = renameFamilies(next, renamedFamilies, fontVars)
          el.setAttribute('style', next.slice(1, -1))
        }
  const style = doc.createElement('style')
  style.setAttribute(DOOP_ATTR.carried, '')
  style.textContent = sheet.replaceAll('<', '\\3c ')
  doc.head.append(style)
  return serialize(doc)
}
