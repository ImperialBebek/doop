import { memo, useMemo, type CSSProperties } from 'react'
import { DEFAULT_SECTION_PADDING, DEFAULT_SECTION_RADIUS, MAX_SECTION_RADIUS } from '../../shared/sectionGeometry'
import type { CanvasSection } from '../../shared/types'
import { useSectionFields } from '../hooks/use-section-fields'
import { useT } from '../lib/i18n'
import { selectedSection, useSectionDraft } from '../lib/sectionEdits'
import { sectionPaint } from '../lib/sectionPaint'
import { duplicateSections } from '../lib/sectionClipboard'
import { contentsOf, fitSection, focusSection, removeSelectedSections, selectableFrameIds } from '../lib/sections'
import { useStore } from '../lib/store'
import { cn } from '../lib/utils'
import { ALIGNMENTS, sectionLayout } from './sectionLayout'
import { SectionHandoffMark, SectionHandoffPanel } from './SectionHandoff'
import { SectionMarker, SectionName } from './SectionName'
import { Button } from './ui/button'
import { IconButton } from './ui/icon-button'
import { ChevronLeftIcon, ChevronRightIcon, RadiusIcon, SquareDashedIcon, ZoomInIcon } from './ui/icons'
import { Panel, PanelBody, PanelClose, PanelHeader, type PanelSurface } from './ui/panel'
import { ColorField, NumberField, PropertyRow, PropertyScrubContext, PropertySection } from './ui/property-field'
import { Pressable } from './ui/pressable'
import { Tooltip } from './ui/tooltip'

const BOX_FIELDS = [
  ['x', 'inspector.xPosition', 'X'],
  ['y', 'inspector.yPosition', 'Y'],
  ['width', 'inspector.width', 'W'],
  ['height', 'inspector.height', 'H'],
] as const

type PanelProps = { surface: PanelSurface; style?: CSSProperties; readOnly: boolean }

export function SectionPanel(props: PanelProps) {
  const section = useStore(selectedSection)
  const pageId = useStore((s) => s.activePageId)
  const ids = useStore((s) => s.selectedSectionIds)
  if (ids.length > 1) return <SectionGroup {...props} />
  return section && pageId ? (
    <SectionProperties key={JSON.stringify([pageId, section.id])} {...props} section={section} pageId={pageId} />
  ) : null
}

function panelClass(surface: PanelSurface) {
  return cn(
    surface === 'floating' && 'top-2.5 bottom-3.5 w-[244px] transition-[right] duration-150',
    surface === 'docked' && 'w-[244px] border-l',
  )
}

function closeSectionPanel(surface: PanelSurface) {
  const s = useStore.getState()
  if (surface === 'inline') return s.setInspectorOpen(false)
  s.setPagePanelOpen(false)
  s.closeProperties()
}

const SectionRow = memo(function SectionRow({ section, pageId }: { section: CanvasSection; pageId?: string }) {
  return (
    <Pressable
      title={section.name}
      className="flex h-7 items-center gap-1.5 rounded-row px-1 text-label text-ink hover:bg-sub phone:h-10"
      onClick={() => (pageId ? focusSection(pageId, section.id) : useStore.getState().selectSection(section.id))}
    >
      <SectionMarker section={section} />
      <span className="min-w-0 flex-1 truncate">{section.name}</span>
      <SectionHandoffMark sectionId={section.id} pageId={pageId} />
      <ChevronRightIcon size="rail" className="shrink-0 text-ink-faint" />
    </Pressable>
  )
})

function SectionGroup({ surface, style, readOnly }: PanelProps) {
  const t = useT()
  const ids = useStore((s) => s.selectedSectionIds)
  const page = useStore((s) => s.canvas?.pages?.find((p) => p.id === s.activePageId))
  const sections = page?.sections?.filter((s) => ids.includes(s.id)) ?? []
  return (
    <Panel aria-label={t('stage.sectionProperties')} surface={surface} style={style} className={panelClass(surface)}>
      <PanelHeader>
        <span className="flex-1 text-body font-medium">{t('stage.sectionCount', { count: sections.length })}</span>
        <PanelClose onClick={() => closeSectionPanel(surface)} />
      </PanelHeader>
      <PanelBody>
        <div className="flex flex-col gap-1 px-3 py-2.5">
          {sections.map((section) => (
            <SectionRow key={section.id} section={section} />
          ))}
        </div>
        {!readOnly && (
          <div className="flex flex-col gap-2 border-t border-line-soft px-3 py-2.5">
            <Button block size="sm" onClick={() => duplicateSections()}>
              {t('actions.duplicate')}
            </Button>
            <Button block size="sm" onClick={removeSelectedSections}>
              {t('stage.sectionRemoveMany')}
            </Button>
          </div>
        )}
      </PanelBody>
    </Panel>
  )
}

