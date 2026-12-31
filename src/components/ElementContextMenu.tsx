import { useState } from 'react'
import type { Frame } from '../../shared/types'
import { copyElementLink } from '../lib/elementLink'
import { copyElementPng, type ElementTarget } from '../lib/frameExport'
import { useExportSettings } from '../lib/exportSettings'
import { writePickedClipboard, hasElementClip, pasteFrameClip, pasteLayer } from '../lib/elementClipboard'
import { writeCanvasClipboard } from '../lib/canvasClipboard'
import { copyFrames, hasFrameClip } from '../lib/frameClipboard'
import {
  cutFrames,
  deleteLayers,
  linkedLayers,
  setFramesHidden,
  setFramesLocked,
  setLayerHidden,
  setLayerLocked,
  standaloneSelector,
} from '../lib/layerEdits'
import { elementExportTarget, elementHtml, isElementHidden, isElementLocked, sameDocument } from '../lib/layers'
import { MOD_KEY } from '../lib/keys'
import { canEditOpenCanvas, pickedSelectors, useStore } from '../lib/store'
import { tellEditFailed } from '../lib/tellEditFailed'
import { useT } from '../lib/i18n'
import { saveInstanceChange } from '../lib/propertyEdits'
import {
  changeInstance,
  componentContextOf,
  goToMain,
  instanceResetTarget,
  isOuterInstance,
  restoreDeletedComponent,
} from '../lib/components'
import { isDeleted } from '../../shared/components'
import {
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
} from './ui/context-menu'
import { ActionHint, ActionMenuItem, MoveToPageMenu } from './ActionMenuItem'
import { MenuHint } from './ui/menu'
import { trackPngCopy } from '../lib/exportEvents'
import { FrameExportModal } from './FrameExportModal'
import { clientIntegrations } from '../integrations'

/** What the live document said about a right-clicked element; a Layers row
 *  has none, its selector comes from the saved HTML itself. */
interface LiveHit {
  snippet: string
  elementId?: string
}

/** Shared by a layer row and the element under a canvas right-click. */
type ElementMenuProps = { frame: Frame; selector: string | null; hit?: LiveHit }

/** The items also ask for the export dialog, which outlives the menu. */
type ElementItemsProps = ElementMenuProps & { onExport: (target: ElementTarget) => void }

export function ElementContextMenu({ frame, selector, hit }: ElementMenuProps) {
  const [exporting, setExporting] = useState<ElementTarget | null>(null)
  return (
    <>
      <ContextMenuContent
        onCloseAutoFocus={(event) => {
          // The export dialog owns focus once the menu closes.
          if (exporting) event.preventDefault()
        }}
      >
        <ElementMenuItems frame={frame} selector={selector} hit={hit} onExport={setExporting} />
        {clientIntegrations.map(({ id, FrameMenuItem }) => FrameMenuItem && <FrameMenuItem key={id} frame={frame} />)}
      </ContextMenuContent>
      {exporting && <FrameExportModal frame={frame} element={exporting} onClose={() => setExporting(null)} />}
    </>
  )
}

/** Copy the elements, then remove them once the clipboard took the copy. The
 *  menu writes the clipboard asynchronously; a selector is a position in the
 *  frame's HTML, so if the frame changed meanwhile the element stays, rather
 *  than deleting whatever now sits at that position. */
function cutLayers(frame: Frame, selectors: string[]) {
  writePickedClipboard(frame, selectors, undefined, () => {
    const live = useStore.getState().canvas?.frames.find((f) => f.id === frame.id)
    if (live?.html === frame.html) deleteLayers(live, selectors)
  })
}

/** Radix mounts these children only while the menu is open. Closed layer
 *  rows must not parse their frame HTML just to render a dormant menu.
 *
 *  The order follows Figma's and Paper's layer menus: selection, clipboard,
 *  structure, stacking, transform, visibility. Commands that act on the
 *  selection are registry rows (`ActionMenuItem`); the right-click picked the
 *  layer first, or kept the multi-pick it landed in. */
