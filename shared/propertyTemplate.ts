import {
  isPropName,
  type WireComponentDef,
  parseBindings,
  parseStyle,
  USE_TAG,
  type PartOverride,
} from './components.ts'
import { DOOP_ATTR } from './doopAttrs.ts'
import { staticTemplateFills } from './propertySlots.ts'

export type LocalPart = Pick<PartOverride, 'style' | 'text'>
export type StoredPart = LocalPart & Pick<PartOverride, 'attrs'>

// Only edit one declaration. A delimiter, an unterminated string or an
// unmatched parenthesis could change the next declaration on the element.
export function singleValue(css: string) {
  if (!css || css.trim() !== css || /[;{}[\]\\\r\n]|\/\*/.test(css)) return false
  let depth = 0
  let quote = ''
  for (const char of css) {
    if (quote) {
      if (char === quote) quote = ''
    } else if (char === '"' || char === "'") quote = char
    else if (char === '(') depth++
    else if (char === ')' && --depth < 0) return false
  }
  return !quote && depth === 0
}

// Rebuilding inline styles through parseStyle coalesces duplicates and
// reorders overrides. Limit writes to fields with known overlap rules.
function overlaps(name: string) {
  if (
    name.startsWith('--') ||
    /^(color|opacity|display|position|visibility|text-align|letter-spacing|word-spacing|box-shadow|text-shadow|cursor|z-index)$/.test(
      name,
    )
  )
    return /^all$/
  if (/^(padding|margin)$/.test(name)) return new RegExp('^(all$|' + name + '-)')
  if (/^(padding|margin)-(top|bottom|left|right)$/.test(name))
    return new RegExp('^(all$|' + name.split('-')[0] + '($|-(block|inline)))')
  if (/^(rotate|translate|scale|aspect-ratio|fill|fill-opacity|stroke|stroke-width|stroke-opacity|order)$/.test(name))
    return /^all$/
  if (/^(left|top|right|bottom)$/.test(name)) return /^(all$|inset($|-))/
  if (/^flex-(grow|shrink|basis)$/.test(name)) return /^(all|flex)$/
  if (/^flex-(direction|wrap)$/.test(name)) return /^(all|flex-flow)$/
  if (/^(row|column)-gap$/.test(name)) return /^(all|gap|grid-gap|grid-row-gap|grid-column-gap)$/
  if (/^(align|justify)-(content|items|self)$/.test(name)) return new RegExp('^(all|place-' + name.split('-')[1] + ')$')
  if (/^border-(width|style|color)$/.test(name))
    return new RegExp('^(all$|border($|-(top|left|bottom|right|inline|block)($|-' + name.slice(7) + '$)))')
  if (/^(font-(size|style|weight|family)|line-height)$/.test(name)) return /^(all|font)$/
  if (name === 'overflow') return /^(all|overflow-(x|y|inline|block))$/
  // The fill editor writes independent longhands in one guarded batch.
  // Axis declarations and prefixed aliases can mask those assignments.
  if (name === 'background-position') return /^(all|background|background-position-[xy])$/
  if (name === 'background-repeat') return /^(all|background|background-repeat-[xy])$/
  if (/^background-(color|image|size|origin|clip|attachment|blend-mode)$/.test(name))
    return new RegExp('^(all|background|-webkit-' + name + ')$')
  if (/^(min-|max-)?(width|height)$/.test(name)) return /^(all|(min-|max-)?(inline|block)-size)$/
  if (name === 'border-radius') return /^(all|border-.*-radius)$/
}