function SectionProperties({
  section,
  pageId,
  surface,
  style,
  readOnly,
}: PanelProps & { section: CanvasSection; pageId: string }) {
  const t = useT()
  const draft = useSectionDraft()
  const shown = draft?.sections.get(section.id) ?? section
  const canvas = useStore((s) => draft?.original ?? s.canvas)
  const contents = useMemo(() => contentsOf(section, canvas, pageId), [section, canvas, pageId])
  const { scrub, number, color, paddingRevision } = useSectionFields(section, pageId, contents)
  const ids = selectableFrameIds(contents)
  const { parent, children } = contents
  const { canAlign, canWrap, align } = sectionLayout(contents)
  return (
    <Panel aria-label={t('stage.sectionProperties')} surface={surface} style={style} className={panelClass(surface)}>
      <PanelHeader className="gap-1 pl-2.5">
        <SectionMarker section={shown} />
        {readOnly ? (
          <span className="min-w-0 flex-1 truncate text-body font-medium">{section.name}</span>
        ) : (
          <SectionName section={section} />
        )}
        <Tooltip label={t('stage.sectionZoom')}>
          <IconButton size="sm" aria-label={t('stage.sectionZoom')} onClick={() => focusSection(pageId, section.id)}>
            <ZoomInIcon size="rail" />
          </IconButton>
        </Tooltip>
        <PanelClose onClick={() => closeSectionPanel(surface)} />
      </PanelHeader>
      <PanelBody
        onKeyDown={(e) => {
          if (e.target instanceof HTMLInputElement) e.stopPropagation()
        }}
      >
        {parent && (
          <div className="border-b border-line-soft px-2 py-1">
            <Pressable
              className="flex h-7 items-center gap-1 rounded-row px-1 text-label text-ink-soft hover:bg-sub hover:text-ink phone:h-10"
              title={t('stage.sectionSelectParent')}
              onClick={() => focusSection(pageId, parent.id)}
            >
              <ChevronLeftIcon size="rail" className="shrink-0" />
              <span className="truncate">{t('stage.sectionInside', { name: parent.name })}</span>
              <SectionHandoffMark sectionId={parent.id} />
            </Pressable>
          </div>
        )}
        <SectionHandoffPanel pageId={pageId} section={section} canvas={canvas} readOnly={readOnly} />
        {!readOnly && (
          <PropertyScrubContext.Provider value={scrub}>
            <PropertySection title={t('inspector.sectionPosition')}>
              <div className="grid grid-cols-2 gap-1.5">
                {BOX_FIELDS.map(([key, label, prefix]) => (
                  <NumberField
                    key={key}
                    label={t(label)}
                    prefix={prefix}
                    unit="px"
                    min={key === 'x' || key === 'y' ? -1_000_000 : 1}
                    max={1_000_000}
                    value={shown[key]}
                    className="phone:h-10"
                    onCommit={number(key)}
                  />
                ))}
              </div>
            </PropertySection>
            <PropertySection title={t('stage.alignContents')}>
              <div className="flex items-center justify-between">
                {ALIGNMENTS.map(([direction, label, Icon]) => (
                  <Tooltip key={direction} label={t(label)}>
                    <IconButton
                      aria-label={t(label)}
                      className="phone:size-10"
                      disabled={!canAlign}
                      onClick={() => align(direction)}
                    >
                      <Icon />
                    </IconButton>
                  </Tooltip>
                ))}
              </div>
              <PropertyRow label={t('inspector.padding')}>
                <NumberField
                  key={paddingRevision}
                  label={t('inspector.padding')}
                  unit="px"
                  className="phone:h-10"
                  max={10_000}
                  value={shown.padding ?? DEFAULT_SECTION_PADDING}
                  onCommit={number('padding')}
                />
              </PropertyRow>
              <Button
                size="sm"
                block
                className="mt-2 phone:h-10"
                disabled={!canWrap}
                onClick={() => fitSection(section)}
              >
                <SquareDashedIcon size="rail" />
                {t('stage.wrapContents')}
              </Button>
            </PropertySection>
            <PropertySection title={t('inspector.pageBackground')}>
              <div className="grid grid-cols-[1fr_68px] gap-1.5">
                <ColorField
                  label={t('inspector.fillColor')}
                  placeholder={t('inspector.sizeAuto')}
                  className="phone:h-10"
                  {...color('color')}
                />
                <NumberField
                  label={t('inspector.fillOpacity')}
                  value={sectionPaint(shown, canvas?.tokens).fillOpacity}
                  unit="%"
                  max={100}
                  slider={[0, 100]}
                  className="phone:h-10"
                  onCommit={number('fillOpacity')}
                />
              </div>
            </PropertySection>
            <PropertySection title={t('inspector.sectionStroke')}>
              <div className="grid grid-cols-[1fr_68px] gap-1.5">
                <ColorField
                  label={t('inspector.borderColor')}
                  placeholder={t('inspector.sizeAuto')}
                  className="phone:h-10"
                  {...color('stroke')}
                />
                <NumberField
                  label={t('inspector.borderWidth')}
                  value={shown.strokeWidth ?? 1}
                  unit="px"
                  max={20}
                  className="phone:h-10"
                  onCommit={number('strokeWidth')}
                />
              </div>
            </PropertySection>
            <PropertySection title={t('inspector.cornerRadius')}>
              <NumberField
                label={t('inspector.cornerRadius')}
                prefix={<RadiusIcon size="rail" />}
                value={shown.borderRadius ?? DEFAULT_SECTION_RADIUS}
                unit="px"
                slider={[0, 100]}
                max={MAX_SECTION_RADIUS}
                className="phone:h-10"
                onCommit={number('borderRadius')}
              />
            </PropertySection>
          </PropertyScrubContext.Provider>
        )}
        {children.length > 0 && (
          <PropertySection title={t('stage.nestedSections')}>
            <div className="-mx-1 max-h-36 overflow-y-auto">
              {children.map((child) => (
                <SectionRow key={child.id} section={child} pageId={pageId} />
              ))}
            </div>
          </PropertySection>
        )}
        <div className="px-3 py-2.5">
          <Button
            block
            size="sm"
            className="phone:h-10"
            disabled={!ids.length}
            onClick={() => useStore.getState().selectMany(ids)}
          >
            {t('stage.sectionSelect')} <span className="text-ink-faint">({ids.length})</span>
          </Button>
        </div>
      </PanelBody>
    </Panel>
  )
}