function ElementMenuItems({ frame: shown, selector, hit, onExport }: ElementItemsProps) {
  /* the live frame: a Layers row hands over the copy it last drew, which a
     move leaves behind (Copy as PNG and the shape's delete read its box) */
  const frame = useStore((s) => s.canvas?.frames.find((f) => f.id === shown.id)) ?? shown
  const hidden = selector ? isElementHidden(frame.html, selector) : null
  const exists = hidden !== null
  const locked = !!frame.locked || (selector ? isElementLocked(frame.html, selector) : false)
  /* the layer was named by its place in the frame as the menu opened */
  const [opened] = useState(frame.html)
  const t = useT()
  const state = useStore.getState()
  const component = selector ? componentContextOf(frame.html, selector, state.canvas?.components ?? []) : null
  function changeWholeInstance(action: 'reset' | 'detach') {
    if (component?.kind !== 'instance') return
    const { instanceId, def } = component
    const writer = state.canvas?.propertyWriter
    const defs = state.canvas?.components ?? []
    if (writer && !isDeleted(def)) {
      const identity = { instanceId, componentId: def.id, revision: def.rev }
      if (action === 'reset' && !def.slots.length) {
        const target = instanceResetTarget(frame.html, defs, instanceId)
        if (target) return saveInstanceChange(frame, writer, { ...identity, ...target })
      } else if (isOuterInstance(frame.html, def, instanceId)) {
        return saveInstanceChange(frame, writer, {
          ...identity,
          type: action === 'reset' ? 'reset-component-slot-owner' : 'detach-component-instance',
        })
      }
      // A live placement with an ambiguous path cannot safely fall back
      // to an unconditional instance write.
      return tellEditFailed(t('components.changeFailed'), { frameId: frame.id })
    }
    return changeInstance(frame, action === 'reset' ? { instanceId, reset: true } : { instanceId, detach: true })
  }
  const { scale } = useExportSettings()
  const frameClip = hasFrameClip()
  const readOnly = useStore((s) => !canEditOpenCanvas(s))
  /* the multi-pick the right-click landed in, else the clicked layer alone */
  const picked = state.selectedElement?.frameId === frame.id ? pickedSelectors(state) : []
  const selectors = selector && picked.includes(selector) ? picked : selector ? [selector] : []
  const internal = linkedLayers(frame, selectors) === 'internal'
  /* the Hide / Lock labels say what the toggle does to the whole pick; one
     layer reuses what was read above, so a menu parses its frame no more */
  const others = selectors.filter((s) => s !== selector)
  const allPickedHidden = !!hidden && others.every((s) => isElementHidden(frame.html, s))
  const ownLock = selector ? isElementLocked(frame.html, selector, true) : false
  const allPickedLocked = ownLock && others.every((s) => isElementLocked(frame.html, s, true))
  /* a standalone shape is its frame: it moves between pages, stacks on the
     page and is selected with the other shapes the selection holds, so with
     others selected the clipboard takes them all, as ⌘C and ⌘X do */
  const standalone = !!selector && standaloneSelector(frame) === selector
  const group = state.selectedIds.includes(frame.id) ? state.selectedIds : [frame.id]
  const shapeFrames = standalone ? (state.canvas?.frames.filter((f) => group.includes(f.id)) ?? [frame]) : []
  const asFrames = shapeFrames.length > 1
  if (!sameDocument(opened, frame.html)) return <ContextMenuItem disabled>{t('stage.frameChanged')}</ContextMenuItem>
  return (
    <>
      <ContextMenuItem
        disabled={!exists}
        onSelect={() => {
          if (asFrames) writeCanvasClipboard(() => copyFrames(shapeFrames))
          else if (selectors.length) writePickedClipboard(frame, selectors)
        }}
      >
        {t('common.copy')}
        <MenuHint>{MOD_KEY}C</MenuHint>
      </ContextMenuItem>
      {!readOnly && !internal && (
        <ContextMenuItem
          disabled={!exists || locked}
          onSelect={() => {
            if (asFrames) cutFrames(shapeFrames)
            else if (selectors.length) cutLayers(frame, selectors)
          }}
        >
          {t('common.cut')}
          <MenuHint>{MOD_KEY}X</MenuHint>
        </ContextMenuItem>
      )}
      {selector && exists && (
        <ContextMenuSub>
          <ContextMenuSubTrigger>{t('stage.copyPasteAs')}</ContextMenuSubTrigger>
          <ContextMenuSubContent>
            <ContextMenuItem onSelect={() => void copyElementLink(frame, { selector, ...hit })}>
              {t('stage.copyLinkToElement')}
              <ActionHint id="copy-link" />
            </ContextMenuItem>
            <ContextMenuItem
              onSelect={() => {
                const html = elementHtml(frame.html, selector)
                if (html) navigator.clipboard.writeText(html).catch(console.error)
              }}
            >
              {t('stage.copyHtml')}
            </ContextMenuItem>
            <ContextMenuItem onSelect={() => navigator.clipboard.writeText(selector).catch(console.error)}>
              {t('stage.copySelector')}
            </ContextMenuItem>
            <ContextMenuItem
              onSelect={() => {
                trackPngCopy('element', 'element_menu')
                void copyElementPng(frame, elementExportTarget(frame, selector), scale)
              }}
            >
              {t('stage.copyAsPng')}
              <ActionHint id="copy-as-png" />
            </ContextMenuItem>
            <ContextMenuSeparator />
            <ActionMenuItem id="copy-properties" />
            {!internal && <ActionMenuItem id="paste-properties" disabled={locked} />}
          </ContextMenuSubContent>
        </ContextMenuSub>
      )}
      {!readOnly && !internal && (
        <>
          <ContextMenuItem
            disabled={frameClip ? false : locked || !hasElementClip() || (!!selector && !exists)}
            onSelect={() => {
              if (frameClip) pasteFrameClip(frame.canvasId, frame)
              else pasteLayer(frame, selector)
            }}
          >
            {t('stage.paste')}
            <MenuHint>{MOD_KEY}V</MenuHint>
          </ContextMenuItem>
          {selector && exists && (
            <>
              <ActionMenuItem id="paste-replace" disabled={locked} />
              <ActionMenuItem id="duplicate" disabled={locked} />
            </>
          )}
        </>
      )}
      {selector && exists && !readOnly && (
        <>
          <ContextMenuSeparator />
          {!internal && (
            <>
              <ActionMenuItem id="group" disabled={locked} />
              <ActionMenuItem id="ungroup" disabled={locked} />
              {!standalone && <ActionMenuItem id="auto-layout" disabled={locked} />}
              {!component && !standalone && (
                <ActionMenuItem id="create-component" label={t('components.create')} disabled={locked} />
              )}
            </>
          )}
          {internal && allPickedLocked && (
            <ActionMenuItem id="toggle-locked" label={t('stage.unlock')} disabled={!!frame.locked} />
          )}
          {component && !isDeleted(component.def) && (
            <ContextMenuItem onSelect={() => goToMain(component.def)}>
              {t('components.goToMainComponent')}
            </ContextMenuItem>
          )}
          {component && isDeleted(component.def) && (
            <ContextMenuItem onSelect={() => void restoreDeletedComponent(component.def)}>
              {t('components.restoreComponent')}
            </ContextMenuItem>
          )}
          {component?.kind === 'instance' && (
            <>
              <ContextMenuItem
                disabled={locked || isDeleted(component.def)}
                onSelect={() => void changeWholeInstance('reset')}
              >
                {t('components.resetOverrides')}
              </ContextMenuItem>
              <ContextMenuItem disabled={locked} onSelect={() => void changeWholeInstance('detach')}>
                {t('components.detachInstance')}
              </ContextMenuItem>
            </>
          )}
          <ContextMenuSeparator />
          {!internal && (
            <>
              {standalone && <MoveToPageMenu frames={shapeFrames} />}
              <ActionMenuItem id="bring-to-front" disabled={locked} />
              <ActionMenuItem id="bring-forward" disabled={locked} />
              <ActionMenuItem id="send-backward" disabled={locked} />
              <ActionMenuItem id="send-to-back" disabled={locked} />
              <ContextMenuSeparator />
              <ActionMenuItem id="flip-horizontal" disabled={locked} />
              <ActionMenuItem id="flip-vertical" disabled={locked} />
              <ContextMenuSeparator />
              {standalone ? (
                <ShapeVisibilityItems frames={shapeFrames} />
              ) : (
                <>
                  {/* the label says what the toggle does to the whole pick: it
                  shows (unlocks) only once every picked layer is hidden (locked) */}
                  <ActionMenuItem
                    id="toggle-hidden"
                    label={allPickedHidden ? t('stage.show') : t('stage.hide')}
                    disabled={!!frame.locked}
                  />
                  <ActionMenuItem
                    id="toggle-locked"
                    label={allPickedLocked ? t('stage.unlock') : t('stage.lock')}
                    disabled={!!frame.locked}
                  />
                </>
              )}
            </>
          )}
        </>
      )}
      {selector && exists && (
        <>
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={() => onExport(elementExportTarget(frame, selector))}>
            {t('stage.exportEllipsis')}
          </ContextMenuItem>
        </>
      )}
      {selector && exists && !readOnly && !internal && (
        <>
          <ContextMenuSeparator />
          <ActionMenuItem id="delete" label={t('stage.deleteElement')} tone="danger" disabled={locked} />
        </>
      )}
      {/* an element a script made is not in the saved HTML, but one wearing
          an id in the live document can still be linked */}
      {selector && !exists && hit?.elementId && (
        <>
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={() => void copyElementLink(frame, { selector, ...hit })}>
            {t('stage.copyLinkToElement')}
          </ContextMenuItem>
        </>
      )}
    </>
  )
}

