import { memo, useMemo, useState } from 'react'
import { readingOrder } from '../../shared/frameOrder'
import { frameStatusOf, isReopened } from '../../shared/frameStatuses'
import { pageFrames } from '../../shared/pages'
import {
  handoffDesigns,
  pageSectionHandoffs,
  sectionHandoff,
  type SectionHandoff,
  type SectionHandoffStatus,
} from '../../shared/sectionHandoff'
import type { CanvasPageInfo, CanvasSection, ClientCanvas, Frame } from '../../shared/types'
import { useFrameStatuses } from '../lib/frameApproval'
import { resourcesOf } from '../lib/frameCompose'
import { useFrameSaves } from '../lib/frameSaves'
import { getLocale, useT, type Translate } from '../lib/i18n'
import { pageHtmlReady } from '../lib/pages'
import { useFrameSectionDrag, useSectionDraft } from '../lib/sectionEdits'
import { saveSectionHandoff } from '../lib/sectionHandoff'
import { focusSection } from '../lib/sections'
import { canApproveOpenCanvas, useStore, type State } from '../lib/store'
import { cn } from '../lib/utils'
import { StatusDot } from './FrameApproval'
import { Button } from './ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from './ui/collapsible'
import {
  DropdownMenu,
  DropdownMenuCaption,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from './ui/dropdown-menu'
import { CheckIcon, ClockIcon, CodeIcon, EyeClosedIcon, LockIcon } from './ui/icons'
import { MenuButton } from './ui/menu-button'
import { Pressable } from './ui/pressable'
import { PropertySection } from './ui/property-field'
import { Textarea } from './ui/textarea'
import { Tooltip } from './ui/tooltip'

type Summary = ReturnType<typeof sectionHandoff>
type Mark = SectionHandoffStatus | 'changed' | 'pending'

const marks = {
  ready_for_dev: { label: 'stage.handoffReady', Icon: CodeIcon, color: 'text-success-ink' },
  completed: { label: 'stage.handoffCompleted', Icon: CheckIcon, color: 'text-brand' },
  changed: { label: 'stage.handoffChanged', Icon: ClockIcon, color: 'text-warning-ink' },
  pending: { label: 'stage.handoff', Icon: CodeIcon, color: 'text-ink-faint' },
} as const

function authorLine(t: Translate, record: SectionHandoff) {
  const name = record.approvedVia
    ? t('stage.approverVia', { name: record.approvedBy, agent: record.approvedVia })
    : record.approvedBy
  return t('stage.statusSetByOn', {
    name,
    date: new Date(record.approvedAt).toLocaleString(getLocale(), { dateStyle: 'medium', timeStyle: 'short' }),
  })
}

type PageReview = Pick<State, 'pendingFrames' | 'stalePages'> & { marks: Map<string, Summary> | undefined }
const summaries = new WeakMap<ClientCanvas, Map<string, PageReview>>()
function signedSections(canvas: ClientCanvas, page: CanvasPageInfo, { pendingFrames, stalePages }: State) {
  let pages = summaries.get(canvas)
  if (!pages) {
    pages = new Map()
    summaries.set(canvas, pages)
  }
  const cached = pages.get(page.id)
  if (cached && cached.pendingFrames === pendingFrames && cached.stalePages === stalePages) return cached.marks
  const design = handoffDesigns(resourcesOf(canvas))
  const dragging = useFrameSectionDrag.getState()
  const originals = dragging && new Map(dragging.frames.map((frame) => [frame.id, frame]))
  const marks = pageHtmlReady({ canvas, pendingFrames, stalePages }, page.id)
    ? pageSectionHandoffs(page, page.sectionHandoffs?.length ? pageFrames(canvas, page.id) : [], (frame) => {
        const original = originals?.get(frame.id)
        return design(original?.html === frame.html ? original : frame)
      })
    : undefined
  pages.set(page.id, { marks, pendingFrames, stalePages })
  return marks
}

type MarkProps = { sectionId: string; pageId?: string; label?: boolean; onCanvas?: boolean }

export const SectionHandoffMark = memo(function SectionHandoffMark({ sectionId, pageId, label, onCanvas }: MarkProps) {
  const t = useT()
  const original = useSectionDraft((draft) => draft?.original)
  const mark = useStore((s): Mark | undefined => {
    const canvas = original ?? s.canvas
    const page = canvas?.pages?.find((p) => p.id === (pageId ?? s.activePageId))
    if (!canvas || !page?.sectionHandoffs?.length) return
    const reviews = signedSections(canvas, page, s)
    if (!reviews) return page.sectionHandoffs.some((r) => r.sectionId === sectionId) ? 'pending' : undefined
    const summary = reviews.get(sectionId)
    return summary?.changed ? 'changed' : summary?.record?.status
  })
  if (!mark) return null
  const { Icon, color, label: key } = marks[mark]
  const text = t(key)
  return (
    <span
      data-section-handoff={mark}
      className={cn(
        'ml-auto inline-flex shrink-0 items-center gap-1 text-caption',
        onCanvas && 'rounded-tag bg-surface px-1 py-0.5',
        color,
      )}
      aria-label={text}
      role="img"
      title={text}
    >
      <Icon size="rail" />
      {label && text}
    </span>
  )
})

export function SectionHandoffMenu({ pages, onFocus }: { pages: CanvasPageInfo[]; onFocus?: () => void }) {
  const t = useT()
  if (!pages.some((p) => p.sectionHandoffs?.length)) return null
  const title = t('stage.handoffOverview')
  return (
    <DropdownMenu>
      <Tooltip label={title} side="bottom">
        <DropdownMenuTrigger asChild>
          <Button
            variant="bare"
            size="icon-sm"
            className="size-5 rounded-tag text-ink-faint hover:text-ink"
            aria-label={title}
          >
            <CodeIcon size="rail" />
          </Button>
        </DropdownMenuTrigger>
      </Tooltip>
      <DropdownMenuContent align="start">
        {pages.map((page) => {
          if (!page.sectionHandoffs?.length) return null
          const ids = new Set(page.sectionHandoffs.map((record) => record.sectionId))
          return (
            <div key={page.id}>
              <DropdownMenuCaption className="truncate">{page.name}</DropdownMenuCaption>
              {page.sections
                ?.filter((section) => ids.has(section.id))
                .map((section) => (
                  <DropdownMenuItem
                    key={section.id}
                    onSelect={() => {
                      focusSection(page.id, section.id)
                      onFocus?.()
                      useStore.getState().openInspector()
                    }}
                  >
                    <span className="truncate">{section.name}</span>
                    <SectionHandoffMark sectionId={section.id} pageId={page.id} label />
                  </DropdownMenuItem>
                ))}
            </div>
          )
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function HandoffFrames({ summary }: { summary: Summary }) {
  const t = useT()
  const { frames, signedOff, done } = summary
  if (!frames.length) return <p className="text-caption text-ink-faint">{t('stage.handoffEmpty')}</p>
  const label =
    done === frames.length
      ? t('stage.handoffAllDone', { count: done, total: frames.length })
      : t('stage.handoffSignedOff', { count: signedOff, total: frames.length })
  return (
    <Collapsible>
      <CollapsibleTrigger className="min-h-6 w-full rounded-row text-caption text-ink-soft hover:text-ink phone:min-h-10">
        {label}
      </CollapsibleTrigger>
      <CollapsibleContent className="max-h-40 overflow-auto">
        <HandoffFrameList frames={frames} />
      </CollapsibleContent>
    </Collapsible>
  )
}

function HandoffFrameList({ frames }: { frames: Frame[] }) {
  const t = useT()
  const statuses = useFrameStatuses()
  function visit(frame: Frame) {
    const s = useStore.getState()
    if (!frame.locked) s.select(frame.id)
    s.requestFlyTo(frame.id)
  }
  return (
    <>
      {readingOrder(frames).map((frame) => {
        const status = frameStatusOf(frame.approval, statuses)
        const label = isReopened(frame.approval) ? t('stage.changedSinceApproval') : status.name
        return (
          <Pressable
            key={frame.id}
            title={[frame.name, label, frame.hidden && t('stage.handoffHidden'), frame.locked && t('inspector.locked')]
              .filter(Boolean)
              .join(' · ')}
            className="flex h-7 items-center gap-1.5 rounded-row px-1 text-caption text-ink enabled:hover:bg-sub disabled:cursor-default phone:h-10"
            disabled={frame.hidden}
            onClick={() => visit(frame)}
          >
            <span className="min-w-0 flex-1 truncate">{frame.name}</span>
            {frame.hidden && <EyeClosedIcon size={12} aria-label={t('stage.handoffHidden')} aria-hidden={false} />}
            {frame.locked && <LockIcon size={12} aria-label={t('inspector.locked')} aria-hidden={false} />}
            <StatusDot status={status} />
            <span className="max-w-1/2 truncate text-ink-soft">{label}</span>
          </Pressable>
        )
      })}
    </>
  )
}

type Draft = { status: SectionHandoffStatus | null; note: string; version: string }

function StatusControl({
  pageId,
  sectionId,
  summary,
  readOnly,
  approver,
}: {
  pageId: string
  sectionId: string
  summary: Summary
  readOnly: boolean
  approver: boolean
}) {
  const t = useT()
  const [draft, setDraft] = useState<Draft>()
  const [saving, setSaving] = useState(false)
  const { record, changed, frames, version } = summary
  const streaming = useStore((s) => frames.some((frame) => !!s.streams[frame.id]))
  const pending = useFrameSaves((s) => frames.some((frame) => !!s.pending[frame.id]))
  const waiting = streaming || pending
  const canSign = frames.length > 0 && !waiting
  const stale = !!draft && draft.version !== version
  const mark = changed ? 'changed' : record?.status
  const current = draft ? draft.status : mark
  const appearance = current ? marks[current] : undefined
  async function save(change: Draft) {
    setSaving(true)
    try {
      if (
        await saveSectionHandoff(
          pageId,
          sectionId,
          change.status,
          change.version,
          change.status ? change.note.trim() : undefined,
        )
      )
        setDraft(undefined)
    } finally {
      setSaving(false)
    }
  }
  return (
    <div className="flex flex-col gap-1.5">
      {approver && (record || frames.length > 0) && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <MenuButton
              disabled={saving || stale}
              aria-label={t('stage.handoffStatus')}
              aria-description={appearance && t(appearance.label)}
              className="w-full phone:h-10"
            >
              {appearance && <appearance.Icon size="rail" className={appearance.color} />}
              <span className="min-w-0 flex-1 truncate text-left">
                {appearance ? t(appearance.label) : draft ? t('stage.handoffClear') : t('stage.setStatus')}
              </span>
            </MenuButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent width="md" align="start">
            {(['ready_for_dev', 'completed'] as const).map((status) => {
              const { Icon, color, label } = marks[status]
              return (
                <DropdownMenuItem
                  key={status}
                  disabled={!canSign}
                  onSelect={() => setDraft({ status, version, note: draft?.note ?? record?.note ?? '' })}
                >
                  <Icon size="rail" className={color} />
                  {t(label)}
                </DropdownMenuItem>
              )
            })}
            {record && (
              <DropdownMenuItem
                tone="danger"
                onSelect={() => setDraft({ status: null, version, note: draft?.note ?? record.note ?? '' })}
              >
                {t('stage.handoffClear')}
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {draft && approver ? (
        <>
          {draft.status && (
            <Textarea
              aria-label={t('stage.handoffNote')}
              placeholder={t('stage.handoffNote')}
              maxLength={500}
              rows={2}
              value={draft.note}
              disabled={saving}
              onChange={(e) => setDraft({ ...draft, note: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && !e.nativeEvent.isComposing && !saving) setDraft(undefined)
                e.stopPropagation()
              }}
              className="px-2 py-1.5 desktop:text-label"
            />
          )}
          <p className="text-caption text-ink-soft">{stale ? t('stage.handoffStale') : t('stage.handoffScope')}</p>
          <div className="flex justify-end gap-1">
            <Button
              size="sm"
              variant="bare"
              className="phone:h-10"
              disabled={saving}
              onClick={() => setDraft(undefined)}
            >
              {t('common.cancel')}
            </Button>
            <Button
              size="sm"
              variant="primary"
              className="phone:h-10"
              disabled={saving || stale || (!!draft.status && !canSign)}
              onClick={() => void save(draft)}
            >
              {saving ? t('stage.saving') : draft.status ? t('common.save') : t('canvas.clear')}
            </Button>
          </div>
        </>
      ) : (
        record && (
          <>
            {changed && (
              <p className="text-caption text-warning-ink">
                {t('stage.handoffWas', { status: t(marks[record.status].label) })}
              </p>
            )}
            <p className="text-caption break-words text-ink-faint">{authorLine(t, record)}</p>
            {record.note && (
              <p className="max-h-24 overflow-y-auto text-label break-words whitespace-pre-wrap text-ink-soft">
                {record.note}
              </p>
            )}
          </>
        )
      )}
      {!approver && !record && frames.length > 0 && (
        <p className="text-caption text-ink-faint">{t('stage.handoffNone')}</p>
      )}
      {!approver && !readOnly && <p className="text-caption text-ink-faint">{t('stage.handoffRestricted')}</p>}
      {waiting && approver && <p className="text-caption text-ink-faint">{t('stage.approvalWait')}</p>}
      <HandoffFrames summary={summary} />
    </div>
  )
}

export function SectionHandoffPanel({
  pageId,
  section,
  canvas,
  readOnly,
}: {
  pageId: string
  section: CanvasSection
  canvas: ClientCanvas | null
  readOnly: boolean
}) {
  const t = useT()
  const approver = useStore(canApproveOpenCanvas) && !readOnly
  const page = canvas?.pages?.find((p) => p.id === pageId)
  const reviews = useStore((s) => canvas && page && signedSections(canvas, page, s))
  const summary = useMemo(() => {
    if (!canvas || !page || !reviews) return
    return (
      reviews.get(section.id) ??
      sectionHandoff(page, section, pageFrames(canvas, pageId), handoffDesigns(resourcesOf(canvas)))
    )
  }, [canvas, page, pageId, reviews, section])
  return (
    <PropertySection
      title={t('stage.handoff')}
      action={!approver && summary?.record && <SectionHandoffMark pageId={pageId} sectionId={section.id} label />}
    >
      {summary ? (
        <StatusControl
          pageId={pageId}
          sectionId={section.id}
          summary={summary}
          readOnly={readOnly}
          approver={approver}
        />
      ) : (
        <p className="text-caption text-ink-faint">{t('stage.pageLoading')}</p>
      )}
    </PropertySection>
  )
}
