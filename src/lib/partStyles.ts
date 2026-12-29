import { MAX_PROPERTY_CHANGES } from '../../shared/componentRuntime'
import { DOOP_ATTR } from '../../shared/doopAttrs'
import { elementIdSelector } from '../../shared/elementId'
import type { WireComponentDef } from '../../shared/components'
import { readDocument } from './layers'
import { VECTOR_PAINT, vectorShapes } from './vectorShapes'
import { observePartField } from '../../shared/partFields'
import type { Frame } from '../../shared/types'
import { browserPropertyTemplate, componentContextOf, simplePropertyTarget } from './components'
import { editorSession } from './editorSession'
import { requestFrame, type PickedLayerEdit, type StylePatch } from './frameBridge'
import { t } from './i18n'
import { isLayerLocked } from './layerTargets'
import { partDraftKey, savePartStyles } from './propertyEdits'
import { canEditOpenCanvas, useStore } from './store'
import { tellEditFailed } from './tellEditFailed'

// The Layers panel treats an SVG as one layer. Its visible paint lives
// on keyed descendants. Capture their own assignments with the layer's
// original observation, even when SVG IDs repeat across instances.
function shapeParts(
  frame: Frame,
  selector: string,
  instanceId: string,
  defs: WireComponentDef[],
  template: NonNullable<ReturnType<typeof browserPropertyTemplate>>,
) {
  const doc = readDocument(frame.html)
  const layer = doc.querySelector(selector)
  const shapes = vectorShapes(layer)
  if (!shapes.length || shapes[0] === layer) return []
  if (shapes.length > MAX_PROPERTY_CHANGES) return null
  const targets = []
  for (const shape of shapes) {
    const part = shape.getAttribute(DOOP_ATTR.part)
    if (!part || !template.hasLocalPart(part)) return null
    const path = elementIdSelector(instanceId) + ` [${DOOP_ATTR.part}="${CSS.escape(part)}"]`
    if (doc.querySelector(path) !== shape || isLayerLocked(frame, path)) return null
    const child = componentContextOf(frame.html, path, defs)
    if (child?.kind !== 'instance' || child.instanceId !== instanceId || child.slot) return null
    targets.push({ selector: path, part, localPart: child.localPart })
  }
  return targets
}

/** Resolve the entire selection against one document. Keep this snapshot
 * through pointer movement, focus changes, re-renders and network delays. */
export function partSelection(frame: Frame, selectors: string[]) {
  const state = useStore.getState()
  const writer = state.canvas?.propertyWriter
  const defs = state.canvas?.components
  if (!writer || !defs || !canEditOpenCanvas(state) || !selectors.length || selectors.length > MAX_PROPERTY_CHANGES)
    return
  const parts = []
  let fillFields = 0
  let strokeFields = 0
  const seen = new Set<string>()
  for (const selector of selectors) {
    if (isLayerLocked(frame, selector)) return
    const context = componentContextOf(frame.html, selector, defs)
    if (context?.kind !== 'instance' || !context.part || context.slot) return
    const { instanceId, def, part, localPart } = context
    const id = JSON.stringify([instanceId, part])
    if (seen.has(id)) return
    seen.add(id)
    const position = simplePropertyTarget(frame.html, defs, instanceId)
    if (!position) return
    const template = browserPropertyTemplate(def)
    if (!template?.hasLocalPart(part)) return
    const shapes = shapeParts(frame, selector, instanceId, defs, template)
    // A vector fill also sets fill-opacity. Never split one gesture
    // across receipts or leave only the first few shapes recolored.
    const count = shapes === null ? Infinity : shapes.length
    fillFields += count ? count * 2 : 1
    strokeFields += count || 1
    parts.push({
      selector,
      shapes,
      template,
      localPart,
      identity: {
        ...(position.parent && { parent: position.parent }),
        componentId: def.id,
        revision: def.rev,
        instanceId,
        part,
      },
    })
  }
  const paint = { fill: fillFields <= MAX_PROPERTY_CHANGES, stroke: strokeFields <= MAX_PROPERTY_CHANGES }
  return { frame, writer, parts, paint, session: editorSession() }
}

