import { isRecord } from '../../../shared/isRecord.ts'
import { createHash } from 'node:crypto'
import { serializeOuter, type DefaultTreeAdapterTypes as Tree } from 'parse5'
import { communityCopy, ComponentError, fail, type CreateFromHtml } from '../../../shared/componentCommands.ts'
import {
  attrOf,
  contextOfDefs,
  kidsOf,
  parseTemplateRoot,
  setAttr,
  stateFromUseAttrs,
} from '../../../shared/componentEngine.ts'
import {
  activeComponents,
  findComponent,
  MAX_COMPONENTS,
  USE_TAG,
  type ComponentDef,
} from '../../../shared/components.ts'
import { tokensCss, tokensUsedBy } from '../../../shared/designTokens.ts'
import { DOOP_ATTR } from '../../../shared/doopAttrs.ts'
import { withoutImportIdentity } from '../communityOrigins.ts'
import type { Canvas } from '../../../shared/types.ts'
import { importedCss, withCarriedFaces } from './componentActions.ts'
import { newComponentId } from './components.ts'
import { pushAll } from '../../../shared/pushAll.ts'

/* Read and rewrite the same references, including uses in slot content. Never let a
   name in a published template resolve against the recipient's private libraries. */
function template(def: ComponentDef, resolve: (ref: string, use?: Tree.Element) => string) {
  const root = parseTemplateRoot(def.template)
  if (!root) fail('Missing component template')
  function overrides(parts: unknown) {
    if (!isRecord(parts)) fail('Invalid overrides')
    for (const part of Object.values(parts)) {
      if (!isRecord(part)) continue
      if (part.swap && typeof part.swap !== 'string') fail('Invalid component swap')
      if (typeof part.swap === 'string' && part.swap) part.swap = resolve(part.swap)
      if (isRecord(part.use) && part.use.parts) overrides(part.use.parts)
      const markup = [part.html, part.slot]
        .filter((s) => typeof s === 'string')
        .join('')
        .toLowerCase()
      if (markup.includes(`<${USE_TAG}`) || markup.includes(DOOP_ATTR.instance)) fail('Unsupported nested override')
    }
  }
  const stack: Tree.Element[] = [root]
  for (let el = stack.pop(); el; el = stack.pop()) {
    if (attrOf(el, DOOP_ATTR.instance) || (el !== root && attrOf(el, DOOP_ATTR.component)))
      fail('Unsupported nested main')
    if (el.tagName === USE_TAG) {
      setAttr(el, 'component', resolve(attrOf(el, 'component') ?? '', el))
      const raw = attrOf(el, 'overrides')
      if (raw) {
        const parts: unknown = JSON.parse(raw)
        overrides(parts)
        setAttr(el, 'overrides', JSON.stringify(parts))
      }
    }
    pushAll(stack, kidsOf('content' in el ? (el as Tree.Template).content : el))
  }
  return root
}

/** Only definitions held on the listing. An adopted library component is a leaf
 *  with respect to its publisher: never open its source or copy its link. */
export function communityPicker(source: Canvas, target: Canvas) {
  const defs = activeComponents(source.components).sort((a, b) => a.name.localeCompare(b.name))
  const local = activeComponents(target.components)
  const existing = new Map<string, ComponentDef>()
  const origin = (componentId: string) => ({ canvasId: source.id, componentId })
  const resolve = (ref: string) => {
    const child = findComponent(source.components ?? [], ref)
    if (!child || child.status === 'deleted') fail('Missing component')
    return child.id
  }
  for (const def of defs) {
    const match = communityCopy(local, origin(def.id))
    if (match) existing.set(def.id, match)
  }
  const children = new Map<string, Set<string>>()
  const conflicts = new Map<string, string>()
  for (const def of defs) {
    if (existing.has(def.id)) continue
    const ids = new Set<string>()
    try {
      template(def, (ref, use) => {
        const id = resolve(ref)
        const match = existing.get(id)
        if (match && use) {
          /* Ask the same parser as the write, before offering a parent whose
             props the locally edited child can no longer accept. */
          const ctx = contextOfDefs(() => local)
          stateFromUseAttrs(use, match, ctx)
          if (ctx.issues.some((issue) => issue.code === 'unknown_prop' || issue.code === 'invalid_prop_value'))
            conflicts.set(def.id, match.name)
        }
        ids.add(id)
        return id
      })
      children.set(def.id, ids)
    } catch (error) {
      if (!(error instanceof ComponentError || error instanceof SyntaxError)) throw error
      /* A malformed or incomplete component does not prevent copying the rest. */
    }
  }

  /* Children first. Stop at local copies, even if the published version has
     gained new dependencies since the designer last copied it. */
  function dependencies(id: string) {
    const included = new Set<string>()
    const visiting = new Set<string>()
    let conflict: string | undefined
    function visit(key: string): boolean {
      if (existing.has(key) || included.has(key)) return true
      conflict = conflicts.get(key)
      if (conflict) return false
      const refs = children.get(key)
      if (!refs || visiting.has(key)) return false
      visiting.add(key)
      for (const ref of refs) if (!visit(ref)) return false
      visiting.delete(key)
      included.add(key)
      return true
    }
    if (!visit(id)) return { dependencies: null, conflict }
    included.delete(id)
    return { dependencies: [...included] }
  }
  const components = defs.map(({ id, name, description, rev }) => ({
    id,
    name,
    description,
    signature: String(rev),
    ...dependencies(id),
    localName: existing.get(id)?.name,
  }))
  const version = createHash('sha256')
    .update(JSON.stringify([components, [...existing].map(([id, def]) => [id, def.id, def.rev])]))
    .digest('hex')

  function copy(selected: string[], expected: string) {
    if (version !== expected) fail('Components changed. Reopen the picker and try again.')
    const wanted = new Set<string>()
    for (const id of selected) {
      const entry = components.find((item) => item.id === id)
      if (!entry?.dependencies || entry.localName) fail('This component is no longer available to copy.')
      for (const child of entry.dependencies) wanted.add(child)
      wanted.add(id)
    }
    const remaining = Math.max(0, MAX_COMPONENTS - local.length)
    if (wanted.size > remaining) fail(`This canvas has room for ${remaining} more components. Select fewer components.`)
    const ids = new Map([...wanted].map((id) => [id, newComponentId()]))
    const entries = [...wanted].map((id): CreateFromHtml => {
      const def = defs.find((item) => item.id === id)!
      const reuse = new Set<string>()
      const root = template(def, (ref) => {
        const child = resolve(ref)
        const match = existing.get(child)
        if (!match) return ids.get(child) ?? fail('Missing dependency')
        reuse.add(match.id)
        return match.id
      })
      const css = importedCss(target.id, source.id, def)
      /* The component stylesheet scopes :root and theme rules to instances.
         Inline defaults would override a theme on the component root. */
      const tokens = tokensUsedBy(def.template + '\n' + css, source.tokens ?? [])
      return {
        name: def.name,
        description: def.description,
        props: def.props,
        autoProps: false,
        html: withoutImportIdentity(serializeOuter(root)),
        css: withCarriedFaces(css, tokensCss(tokens, source.tokenThemes)),
        community: { origin: origin(id), head: def.head.map(withoutImportIdentity), reuse: [...reuse] },
      }
    })
    return { type: 'create-components' as const, entries, ids: { components: [...ids.values()] } }
  }
  return { components, version, copy }
}
