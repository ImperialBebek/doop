import {
  USE_TAG,
  isPropName,
  parseBindings,
  parseCondition,
  toPropName,
  type ComponentProp,
  type ComponentSlot,
} from '../components.ts'
import { DOOP_ATTR } from '../doopAttrs.ts'
import { pushAll } from '../pushAll.ts'
import { templateElements } from './mainTemplate.ts'
import { parseTemplateRoot } from './templates.ts'
import { type Element, type ParentNode, isElement, attrOf, setAttr, elementKids, directText } from './tree.ts'

export function boundProps(root: Element | undefined): string[] {
  if (!root) return []
  const names = templateElements(root).flatMap((el) =>
    el.tagName === USE_TAG ? [] : parseBindings(attrOf(el, DOOP_ATTR.prop) ?? '', el.tagName).map(({ prop }) => prop),
  )
  return [...new Set(names)]
}

/**
 * A rewritten main may omit inferred bindings. Restore them after aligning keys to preserve instance values. An
 * empty `data-doop-prop` opts out. Never restore a text binding over child elements.
 */
export function carryBindings(next: Element, previous: Element | undefined, keeps: (prop: string) => boolean) {
  if (!previous) return []
  const old = new Map<string, Element>()
  for (const el of templateElements(previous)) {
    const key = attrOf(el, DOOP_ATTR.part)
    if (key && el.tagName !== USE_TAG && attrOf(el, DOOP_ATTR.prop)) old.set(key, el)
  }
  /* Only explicit bindings block restoration. The same prop may have supplied both text and an aria-label. */
  const bound = new Set(boundProps(next))
  const carried = new Set<string>()
  for (const el of templateElements(next)) {
    const key = attrOf(el, DOOP_ATTR.part)
    const was = key ? old.get(key) : undefined
    if (!was || was.tagName !== el.tagName || el.tagName === USE_TAG || attrOf(el, DOOP_ATTR.prop) !== undefined)
      continue
    const kept = parseBindings(attrOf(was, DOOP_ATTR.prop) ?? '', el.tagName).filter(
      ({ target, prop }) => !bound.has(prop) && keeps(prop) && (target !== null || elementKids(el).length === 0),
    )
    if (!kept.length) continue
    setAttr(
      el,
      DOOP_ATTR.prop,
      kept.map(({ target, prop }) => (target === null ? prop : `${target}:${prop}`)).join(','),
    )
    for (const { prop } of kept) carried.add(prop)
  }
  return [...carried]
}

const declaredOf = (declared: ComponentProp[], name: string) => declared.find((prop) => prop.name === name)

/** Enum props can exist solely in the declaration because they set attributes on the root. */
export function derivePropsAndSlots(
  template: string,
  declared: ComponentProp[],
): { props: ComponentProp[]; slots: ComponentSlot[] } {
  const root = parseTemplateRoot(template)
  const props = new Map<string, ComponentProp>()
  for (const prop of declared) if (prop.type === 'enum' && isPropName(prop.name)) props.set(prop.name, prop)
  const slots: ComponentSlot[] = []
  if (!root) return { props: [...props.values()], slots }
  const stack: Element[] = [root]
  const order: Element[] = []
  for (let el = stack.pop(); el; el = stack.pop()) {
    order.push(el)
    pushAll(stack, elementKids(el).reverse())
  }
  for (const el of order) {
    for (const { target, prop } of parseBindings(attrOf(el, DOOP_ATTR.prop) ?? '', el.tagName)) {
      if (props.has(prop)) continue
      const known = declaredOf(declared, prop)
      const type = target === 'src' ? 'image' : target === 'href' ? 'link' : 'text'
      props.set(prop, {
        name: prop,
        type: known?.type ?? type,
        /* Boolean defaults control visibility. Text defaults come from the template. */
        ...(known?.type === 'boolean' && known.default !== undefined ? { default: known.default } : {}),
        ...descriptionOf(known),
      })
    }
    const condition = parseCondition(attrOf(el, DOOP_ATTR.if) ?? '')
    if (condition && isPropName(condition.prop) && !props.has(condition.prop)) {
      const known = declaredOf(declared, condition.prop)
      props.set(condition.prop, {
        name: condition.prop,
        type: known?.type ?? 'boolean',
        default: known?.default ?? 'true',
        ...(known?.options ? { options: known.options } : {}),
        ...descriptionOf(known),
      })
    }
    const slot = attrOf(el, DOOP_ATTR.slot)
    if (slot !== undefined) {
      slots.push({
        name: slot || 'default',
        suggested: (attrOf(el, DOOP_ATTR.slotSuggest) ?? '')
          .split(',')
          .map((name) => name.trim())
          .filter(Boolean),
      })
    }
  }
  return { props: [...props.values()], slots }
}

