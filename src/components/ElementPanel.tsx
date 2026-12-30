import { useCallback, useEffect, useMemo, useState, type CSSProperties } from 'react'
import { lastStep } from '../../shared/elementPath'
import type { Frame } from '../../shared/types'
import { useFrameReads } from '../hooks/use-frame-reads'
import { componentContextOf } from '../lib/components'
import {
  editElementGeometry,
  inspectElement,
  styleElement,
  styleGesture,
  type ElementInfo,
  type GeometryEdit,
} from '../lib/frameBridge'
import { useT } from '../lib/i18n'
import { ancestorsOf, findLayer, layerName, layerTreeOf, readDocument } from '../lib/layers'
import { pickedSelectors, useStore } from '../lib/store'
import { cn } from '../lib/utils'
import { ComponentSection } from './ComponentSection'
import type { LayerStyles } from './element/designSection'
import { DesignTab } from './element/DesignTab'
import { HtmlTab } from './element/HtmlTab'
import { PickedDesign } from './element/PickedDesign'
import { ReadingElement } from './element/ReadingElement'
import { InteractionsPanel } from './InteractionsPanel'
import { LayerExportSection } from './LayerExportSection'
import { LayerKindIcon } from './LayerKindIcon'
import { Button } from './ui/button'
import { ArrowUpIcon } from './ui/icons'
import {
  Panel,
  PanelBody,
  PanelClose,
  PanelHeader,
  PanelTab,
  PanelTabPanel,
  PanelTabs,
  PanelTabsRoot,
  type PanelSurface,
} from './ui/panel'
import { PropertyReadContext, PropertyScrubContext } from './ui/property-field'
import { Tooltip } from './ui/tooltip'

const TAB_KEY = 'doop:element-panel-tab'
const STALE_GRACE_MS = 400

type Tab = 'design' | 'html'

function readTab(): Tab {
  try {
    return localStorage.getItem(TAB_KEY) === 'html' ? 'html' : 'design'
  } catch {
    return 'design'
  }
}

