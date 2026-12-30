import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Frame } from '../../../shared/types'
import { useFrameReads } from '../../hooks/use-frame-reads'
import {
  editPickedLayers,
  inspectLayers,
  type InspectedLayer,
  type PanelEditPhase,
  type PickedLayerEdit,
} from '../../lib/frameBridge'
import { useT } from '../../lib/i18n'
import { commitPartStyles, partSelection, previewParts, type PartSelection } from '../../lib/partStyles'
import { savingProperties } from '../../lib/propertyEdits'
import { canEditOpenCanvas, useStore } from '../../lib/store'
import { PropertyReadContext, PropertyScrubContext, StaticField } from '../ui/property-field'
import { DesignTab } from './DesignTab'
import { LocalStyles } from './LocalStyles'
import { ReadingElement } from './ReadingElement'

/** The design tab over several layers at once, or over the parts of component instances (`guarded`), whose edits
 *  go to the instance and not to the frame's HTML. */
export function PickedDesign({ frame, picks, guarded = false }: { frame: Frame; picks: string[]; guarded?: boolean }) {
  const [layers, setLayers] = useState<InspectedLayer[] | null>(null)
  /* a field keeps what was just committed in it through the reads that cannot have it yet */
  const [settled, setSettled] = useState(layers)
  const t = useT()
  const scrubbing = useRef(false)
  const defs = useStore((s) => s.canvas?.components)
  const editableCanvas = useStore(canEditOpenCanvas)
  const selected = useMemo(
    () => (guarded && editableCanvas && defs ? partSelection(frame, picks) : undefined),
    [guarded, editableCanvas, defs, frame, picks],
  )
  const captured = useRef<PartSelection | undefined>(undefined)
  const preview = useRef<PartSelection | undefined>(undefined)
  useEffect(
    () => () => {
      if (preview.current) void previewParts(preview.current, 'cancel')
    },
    [],
  )

  const readLayers = useCallback(() => inspectLayers(frame.id, picks), [frame.id, picks])
  const show = useCallback(
    (next: InspectedLayer[]) => {
      setLayers(next)
      if (!savingProperties(frame.id)) setSettled(next)
    },
    [frame.id],
  )
  useFrameReads(frame.id, readLayers, show)
  function send(edits: PickedLayerEdit[], phase: PanelEditPhase) {
    editPickedLayers(frame.id, edits, phase)
      .then((next) => {
        if (next) show(next)
      })
      .catch(console.error)
  }

  if (guarded && (!selected || (layers && layers.length !== picks.length)))
    return picks.length > 1 ? (
      <p className="p-3 text-caption text-ink-soft">{t('components.selectEditableLayer')}</p>
    ) : null
  if (!layers) return <ReadingElement hasText={false} />
  const primary = layers.at(-1)
  if (!primary) return <StaticField>{t('inspector.noEditableLayers')}</StaticField>
  const editable = layers.map(({ selector }) => ({ selector }))
  function change(edits: PickedLayerEdit[]) {
    if (!guarded) return send(edits, scrubbing.current ? 'preview' : 'apply')
    const snapshot = preview.current ?? captured.current ?? selected
    if (!snapshot) return
    captured.current = undefined
    if (preview.current) void previewParts(snapshot, 'preview', edits)
    else if (edits.some((item) => item.geometry)) void previewParts(snapshot, 'apply', edits)
    else
      void commitPartStyles(
        snapshot,
        edits.map((item) => item.styles ?? {}),
      )
  }
  const capture = () => {
    captured.current = selected
  }
  return (
    <PropertyScrubContext.Provider
      value={{
        onStart: () => {
          if (guarded) {
            preview.current = captured.current ?? selected
            if (preview.current) void previewParts(preview.current, 'begin')
            return
          }
          scrubbing.current = true
          send(editable, 'begin')
        },
        onEnd: (cancel) => {
          if (guarded) {
            const snapshot = preview.current
            preview.current = captured.current = undefined
            if (snapshot) void previewParts(snapshot, cancel ? 'cancel' : 'commit')
            return
          }
          scrubbing.current = false
          send(editable, cancel ? 'cancel' : 'commit')
        },
      }}
    >
      {selected && <LocalStyles selection={selected} />}
      <div className="contents" onFocusCapture={capture} onPointerDownCapture={capture}>
        {layers.length < picks.length && (
          <p className="px-3 py-1.5 text-caption text-ink-faint">
            {t('inspector.editableLayerCount', { editable: layers.length, total: picks.length })}
          </p>
        )}
        <PropertyReadContext.Provider value={settled}>
          <DesignTab
            frame={frame}
            selector={primary.selector}
            info={primary.info}
            layers={layers}
            editablePaint={selected?.paint}
            apply={(styles) =>
              change(
                layers.map(({ selector, info }) => ({
                  selector,
                  styles: typeof styles === 'function' ? styles(info) : styles,
                })),
              )
            }
            editGeometry={(geometry) => change(editable.map(({ selector }) => ({ selector, geometry })))}
          />
        </PropertyReadContext.Provider>
      </div>
    </PropertyScrubContext.Provider>
  )
}