function independentStyle(raw: string, name: string, current: LocalPart['style']) {
  const validName = (key: string) => !(key in Object.prototype) && /^(?:-?[a-z][a-z0-9-]*|--[a-zA-Z0-9_-]+)$/.test(key)
  if (!validName(name)) return
  const overlap = overlaps(name)
  if (!overlap) return
  const keys = new Set<string>()
  for (const declaration of raw.split(';')) {
    if (!declaration.trim()) continue
    const colon = declaration.indexOf(':')
    if (colon < 1) return
    const key = declaration.slice(0, colon).trim()
    const normalized = key.startsWith('--') ? key : key.toLowerCase()
    if (!validName(normalized) || keys.has(normalized) || !singleValue(declaration.slice(colon + 1).trim())) return
    keys.add(normalized)
  }
  // A newly appended longhand wins over a template shorthand. The
  // definition revision pins that shorthand. Never reorder competing
  // local assignments or overwrite a declaration masked by a later one.
  const base = parseStyle(raw)
  if (!keys.has(name)) {
    for (const key of keys) {
      if (key === 'all' || !overlap.test(key) || /!\s*important$/i.test(base.get(key) ?? '')) continue
      if (['padding', 'margin', 'background', 'border', 'font', 'flex', 'gap', 'flex-flow', 'inset'].includes(key))
        keys.delete(key)
    }
  }
  for (const [key, css] of Object.entries(current ?? {})) {
    if (!validName(key) || (css !== null && !singleValue(css))) return
    keys.add(key)
  }
  for (const key of keys) if (key !== name && overlap.test(key)) return
  return { value: base.get(name) ?? null }
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** Local formatting has no references. Reject structural edits, unknown
 * fields and empty maps before comparing canonical markers. */
export function isLocalPart(value: unknown): value is LocalPart {
  return isStoredPart(value) && !value.attrs
}

// Older editors also recorded layer names and descriptive attributes here,
// and editing a text on the canvas marks its element (DOOP_ATTR.text).
// Preserve them on a field edit. Never accept them as a part reset.
const STORED_ATTRS: readonly string[] = [DOOP_ATTR.name, DOOP_ATTR.text, 'title', 'alt', 'aria-label']

export function isStoredPart(value: unknown): value is StoredPart {
  if (!record(value) || !Object.keys(value).length) return false
  for (const [key, field] of Object.entries(value)) {
    if (key === 'text' && typeof field === 'string') continue
    if ((key !== 'style' && key !== 'attrs') || !record(field) || !Object.keys(field).length) return false
    for (const [name, value] of Object.entries(field)) {
      if (key === 'attrs' && !STORED_ATTRS.includes(name)) return false
      if (!name || name in Object.prototype || (value !== null && typeof value !== 'string')) return false
    }
  }
  return true
}

/** Compute the same eligible positions from DOM and parse5 templates.
 * A keyed child may supply declared props and static named slot fills.
 * Text cannot replace a binding or erase children. A local style cannot
 * mask a style binding. Ignore conditional and slotted positions. */
export function propertyTemplate<
  T extends { tagName: string; nodeName: string; childNodes: ArrayLike<{ nodeName: string }> },
>(
  elements: Iterable<T>,
  attr: (node: T, name: string) => string | null | undefined,
  parent: (node: T) => T | null | undefined,
  attributes: (node: T) => string[],
  definition: (id: string) => WireComponentDef | undefined,
  leafText: (node: T) => string | undefined,
) {
  const children = new Map<string, string>()
  const editable = new Map<string, string>()
  const configured = new Map<string, Record<string, string>>()
  const local = new Map<string, T>()
  const seen = new Set<string>()
  let rootPart: string | undefined
  for (const el of elements) {
    const part = attr(el, DOOP_ATTR.part)
    const tag = el.tagName.toLowerCase()
    if (part && seen.has(part)) return
    if (part) seen.add(part)
    if (!parent(el)) rootPart = part ?? undefined
    if (tag === USE_TAG) {
      const component = attr(el, 'component')
      if (!part || !component || attr(el, 'overrides') != null) return
      if (el.childNodes.length && !staticTemplateFills(el, definition(component)?.slots)) return
      children.set(part, component)
    }
    if (!part || part in Object.prototype || attr(el, DOOP_ATTR.if) != null || attr(el, DOOP_ATTR.slot) != null)
      continue
    let visible = true
    for (let node = parent(el); node; node = parent(node)) {
      if (
        attr(node, DOOP_ATTR.if) != null ||
        attr(node, DOOP_ATTR.slot) != null ||
        parseBindings(attr(node, DOOP_ATTR.prop) ?? '', node.tagName).some(({ target }) => target === null)
      ) {
        visible = false
        break
      }
    }
    if (!visible) continue
    if (tag === USE_TAG) {
      const id = children.get(part)!
      const names = attributes(el).filter((key) => key !== 'component' && key !== DOOP_ATTR.part)
      if (names.length || el.childNodes.length) {
        const child = definition(id)
        if (
          !child ||
          !names.every((name) => {
            const prop = child.props.find((p) => p.name === name)
            const value = attr(el, name)
            return (
              isPropName(name) &&
              prop &&
              value != null &&
              (prop.type !== 'enum' || prop.options?.includes(value)) &&
              (prop.type !== 'boolean' || value === 'true' || value === 'false')
            )
          })
        )
          continue
        configured.set(part, Object.fromEntries(names.map((name) => [name, attr(el, name)!])))
      }
      editable.set(part, id)
      continue
    }
    const bindings = parseBindings(attr(el, DOOP_ATTR.prop) ?? '', tag)
    if (bindings.some(({ target }) => target === 'style' || target?.startsWith('style.') || target?.startsWith('--')))
      continue
    local.set(part, el)
  }
  function field(part: string, field: 'text' | { style: string }, current?: LocalPart['style']) {
    const el = local.get(part)
    if (!el) return
    if (field !== 'text') {
      return independentStyle(attr(el, 'style') ?? '', field.style, current)
    }
    if (
      attr(el, DOOP_ATTR.prop) != null ||
      !/^(a|b|button|code|div|em|h[1-6]|i|label|li|p|small|span|strong|u)$/.test(el.tagName.toLowerCase())
    )
      return
    const value = leafText(el)
    if (value !== undefined) return { value }
  }
  return {
    rootPart,
    children,
    editable,
    configured,
    field,
    hasLocalPart: (part: string) => local.has(part),
    accepts(part: string, value: StoredPart) {
      const el = local.get(part)
      if (!el) return false
      // Reconciliation prunes text and styles identical to the template.
      // Avoid accepting pins that would disappear on the next compaction.
      if (value.attrs) {
        const bindings = parseBindings(attr(el, DOOP_ATTR.prop) ?? '', el.tagName)
        for (const [name, text] of Object.entries(value.attrs)) {
          // The main gets the text mark too once its own text is edited.
          // It sets nothing a person chose, so it may disappear.
          if (name === DOOP_ATTR.text) continue
          if ((attr(el, name) ?? null) === text || bindings.some(({ target }) => target === name)) return false
        }
      }
      if (value.text !== undefined) {
        const text = field(part, 'text')
        if (!text || text.value === value.text) return false
      }
      if (value.style) {
        const styles = parseStyle(attr(el, 'style') ?? undefined)
        if (Object.entries(value.style).some(([name, css]) => (styles.get(name) ?? null) === css)) return false
      }
      return true
    },
  }
}

export type PropertyTemplate = ReturnType<typeof propertyTemplate>