export function ElementPanel({
  frame,
  selector,
  surface = 'floating',
  className,
  style,
}: {
  frame: Frame
  selector: string
  surface?: Exclude<PanelSurface, 'inline'>
  className?: string
  /** carries `right`, so it opens beside the Agents panel at the edge */
  style?: CSSProperties
}) {
  /* the tab sticks across elements and visits: walking the tree in HTML
     view must not snap back to Design on every row */
  const t = useT()
  const [tab, setTab] = useState<Tab>(readTab)
  const picks = useStore((s) => {
    if (s.selectedElement?.frameId !== frame.id || s.selectedElement.selector !== selector) return null
    const selectors = pickedSelectors(s)
    return selectors.length > 1 ? selectors : null
  })
  const multiple = picks !== null
  const designPicks = useMemo(() => picks ?? [selector], [picks, selector])
  const defs = useStore((s) => s.canvas?.components)
  const writer = useStore((s) => s.canvas?.propertyWriter)
  const component = useMemo(() => componentContextOf(frame.html, selector, defs ?? []), [frame.html, selector, defs])
  // Never apply a whole-selection style change to just the unlinked subset.
  const linked = useMemo(
    () =>
      !!writer &&
      (component?.kind === 'instance' ||
        !!picks?.some((pick) => componentContextOf(frame.html, pick, defs ?? [])?.kind === 'instance')),
    [writer, component, frame.html, picks, defs],
  )
  const prototypeMode = useStore((s) => s.prototypeMode)
  /* Disable stale values during a selection change so they cannot be applied to the new element. */
  const [read, setRead] = useState<{ frameId: string; selector: string; info: ElementInfo } | null>(null)
  const info = read?.frameId === frame.id && read.selector === selector ? read.info : null
  const [slowFor, setSlowFor] = useState<string | null>(null)
  const target = `${frame.id}:${selector}`
  /* the grace belongs to one visit: once the read lands, a later return to
     this layer gets its grace again */
  if (info && slowFor !== null) setSlowFor(null)
  const standIn = !info && read && slowFor !== target ? read : null
  useEffect(() => {
    if (info || multiple || linked) return
    const timer = window.setTimeout(() => setSlowFor(target), STALE_GRACE_MS)
    return () => window.clearTimeout(timer)
  }, [info, target, multiple, linked])

  const tree = layerTreeOf(frame)
  const node = useMemo(() => findLayer(tree, selector), [tree, selector])
  const parentNode = useMemo(() => ancestorsOf(tree, selector)?.at(-1) ?? null, [tree, selector])
  const hasText = useMemo(() => {
    if (info) return info.hasText
    try {
      const element = readDocument(frame.html).querySelector(selector)
      return Array.from(element?.childNodes ?? []).some(
        (child) => child.nodeType === Node.TEXT_NODE && /\S/.test(child.textContent ?? ''),
      )
    } catch {
      return false
    }
  }, [frame.html, selector, info])

  const readElement = useCallback(async () => {
    const next = await inspectElement(frame.id, selector)
    return next && { frameId: frame.id, selector, info: next }
  }, [frame.id, selector])
  useFrameReads(frame.id, multiple || linked ? null : readElement, setRead)

  function updateRead(request: Promise<ElementInfo | null>) {
    request
      .then((next) => {
        if (next)
          setRead((r) =>
            r && (r.frameId !== frame.id || r.selector !== selector) ? r : { frameId: frame.id, selector, info: next },
          )
      })
      .catch(console.error)
  }

  function apply(styles: LayerStyles) {
    if (info) updateRead(styleElement(frame.id, selector, typeof styles === 'function' ? styles(info) : styles))
  }

  function editGeometry(edit: GeometryEdit) {
    if (info) updateRead(editElementGeometry(frame.id, selector, edit))
  }

  function scrub(phase: 'begin' | 'commit' | 'cancel') {
    updateRead(styleGesture(frame.id, selector, phase))
  }

  function selectTab(next: Tab) {
    setTab(next)
    try {
      localStorage.setItem(TAB_KEY, next)
    } catch {
      /* private mode: the choice just doesn't stick */
    }
  }

  /* Closing the panel leaves the element selected. */
  function close() {
    useStore.getState().closeProperties()
  }

  const name = node ? layerName(node) : lastStep(selector)
  const parentLabel = parentNode ? `${parentNode.tag}${parentNode.detail}` : 'body'

  return (
    <Panel
      surface={surface}
      className={cn(
        'w-[244px]',
        surface === 'floating' ? 'top-2.5 max-h-[calc(100%-24px)] transition-[right] duration-150' : 'border-l',
        className,
      )}
      style={style}
    >
      <PanelTabsRoot
        value={prototypeMode ? 'prototype' : tab}
        onValueChange={(v) => {
          /* the Prototype tab is Prototype mode: picking it (or the tool
             rail's mode switch) turns the canvas connectors on as well */
          useStore.getState().setPrototypeMode(v === 'prototype')
          if (v !== 'prototype') selectTab(v === 'html' ? 'html' : 'design')
        }}
      >
        <PanelHeader className="pl-2">
          <PanelTabs>
            <PanelTab value="design">{t('inspector.tabDesign')}</PanelTab>
            <PanelTab value="html">{t('inspector.tabHtml')}</PanelTab>
            <PanelTab value="prototype">{t('inspector.tabPrototype')}</PanelTab>
          </PanelTabs>
          <PanelClose onClick={close} />
        </PanelHeader>
        <div className="flex flex-none items-center gap-[7px] border-b border-line-soft px-3 py-2.5">
          <span className="grid size-5 flex-none place-items-center text-ink-faint">
            <LayerKindIcon kind={node?.kind ?? 'box'} />
          </span>
          <span className="min-w-0 flex-1 truncate text-body font-medium text-ink">
            {multiple && tab === 'design' && !prototypeMode
              ? t('inspector.selectedLayerCount', { count: picks.length })
              : name}
            {(!multiple || tab !== 'design' || prototypeMode) && (
              <small className="ml-[5px] text-caption font-normal text-ink-faint">
                {t('inspector.inParent', { parent: parentLabel })}
              </small>
            )}
          </span>
          {parentNode && (
            <Tooltip label={t('inspector.selectParent')} side="bottom" align="end">
              <Button
                variant="bare"
                size="icon-sm"
                className="size-[22px] text-ink-faint hover:bg-paper-deep hover:text-ink"
                aria-label={t('inspector.selectParent')}
                onClick={() =>
                  useStore.getState().setSelectedElement({ frameId: frame.id, selector: parentNode.selector })
                }
              >
                <ArrowUpIcon className="size-3.5" />
              </Button>
            </Tooltip>
          )}
        </div>
        <PanelTabPanel value="design">
          <PanelBody>
            {!multiple && <ComponentSection frame={frame} context={component} />}
            {linked ? (
              <PickedDesign
                key={JSON.stringify([frame.id, picks ?? selector])}
                frame={frame}
                picks={designPicks}
                guarded
              />
            ) : multiple ? (
              <PickedDesign key={JSON.stringify([frame.id, picks])} frame={frame} picks={picks} />
            ) : info ? (
              <PropertyScrubContext.Provider
                value={{ onStart: () => scrub('begin'), onEnd: (cancel) => scrub(cancel ? 'cancel' : 'commit') }}
              >
                <PropertyReadContext.Provider value={info}>
                  <DesignTab
                    key={`${frame.id}:${selector}`}
                    frame={frame}
                    selector={selector}
                    info={info}
                    apply={apply}
                    editGeometry={editGeometry}
                  />
                </PropertyReadContext.Provider>
              </PropertyScrubContext.Provider>
            ) : standIn ? (
              <div aria-busy="true" inert>
                <DesignTab
                  key={`${standIn.frameId}:${standIn.selector}`}
                  frame={frame}
                  selector={standIn.selector}
                  info={standIn.info}
                  apply={() => {}}
                  editGeometry={() => {}}
                />
              </div>
            ) : (
              <ReadingElement hasText={hasText} />
            )}
            {!multiple && <LayerExportSection frame={frame} target={{ selector, name: name ?? 'element' }} />}
          </PanelBody>
        </PanelTabPanel>
        <PanelTabPanel value="html">
          <HtmlTab
            key={`${frame.id}:${selector}`}
            frame={frame}
            selector={selector}
            readOnly={!!writer && component?.kind === 'instance'}
          />
        </PanelTabPanel>
        <PanelTabPanel value="prototype">
          <PanelBody>
            <InteractionsPanel frame={frame} selector={selector} />
          </PanelBody>
        </PanelTabPanel>
      </PanelTabsRoot>
    </Panel>
  )
}