export type PartSelection = NonNullable<ReturnType<typeof partSelection>>

type SelectedPart = PartSelection['parts'][number]

function styleTargets(layer: SelectedPart, name: string, reset: boolean) {
  const own = { selector: layer.selector, part: layer.identity.part, localPart: layer.localPart }
  if (!VECTOR_PAINT.includes(name) || layer.shapes?.length === 0) return [own]
  if (!layer.shapes) return []
  // A previous client may also have written paint on the SVG itself.
  if (reset) return [own, ...layer.shapes].filter((target) => target.localPart?.style?.[name] !== undefined)
  return layer.shapes
}

export function localStyleRows(layer: SelectedPart) {
  const names = new Set(Object.keys(layer.localPart?.style ?? {}))
  for (const shape of layer.shapes ?? [])
    for (const name of Object.keys(shape.localPart?.style ?? {})) if (VECTOR_PAINT.includes(name)) names.add(name)
  return [...names].map((name) => {
    const targets = styleTargets(layer, name, true)
    const values = new Set(targets.map(({ localPart }) => localPart?.style?.[name]))
    return {
      name,
      value: values.size > 1 ? t('inspector.mixed') : ([...values][0] ?? '—'),
      editable:
        targets.length > 0 &&
        targets.length <= MAX_PROPERTY_CHANGES &&
        targets.every(({ part, localPart }) => layer.template.field(part, { style: name }, localPart?.style)),
    }
  })
}

function unavailable() {
  tellEditFailed(t('components.styleUnavailable'))
}

/** Only send specific declarations. A clear removes an authored inline
 * declaration. The explicit Reset control always resumes inheritance. */
export function commitPartStyles(selection: PartSelection, patches: StylePatch[], reset = false) {
  const { frame, writer, parts, session } = selection
  if (session.disposed) return
  if (patches.length !== parts.length) return unavailable()
  const entries = []
  const seen = new Set<string>()
  for (const [index, layer] of parts.entries()) {
    const { template, identity } = layer
    for (const [name, value] of Object.entries(patches[index]!)) {
      if (value === undefined) continue
      const targets = styleTargets(layer, name, reset)
      if (!targets.length) return unavailable()
      for (const { selector, part, localPart } of targets) {
        const field = { style: name }
        const observation = observePartField(template, part, field, localPart)
        const key = partDraftKey(frame.id, identity.instanceId, part, field)
        if (!observation || session.propertyDrafts.getState()[key] || seen.has(key)) return unavailable()
        seen.add(key)
        const fallback = template.field(part, field)?.value ?? null
        const clear = value === null || value === ''
        const next =
          reset || (clear && fallback === null)
            ? { kind: 'inherit' as const }
            : clear
              ? { kind: 'remove' as const }
              : { kind: 'literal' as const, value: String(value) }
        entries.push({
          target: { ...identity, part, field, ...observation },
          next,
          ...(next.kind === 'literal' ? { priority: { selector, fallback } } : {}),
        })
      }
    }
  }
  if (entries.length > MAX_PROPERTY_CHANGES) return unavailable()
  if (entries.length) return savePartStyles(frame, writer, entries)
}

/** Geometry is solved in the live frame. The runtime always cancels
 * its preview and returns the CSS patch for a guarded commit here. */
export async function previewParts(
  selection: PartSelection,
  phase: 'begin' | 'preview' | 'commit' | 'cancel' | 'apply',
  edits?: PickedLayerEdit[],
) {
  const { frame, parts, session } = selection
  if (session.disposed) return null
  const result = await requestFrame(frame.id, 'doop:part-preview', {
    targets: edits ?? parts.map(({ selector }) => ({ selector })),
    phase,
  })
  if (session.disposed) return null
  if (phase === 'commit' || phase === 'apply') {
    if (!result?.patches) {
      unavailable()
      return null
    }
    await commitPartStyles(selection, result.patches)
  }
  return result?.info ?? null
}