const descriptionOf = (prop: ComponentProp | undefined) => (prop?.description ? { description: prop.description } : {})

const ROLE_NAMES: Record<string, string> = {
  h1: 'title',
  h2: 'title',
  h3: 'title',
  h4: 'title',
  h5: 'title',
  h6: 'title',
  button: 'label',
  a: 'label',
  label: 'label',
  summary: 'label',
  li: 'item',
  figcaption: 'caption',
  caption: 'caption',
  small: 'caption',
  blockquote: 'quote',
  time: 'date',
  th: 'heading',
  td: 'cell',
}

/* Utility classes describe appearance and make poor prop names. */
const UTILITY_CLASS =
  /[:[\]/.]|^-|^(flex|grid|block|inline|hidden|relative|absolute|truncate|uppercase|italic|underline|antialiased)$|^(text|font|bg|border|rounded|shadow|leading|tracking|p|px|py|pt|pb|pl|pr|m|mx|my|mt|mb|ml|mr|w|h|min|max|gap|flex|grid|inline|items|justify|opacity|whitespace)-/

function ownPropName(el: Element): string | undefined {
  const classes = (attrOf(el, 'class') ?? '').split(/\s+/).filter((name) => name && !UTILITY_CLASS.test(name))
  const raw = attrOf(el, 'data-name') ?? classes.at(-1) ?? ''
  const name = raw && raw.length < 30 ? toPropName(raw) : 'value'
  return name === 'value' ? undefined : name
}

function roleName(el: Element, root: Element): string {
  for (let node: Element | undefined = el; node;) {
    const role = ROLE_NAMES[node.tagName]
    if (role) return role
    if (node === root) break
    const parent: ParentNode | null = node.parentNode
    node = parent && isElement(parent) ? parent : undefined
  }
  return el === root ? 'label' : 'text'
}

export function inferBindings(root: Element, limit = 12): string[] {
  const used = new Set<string>()
  let count = 0
  const take = (base: string) => {
    let candidate = base
    for (let n = 2; used.has(candidate); n++) candidate = `${base}-${n}`
    used.add(candidate)
    return candidate
  }
  const stack: Element[] = [root]
  const order: Element[] = []
  for (let el = stack.pop(); el; el = stack.pop()) {
    if (el.tagName === 'style' || el.tagName === 'script' || el.tagName === 'svg') continue
    if (attrOf(el, DOOP_ATTR.instance) || el.tagName === USE_TAG) continue
    order.push(el)
    pushAll(stack, elementKids(el).reverse())
  }
  for (const el of order) {
    if (count >= limit || attrOf(el, DOOP_ATTR.prop) !== undefined || attrOf(el, DOOP_ATTR.slot) !== undefined) continue
    const bindings: string[] = []
    const own = ownPropName(el)
    if (el.tagName === 'img' && attrOf(el, 'src')) bindings.push(`src:${take(own ?? 'image')}`)
    if (el.tagName === 'a' && attrOf(el, 'href')) bindings.push(`href:${take(own ? `${own}-link` : 'link')}`)
    if (elementKids(el).length === 0 && directText(el)) bindings.push(take(own ?? roleName(el, root)))
    if (bindings.length) {
      setAttr(el, DOOP_ATTR.prop, bindings.join(','))
      count += bindings.length
    }
  }
  return [...used]
}
