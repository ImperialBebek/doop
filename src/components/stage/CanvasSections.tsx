import { memo, useContext, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { backgroundTone } from '../../../shared/pageBackground'
import { DEFAULT_SECTION_RADIUS, sectionParent } from '../../../shared/sectionGeometry'
import type { CanvasSection, Frame } from '../../../shared/types'
import { SectionHandoffMark } from '../SectionHandoff'
import { SectionName, useSectionMenuRename } from '../SectionName'
import { editorSession } from '../../lib/editorSession'
import { useT } from '../../lib/i18n'
import { isControlTarget } from '../../lib/keys'
import { screenPx } from '../../lib/layoutZoom'
import { SectionActions } from '../SectionActions'
import { pageSections, useSectionDraft } from '../../lib/sectionEdits'
import { sectionPaint } from '../../lib/sectionPaint'
import { removeSelectedSections, fitSection, nextSectionName } from '../../lib/sections'
import { canEditOpenCanvas, useStore } from '../../lib/store'
import { cn } from '../../lib/utils'
import type { StageInsets, WorldBox } from '../../lib/viewFit'
import { composeFrame } from '../../lib/frameCompose'
import { FrameLabelLayer } from '../FrameLabelLayer'
import { FrameResizeHandles } from '../FrameResizeHandles'
import { ContextMenuContent, useContextMenu } from '../ui/context-menu'
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '../ui/dropdown-menu'
import { IconButton } from '../ui/icon-button'
import { MoreHorizontalIcon, SectionIcon } from '../ui/icons'
import { Pressable } from '../ui/pressable'
import { SectionMembershipPreview } from './SectionMembershipPreview'
import { useSectionDrag } from './useSectionDrag'
import { useSectionTitles } from './useSectionTitles'

const EMPTY_SECTIONS: CanvasSection[] = []

function boxStyle(box: WorldBox) {
  return { left: box.x, top: box.y, width: box.width, height: box.height }
}

const CopyFrame = memo(function CopyFrame({ frame }: { frame: Frame }) {
  return (
    <iframe
      title={frame.name}
      aria-hidden
      tabIndex={-1}
      sandbox=""
      loading="lazy"
      className="pointer-events-none absolute border-0 opacity-80"
      style={{ ...boxStyle(frame), rotate: `${frame.rotation ?? 0}deg` }}
      srcDoc={composeFrame(frame.html)}
    />
  )
})

const SectionTitle = memo(function SectionTitle({
  section,
  selected,
  editable,
  interactive,
  stored,
  receiving,
  primary,
  start,
  nudge,
}: {
  section: CanvasSection
  selected: boolean
  editable: boolean
  interactive: boolean
  stored: CanvasSection
  receiving: boolean
  primary: boolean
  start: ReturnType<typeof useSectionDrag>['start']
  nudge: ReturnType<typeof useSectionDrag>['nudge']
}) {
  const t = useT()
  const [editing, setEditing] = useState(false)
  const controls = useRef<HTMLDivElement>(null)
  const { requestRename, onOpenChange, onCloseAutoFocus } = useSectionMenuRename(() => setEditing(true))
  function afterMenu(event: Event) {
    onCloseAutoFocus(event)
    if (event.defaultPrevented || useStore.getState().selectedSectionId !== section.id) return
    event.preventDefault()
    controls.current?.focus({ preventScroll: true })
  }
  const openMenu = useContextMenu(
    () => (
      <ContextMenuContent
        className="max-h-(--radix-context-menu-content-available-height) max-w-[calc(100vw-16px)] overflow-y-auto"
        onCloseAutoFocus={afterMenu}
      >
        <SectionActions section={section} rename={requestRename} context />
      </ContextMenuContent>
    ),
    { onOpenChange },
  )

  if (editing && (!selected || !editable)) setEditing(false)
  useEffect(() => {
    if (!primary || !interactive || editing) return
    function onKey(e: KeyboardEvent) {
      if (
        e.defaultPrevented ||
        (e.key === 'F2' && e.target instanceof Element && e.target.closest('[data-section-link]')) ||
        e.ctrlKey ||
        e.metaKey ||
        e.altKey ||
        (e.target instanceof Element &&
          (e.target.closest('[role=dialog], [role=menu], [role=separator], [data-slot=popover-content]') ||
            (isControlTarget(e.target) &&
              !e.target.closest(
                '[data-section-title][aria-pressed=true], [data-section-link][aria-current=location]',
              ))))
      )
        return
      const s = useStore.getState()
      if (s.selectedSectionId !== stored.id || editorSession().sectionPreview) return
      if (e.key === 'Escape' || (e.key === 'Enter' && e.shiftKey)) {
        const parent = s.selectedSectionIds.length > 1 ? undefined : sectionParent(stored, pageSections(s) ?? [])
        if (parent || e.key === 'Escape') s.selectSection(parent?.id ?? null)
        if (parent) {
          e.preventDefault()
          e.stopImmediatePropagation()
        }
        return
      }
      if (!editable) return
      if ((e.key === 'Delete' || e.key === 'Backspace') && !e.repeat) removeSelectedSections()
      else if (
        s.selectedSectionIds.length === 1 &&
        (e.key === 'F2' || (e.key === 'Enter' && !(e.target instanceof HTMLButtonElement)))
      ) {
        if (controls.current) controls.current.inert = false
        setEditing(true)
      } else if (!nudge(e, stored)) return
      else if (e.target instanceof HTMLButtonElement) controls.current?.focus({ preventScroll: true })
      e.preventDefault()
      e.stopImmediatePropagation()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [stored, primary, interactive, editable, editing, nudge])

  const tokens = useStore((s) => s.canvas?.tokens)
  const { color } = sectionPaint(section, tokens)
  const tone = color && backgroundTone(color)
  return (
    <div
      ref={controls}
      role="group"
      aria-label={section.name}
      tabIndex={-1}
      data-section-controls
      className={cn(
        'absolute top-0 left-0 flex h-7 w-max items-center gap-1 rounded-control bg-surface text-ink shadow-ring outline-none',
        tone === 'light' && 'text-black',
        tone === 'dark' && 'text-white',
        !tone && (selected || receiving) && 'text-brand',
        interactive && 'pointer-events-auto',
        selected && 'z-10 ring-2 ring-brand',
        receiving && 'ring-1 ring-brand',
        color && (selected || receiving) && 'ring-offset-1 ring-offset-surface',
        'hover:z-20 focus-within:z-20',
      )}
      style={{
        backgroundColor: color,
        translate:
          section !== stored
            ? `calc(${section.x - stored.x}px * var(--zoom, 1)) calc(${section.y - stored.y}px * var(--zoom, 1))`
            : undefined,
      }}
      onContextMenu={(e) => {
        if (!interactive || editing) return
        if (!selected) useStore.getState().selectSection(section.id)
        openMenu(e)
      }}
    >
      {editing && editable && selected ? (
        <SectionName section={section} done={() => setEditing(false)} />
      ) : (
        <Pressable
          data-section-title={section.id}
          aria-pressed={selected}
          title={section.name}
          layout="inline"
          className={cn(
            'h-full max-w-72 touch-none gap-1.5 rounded-control px-2.5 text-copy font-medium select-none',
            editable && 'cursor-grab active:cursor-grabbing',
          )}
          onPointerDown={(e) => {
            start(e, section)
            if (e.defaultPrevented) controls.current?.focus({ preventScroll: true })
          }}
          onClick={(e) => {
            if (e.detail) return
            if (e.shiftKey) useStore.getState().toggleSection(section.id)
            else useStore.getState().selectSection(section.id)
            controls.current?.focus({ preventScroll: true })
          }}
          onDoubleClick={() => editable && setEditing(true)}
        >
          <SectionIcon size="rail" className="shrink-0" />
          <span className="truncate">{section.name}</span>
          <SectionHandoffMark sectionId={section.id} onCanvas />
        </Pressable>
      )}
      {selected && !editing && interactive && (
        <DropdownMenu onOpenChange={onOpenChange}>
          <DropdownMenuTrigger asChild>
            <IconButton
              size="sm"
              className="mr-0.5 text-inherit hover:bg-current/10 hover:text-inherit focus-visible:ring-current"
              aria-label={t('stage.sectionOptions')}
            >
              <MoreHorizontalIcon size="rail" />
            </IconButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent width="lg" align="start" onCloseAutoFocus={afterMenu}>
            <SectionActions section={section} rename={requestRename} />
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  )
})

export const CanvasSections = memo(function CanvasSections({
  stage,
  insets,
}: {
  stage: RefObject<HTMLDivElement | null>
  insets: StageInsets
}) {
  const labels = useContext(FrameLabelLayer)
  const tokens = useStore((s) => s.canvas?.tokens)
  const sections = useStore(pageSections) ?? EMPTY_SECTIONS
  const titleLayer = useSectionTitles(sections, labels, insets)
  const backgrounds = useMemo(() => [...sections].sort((a, b) => b.width * b.height - a.width * a.height), [sections])
  const selectedIds = useStore((s) => s.selectedSectionIds)
  const selectedId = selectedIds.at(-1)
  const tool = useStore((s) => s.tool)
  const pan = useStore((s) => s.panMode)
  const editable = useStore(canEditOpenCanvas)
  const draft = useSectionDraft()
  const { drawing, copy, start, nudge } = useSectionDrag(stage)
  const interactive = tool === 'select' && !pan
  const moving = selectedId && draft?.sections.get(selectedId)
  const original = moving && sections.find((s) => s.id === selectedId)
  const resizing = moving && original && (moving.width !== original.width || moving.height !== original.height)
  const translating = moving && original && !resizing && (moving.x !== original.x || moving.y !== original.y)
  const preview = translating || resizing ? draft : null
  const proposed = drawing
    ? [...sections, { ...drawing, name: nextSectionName(sections), id: '' }]
    : preview
      ? sections.map((s) => preview.sections.get(s.id) ?? s)
      : sections
  const receiving = new Set<string>()
  if (drawing) {
    const parent = sectionParent(drawing, sections)
    if (parent) receiving.add(parent.id)
  } else if (translating && preview) {
    for (const id of selectedIds) {
      const item = preview.sections.get(id)
      const parent = item && sectionParent(item, proposed)
      if (parent && !preview.sections.has(parent.id)) receiving.add(parent.id)
    }
  }
  return (
    <>
      {backgrounds.map((stored) => {
        const section = draft?.sections.get(stored.id) ?? stored
        const selected = selectedIds.includes(section.id)
        const radius = section.borderRadius ?? DEFAULT_SECTION_RADIUS
        const paint = sectionPaint(section, tokens)
        const tint = paint.color ?? 'var(--ink)'
        const stroke = paint.stroke ?? `color-mix(in srgb, ${tint} 18%, transparent)`
        return (
          <div
            key={section.id}
            data-section={section.id}
            data-section-drop-target={receiving.has(section.id) ? '' : undefined}
            className="pointer-events-none absolute"
            style={{
              ...boxStyle(section),
              borderRadius: radius,
              backgroundColor: `color-mix(in srgb, ${tint} ${paint.fillOpacity}%, transparent)`,
              boxShadow: `inset 0 0 0 ${screenPx(section.strokeWidth ?? 1)} ${stroke}`,
              outline: selected
                ? `${screenPx(2)} solid var(--brand)`
                : receiving.has(section.id)
                  ? `${screenPx(2)} dashed var(--brand)`
                  : undefined,
            }}
          >
            {interactive && (
              <svg aria-hidden className="absolute inset-0 size-full overflow-visible">
                <rect
                  width="100%"
                  height="100%"
                  rx={Math.min(radius, section.width / 2, section.height / 2)}
                  fill="none"
                  stroke="transparent"
                  strokeWidth={screenPx(8)}
                  pointerEvents="stroke"
                  className={cn('touch-none', editable && 'cursor-grab active:cursor-grabbing')}
                  onPointerDown={(e) => start(e, section)}
                />
              </svg>
            )}
            {selected && selectedIds.length === 1 && editable && interactive && (
              <FrameResizeHandles
                onDoubleClick={() => fitSection(section)}
                onStart={(e, handle) => start(e, section, handle)}
              />
            )}
          </div>
        )
      })}
      {labels &&
        createPortal(
          <div className="pointer-events-none absolute inset-0" role="status">
            <SectionMembershipPreview sections={sections} proposed={proposed} draft={preview} />
          </div>,
          labels,
        )}
      {labels &&
        sections.length > 0 &&
        createPortal(
          <div
            ref={titleLayer}
            className="pointer-events-none absolute inset-0"
            style={{ translate: 'var(--vx, 0px) var(--vy, 0px)' }}
          >
            {sections.map((stored) => (
              <SectionTitle
                key={stored.id}
                stored={stored}
                section={draft?.sections.get(stored.id) ?? stored}
                selected={selectedIds.includes(stored.id)}
                receiving={receiving.has(stored.id)}
                primary={stored.id === selectedId}
                editable={editable}
                interactive={interactive}
                start={start}
                nudge={nudge}
              />
            ))}
          </div>,
          labels,
        )}
      {copy && (
        <div data-section-copy className="pointer-events-none absolute z-[3]" style={{ left: copy.x, top: copy.y }}>
          {copy.sections.map((section) => (
            <div
              key={section.id}
              className="absolute bg-brand/10"
              style={{
                ...boxStyle(section),
                borderRadius: section.borderRadius ?? DEFAULT_SECTION_RADIUS,
                outline: `${screenPx(2)} solid var(--brand)`,
              }}
            >
              <span
                className="absolute bottom-full left-0 mb-1 w-max origin-bottom-left rounded-control bg-brand px-2 py-1 text-label text-white"
                style={{ scale: 'calc(1 / var(--zoom, 1))' }}
              >
                {section.name}
              </span>
            </div>
          ))}
          {copy.frames.map((frame) => !frame.hidden && <CopyFrame key={frame.id} frame={frame} />)}
        </div>
      )}
      {drawing && (
        <div
          className="pointer-events-none absolute z-[3] bg-brand/10"
          style={{
            ...boxStyle(drawing),
            borderRadius: DEFAULT_SECTION_RADIUS,
            outline: `${screenPx(2)} solid var(--brand)`,
          }}
        />
      )}
      {labels &&
        tool === 'section' &&
        !pan &&
        editable &&
        createPortal(
          <div className="pointer-events-auto absolute inset-0 touch-none" onPointerDown={(e) => start(e)} />,
          labels,
        )}
    </>
  )
})