/** Hide and Lock for shapes on the canvas, as their Layers rows' eye and lock
 *  work: a shape is hidden (locked) by its frame or its own attribute, the
 *  menu shows (unlocks) once every shape is, clearing both, and otherwise
 *  hides (locks) the frames. A locked shape can be unlocked from here. */
function ShapeVisibilityItems({ frames }: { frames: Frame[] }) {
  const t = useT()
  const own = (frame: Frame, read: (html: string, selector: string) => boolean | null) => {
    const selector = standaloneSelector(frame)
    return !!selector && !!read(frame.html, selector)
  }
  const ownHidden = (f: Frame) => own(f, isElementHidden)
  const ownLocked = (f: Frame) => own(f, (html, s) => isElementLocked(html, s, true))
  const allHidden = frames.every((f) => f.hidden || ownHidden(f))
  const allLocked = frames.every((f) => f.locked || ownLocked(f))
  return (
    <>
      <ContextMenuItem
        disabled={frames.some((f) => f.locked)}
        onSelect={() => {
          if (!allHidden) return setFramesHidden(frames, true)
          for (const f of frames) {
            const selector = standaloneSelector(f)
            if (selector && ownHidden(f)) setLayerHidden(f, selector, false)
          }
          setFramesHidden(
            frames.filter((f) => f.hidden),
            false,
          )
        }}
      >
        {allHidden ? t('stage.show') : t('stage.hide')}
        <ActionHint id="toggle-hidden" />
      </ContextMenuItem>
      <ContextMenuItem
        onSelect={() => {
          if (!allLocked) return setFramesLocked(frames, true)
          for (const f of frames) {
            const selector = standaloneSelector(f)
            if (selector && ownLocked(f)) setLayerLocked(f, selector, false)
          }
          setFramesLocked(
            frames.filter((f) => f.locked),
            false,
          )
        }}
      >
        {allLocked ? t('stage.unlock') : t('stage.lock')}
        <ActionHint id="toggle-locked" />
      </ContextMenuItem>
    </>
  )
}
