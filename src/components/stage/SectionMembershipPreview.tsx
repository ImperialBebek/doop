import { memo, useMemo } from 'react'
import { framePageId } from '../../../shared/pages'
import { DEFAULT_SECTION_RADIUS, frameSection, sectionParent } from '../../../shared/sectionGeometry'
import type { CanvasSection, Frame } from '../../../shared/types'
import { useT } from '../../lib/i18n'
import { useFrameSectionDrag, type SectionDraft } from '../../lib/sectionEdits'
import { useStore } from '../../lib/store'
import { cn } from '../../lib/utils'
import type { WorldBox } from '../../lib/viewFit'
import { Badge } from '../ui/badge'
import { ArrowRightIcon, MinusIcon, PlusIcon } from '../ui/icons'

function screenRadius(section: CanvasSection) {
  return `calc(${section.borderRadius ?? DEFAULT_SECTION_RADIUS}px * var(--zoom, 1))`
}

function screenBox(box: WorldBox) {
  return {
    left: `calc(var(--vx, 0px) + ${box.x}px * var(--zoom, 1))`,
    top: `calc(var(--vy, 0px) + ${box.y}px * var(--zoom, 1))`,
    width: `calc(${box.width}px * var(--zoom, 1))`,
    height: `calc(${box.height}px * var(--zoom, 1))`,
  }
}

type Change = { item: Frame | CanvasSection; from?: CanvasSection; to?: CanvasSection }

const ChangeMarker = memo(function ChangeMarker({ item, from, to, compact }: Change & { compact: boolean }) {
  const isFrame = 'canvasId' in item
  const rotation = isFrame ? item.rotation : undefined
  const t = useT()
  const Icon = from && to ? ArrowRightIcon : to ? PlusIcon : MinusIcon
  const announcement =
    from && to
      ? t('stage.sectionTransfer', { item: item.name, from: from.name, to: to.name })
      : to
        ? t('stage.sectionEnter', { item: item.name, section: to.name })
        : t('stage.sectionLeave', { item: item.name, section: from!.name })
  return (
    <div
      data-section-change={isFrame ? item.id : undefined}
      data-section-child-change={isFrame ? undefined : item.id}
      data-from-section={from?.id}
      data-to-section={to?.id}
      className="@container/change absolute"
      style={screenBox(item)}
    >
      <div
        className="absolute inset-0 outline-2 -outline-offset-2"
        style={{
          rotate: `${rotation ?? 0}deg`,
          borderRadius: isFrame ? undefined : screenRadius(item),
          outlineStyle: to ? 'solid' : 'dashed',
          outlineColor: to ? 'var(--brand)' : 'var(--ink)',
        }}
      />
      <span className="sr-only">{announcement}</span>
      <Badge
        aria-hidden
        tone={to ? 'brand' : 'outline'}
        className={cn(
          'absolute left-1/2 w-max min-w-6 -translate-x-1/2 -translate-y-1/2 justify-center gap-1 rounded-row px-1.5 py-0.5 text-label shadow-ring',
          rotation ? 'top-1/2' : 'top-[min(50%,20px)]',
          compact && 'max-w-[calc(100%_-_12px)]',
          !to && 'bg-surface text-ink',
        )}
      >
        {from && to && (
          <span
            className={cn('max-w-28 truncate', compact ? '@max-[160px]/change:hidden' : '@max-[100px]/change:hidden')}
          >
            {from.name}
          </span>
        )}
        <Icon size="rail" className="shrink-0" />
        <span className={cn('max-w-36 truncate', compact && '@max-[76px]/change:hidden')}>
          {to?.name ?? from?.name}
        </span>
      </Badge>
    </div>
  )
})

export function SectionMembershipPreview({
  sections,
  proposed,
  draft,
}: {
  sections: readonly CanvasSection[]
  proposed: readonly CanvasSection[]
  draft: SectionDraft | null
}) {
  const drag = useFrameSectionDrag()
  const pageId = useStore((s) => s.activePageId)
  const canvas = useStore((s) => (drag || proposed !== sections ? s.canvas : null))
  const originals = useMemo(() => new Map(drag?.frames.map((frame) => [frame.id, frame])), [drag?.frames])
  if (!canvas || !pageId) return null
  const changes: Change[] = []
  const targets = new Set<CanvasSection>()
  if (proposed !== sections) {
    for (const original of sections) {
      const item = draft?.sections.get(original.id) ?? original
      const from = sectionParent(original, sections)
      const to = sectionParent(item, proposed)
      if (from?.id !== to?.id) changes.push({ item, from, to })
    }
  }
  const translated = new Map(draft?.frames.map(({ id, before }) => [id, before]))
  for (const item of canvas.frames) {
    if (item.hidden || (drag && !originals.has(item.id)) || framePageId(canvas, item) !== pageId) continue
    const before = translated.get(item.id)
    const start = originals.get(item.id) ?? (before ? { ...item, ...before } : item)
    const from = drag?.copy ? undefined : frameSection(start, sections)
    const to = frameSection(item, proposed)
    if (from?.id === to?.id) continue
    changes.push({ item, from, to })
    if (drag && to) targets.add(to)
  }
  return (
    <>
      {[...targets].map((target) => (
        <div
          key={target.id}
          data-section-drop-target={target.id}
          className="absolute outline-2 outline-brand"
          style={{ ...screenBox(target), borderRadius: screenRadius(target) }}
        />
      ))}
      {changes.map((change) => (
        <ChangeMarker
          key={('canvasId' in change.item ? 'frame:' : 'section:') + change.item.id}
          {...change}
          compact={changes.length > 1}
        />
      ))}
    </>
  )
}
