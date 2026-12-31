import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
} from 'react'
import { nanoid } from 'nanoid'
import { shallow } from 'zustand/shallow'
import { canvasPages } from '../../shared/pages'
import { sectionHierarchy } from '../../shared/sectionGeometry'
import type { CanvasPageInfo, CanvasSection } from '../../shared/types'
import { canEditOpenCanvas, useStore } from '../lib/store'
import { tellEditFailed } from '../lib/tellEditFailed'
import { savePages, duplicatePage, moveFramesToPage } from '../lib/pageEdits'
import { beginMutation } from '../lib/editorMutation'
import { copyPageLink } from '../lib/pageUrl'
import { focusSection } from '../lib/sections'
import { copySectionLink, copySectionPrototypeLink } from '../lib/sectionLink'
import { actionById } from '../lib/actions/registry'
import { chordHint, firstChord } from '../lib/actions/chords'
import { Button } from './ui/button'
import { Input } from './ui/input'
import { Pressable } from './ui/pressable'
import { SectionActions } from './SectionActions'
import { SectionHandoffMark, SectionHandoffMenu } from './SectionHandoff'
import { SectionMarker, SectionName, useSectionMenuRename } from './SectionName'
import { PageIcon, PlusIcon, SearchIcon } from './ui/icons'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from './ui/collapsible'
import { Tooltip } from './ui/tooltip'
import { cn } from '../lib/utils'
import {
  clampPagesPx,
  pagesHeightCss,
  pagesMaxPx,
  pagesMinPx,
  pagesPctOf,
  pagesPxAfterKey,
  usePagesPct,
} from '../lib/pagesSplit'
import {
  ContextMenu,
  ContextMenuTrigger,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuArea,
  useContextMenu,
} from './ui/context-menu'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select'
import { useT } from '@/lib/i18n'

/** The small grey sub-heading over a section of the Layers panel, shared with
 *  its "Layers" row: the two must read as one family (a browser test checks
 *  their typography). */
export const sectionHeading = 'text-caption font-normal text-ink-faint'
const sectionBtn = 'size-5 rounded-tag text-ink-faint hover:bg-paper-deep hover:text-ink'

/** `onFind` opens Find in the page list's and layer tree's place (`FindPanel`). */
export function PagesPanel({
  canvasId,
  onFind,
  onSectionFocus,
}: {
  canvasId: string
  onFind: () => void
  onSectionFocus?: () => void
}) {
  const [pagesPct, setPagesPct] = usePagesPct(canvasId)
  /* the pages and whether the selection has a frame to move, not the frames:
     a drag does not draw the list again */
  const loaded = useStore((s) => s.canvas?.id === canvasId)
  const storedPages = useStore((s) => s.canvas?.pages)
  const activePageId = useStore((s) => s.activePageId)
  const selectedIds = useStore((s) => s.selectedIds)
  const canMove = useStore((s) => !!s.canvas?.frames.some((f) => s.selectedIds.includes(f.id) && !f.locked))
  /* view and comment links switch pages; they add, rename and move none */
  const readOnly = useStore((s) => !canEditOpenCanvas(s))
  const [busy, setBusy] = useState(false)
  const [renaming, setRenaming] = useState<string | null>(null)
  const [name, setName] = useState('')
  /* set once Enter, Esc or a blur has settled the rename, so the blur that
     follows (the field unmounting, or being disabled while it saves) does
     not settle it a second time */
  const renameSettled = useRef(false)
  const renameInput = useRef<HTMLInputElement>(null)
  const saveQueue = useRef<Promise<unknown>>(Promise.resolve())
  const [drag, setDrag] = useState<{ id: string; targetId: string | null; after: boolean } | null>(null)
  const didDrag = useRef(false)
  const stopDrag = useRef<(() => void) | null>(null)
  useEffect(() => () => stopDrag.current?.(), [])
  const t = useT()
  if (!loaded) return null
  const pages = canvasPages({ id: canvasId, pages: storedPages })
  /* the picker is there to move the selection somewhere else, so it needs a second page */
  const showMovePicker = !readOnly && selectedIds.length > 0 && pages.length > 1
  const minPx = pagesMinPx(showMovePicker)
  const findHint = firstChord(actionById('find').keys)

  async function moveSelection(pageId: string) {
    const { canvas } = useStore.getState()
    if (canvas?.id !== canvasId || busy) return
    const movableIds = canvas.frames.filter((f) => selectedIds.includes(f.id) && !f.locked).map((f) => f.id)
    if (!movableIds.length) return
    const { current: isCurrent } = beginMutation(canvasId)
    setBusy(true)
    try {
      await moveFramesToPage(canvas, movableIds, pageId)
    } catch (error) {
      const says = t('panels.pagesMoveFailed')
      tellEditFailed(says, { error, canvasId, says, shown: isCurrent() })
    } finally {
      setBusy(false)
    }
  }

  /** Page-list edits run one after another, each built from the pages as the
   *  previous one left them: a rename committed by the press that starts a
   *  drag must not race the reorder that drag drops. Resolves to whether the
   *  edit saved. */
  function save(edit: (pages: CanvasPageInfo[]) => CanvasPageInfo[] | null, selectId?: string) {
    const { current: isCurrent } = beginMutation(canvasId)
    const task = saveQueue.current.then(async () => {
      const current = useStore.getState().canvas
      if (!current || !isCurrent()) return false
      const next = edit(canvasPages(current))
      if (!next) return false
      setBusy(true)
      try {
        await savePages(current, next, selectId)
        return isCurrent()
      } catch (error) {
        tellEditFailed(t('panels.pagesSaveFailed'), { error, canvasId, shown: isCurrent() })
        return false
      } finally {
        setBusy(false)
      }
    })
    saveQueue.current = task.then(() => undefined)
    return task
  }

  function startRename(page: CanvasPageInfo) {
    renameSettled.current = false
    setRenaming(page.id)
    setName(page.name)
  }

  /** Enter or a click elsewhere keeps the typed name, as in Figma; an empty or
   *  unchanged one just closes the field. A failed save leaves it open. */
  async function commitRename(page: CanvasPageInfo) {
    if (renameSettled.current) return
    renameSettled.current = true
    const next = name.trim()
    if (!next || next === page.name) return setRenaming(null)
    const saved = await save((current) => current.map((p) => (p.id === page.id ? { ...p, name: next } : p)))
    if (saved) setRenaming(null)
    else renameSettled.current = false
  }

  function startDrag(e: ReactPointerEvent<HTMLButtonElement>, id: string) {
    if (busy || e.button !== 0 || e.detail > 1) return
    stopDrag.current?.()
    const startY = e.clientY
    const startX = e.clientX
    const pointerId = e.pointerId
    const controller = new AbortController()
    let moving = false
    let drop: { targetId: string; after: boolean } | null = null
    const cleanup = () => {
      controller.abort()
      stopDrag.current = null
      setDrag(null)
    }
    stopDrag.current = cleanup
    const move = (event: PointerEvent) => {
      if (event.pointerId !== pointerId) return
      if (!moving && Math.abs(event.clientY - startY) + Math.abs(event.clientX - startX) < 4) return
      moving = true
      didDrag.current = true
      event.preventDefault()
      const row = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-page-id]')
      const targetId = row?.dataset.pageId
      if (targetId && row && targetId !== id) {
        const box = row.getBoundingClientRect()
        drop = { targetId, after: event.clientY >= box.y + box.height / 2 }
      } else drop = null
      setDrag({ id, targetId: drop?.targetId ?? null, after: drop?.after ?? false })
    }
    window.addEventListener('pointermove', move, { signal: controller.signal, passive: false })
    window.addEventListener(
      'pointerup',
      (event) => {
        if (event.pointerId !== pointerId) return
        cleanup()
        if (!moving || !drop) return
        const { targetId, after } = drop
        void save((current) => {
          const page = current.find((p) => p.id === id)
          const next = current.filter((p) => p.id !== id)
          const target = next.findIndex((p) => p.id === targetId)
          if (!page || target < 0) return null
          next.splice(target + (after ? 1 : 0), 0, page)
          return next
        })
      },
      { signal: controller.signal },
    )
    window.addEventListener('pointercancel', cleanup, { signal: controller.signal })
  }

  function duplicate(pageId: string) {
    const { current: isCurrent } = beginMutation(canvasId)
    const task = saveQueue.current.then(async () => {
      const current = useStore.getState().canvas
      if (!current || !isCurrent()) return
      setBusy(true)
      try {
        await duplicatePage(current, pageId)
      } catch (error) {
        tellEditFailed(t('panels.pagesDuplicateFailed'), { error, canvasId, shown: isCurrent() })
      } finally {
        setBusy(false)
      }
    })
    saveQueue.current = task
    return task
  }

  const addPage = (
    <Button
      variant="bare"
      size="icon-sm"
      className={sectionBtn}
      aria-label={t('panels.pagesAdd')}
      disabled={busy}
      onClick={() => {
        const id = nanoid(10)
        void save((current) => [...current, { id, name: `Page ${current.length + 1}` }], id)
      }}
    >
      <PlusIcon className="size-3.5" />
    </Button>
  )

  const list = (
    <>
      {pages.map((page) => (
        <ContextMenu key={page.id}>
          <PageRow page={page} active={page.id === activePageId} onSectionFocus={onSectionFocus}>
            <div
              data-page-id={page.id}
              className={cn(
                'relative flex h-[27px] items-center gap-1 rounded-row pr-2.5 text-label text-ink-soft hover:bg-sub',
                page.id === activePageId && 'bg-paper-deep text-ink hover:bg-paper-deep',
                drag?.id === page.id && 'opacity-40',
              )}
            >
              {drag?.targetId === page.id && (
                <div
                  className={`pointer-events-none absolute inset-x-0 h-0.5 bg-brand ${drag.after ? 'bottom-0' : 'top-0'}`}
                />
              )}
              <span
                className={cn(
                  'grid size-4 flex-none place-items-center pl-2.5 pr-0 box-content text-ink-faint',
                  page.id === activePageId && 'text-ink',
                )}
              >
                <PageIcon className="size-3.5" />
              </span>
              {renaming === page.id ? (
                <form
                  className="min-w-0 flex-1"
                  onSubmit={(e) => {
                    e.preventDefault()
                    void commitRename(page)
                  }}
                >
                  <Input
                    ref={renameInput}
                    variant="bare"
                    inputSize="auto"
                    autoFocus
                    aria-label={t('panels.pagesName')}
                    maxLength={100}
                    disabled={busy}
                    onFocus={(e) => e.target.select()}
                    className="rounded-row bg-surface px-2 py-1 text-label shadow-elevation-1-focus desktop:text-label"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    onBlur={() => void commitRename(page)}
                    onKeyDown={(e) => {
                      if (e.key !== 'Escape') return
                      renameSettled.current = true
                      setRenaming(null)
                    }}
                  />
                </form>
              ) : (
                <Pressable
                  className={cn(
                    'min-w-0 flex-1 touch-none select-none truncate py-1.5 pl-0.5 text-label',
                    drag ? 'cursor-grabbing' : 'cursor-grab',
                    page.id === activePageId && 'font-medium',
                  )}
                  aria-current={page.id === activePageId ? 'page' : undefined}
                  onPointerDown={(e) => {
                    didDrag.current = false
                    if (!readOnly) startDrag(e, page.id)
                  }}
                  onClick={(e) => {
                    if (didDrag.current) {
                      e.preventDefault()
                      return
                    }
                    useStore.getState().setActivePage(page.id)
                  }}
                  onDoubleClick={() => {
                    if (busy || readOnly || didDrag.current) return
                    startRename(page)
                  }}
                >
                  {page.name}
                </Pressable>
              )}
              {!!page.sections?.length && (
                <CollapsibleTrigger
                  aria-label={t('panels.pagesSections', { name: page.name, count: page.sections.length })}
                  className="h-6 flex-none cursor-pointer gap-1 rounded-tag px-1 text-caption tabular-nums text-ink-soft hover:bg-ink/10 hover:text-ink"
                >
                  {page.sections.length}
                </CollapsibleTrigger>
              )}
            </div>
          </PageRow>
          <ContextMenuContent
            onCloseAutoFocus={(e) => {
              if (renaming !== page.id) return
              /* the menu held focus when the field mounted, so autoFocus missed it */
              e.preventDefault()
              renameInput.current?.focus()
            }}
          >
            {!readOnly && (
              <>
                <ContextMenuItem disabled={busy} onSelect={() => startRename(page)}>
                  {t('panels.pagesRename')}
                </ContextMenuItem>
                <ContextMenuItem disabled={busy || pages.length >= 100} onSelect={() => void duplicate(page.id)}>
                  {t('panels.pagesDuplicate')}
                </ContextMenuItem>
              </>
            )}
            {/* the one entry a viewer has too: a link changes nothing */}
            <ContextMenuItem onSelect={() => void copyPageLink(canvasId, page.id)}>
              {t('panels.pagesCopyLink')}
            </ContextMenuItem>
            {!readOnly && (
              <ContextMenuItem
                tone="danger"
                disabled={busy || pages.length === 1}
                onSelect={() =>
                  void save((current) => (current.length > 1 ? current.filter((p) => p.id !== page.id) : null))
                }
              >
                {t('panels.pagesDelete')}
              </ContextMenuItem>
            )}
          </ContextMenuContent>
        </ContextMenu>
      ))}
    </>
  )

  return (
    <div
      data-slot="pages-panel"
      className="relative flex flex-none flex-col border-b border-line-soft"
      style={
        pagesPct === null ? { maxHeight: pagesHeightCss(100, minPx) } : { height: pagesHeightCss(pagesPct, minPx) }
      }
    >
      <div className={cn('mt-1.5 flex h-6 flex-none items-center justify-between pr-2.5 pl-3.5', sectionHeading)}>
        <span data-slot="page-section-heading" className={sectionHeading}>
          {t('panels.pagesTitle')}
        </span>
        <span className="flex gap-1">
          <SectionHandoffMenu pages={pages} onFocus={onSectionFocus} />
          <Tooltip
            label={findHint ? `${t('actions.findLabel')} ${chordHint(findHint)}` : t('actions.findLabel')}
            side="bottom"
          >
            <Button
              variant="bare"
              size="icon-sm"
              className={sectionBtn}
              aria-label={t('actions.findLabel')}
              onClick={onFind}
            >
              <SearchIcon className="size-3.5" />
            </Button>
          </Tooltip>
          {!readOnly && addPage}
        </span>
      </div>
      <ContextMenuArea>
        <div className={cn('min-h-0 overflow-y-auto px-2 pb-1', pagesPct === null && 'max-h-[30vh]')}>{list}</div>
      </ContextMenuArea>
      {showMovePicker && (
        /* the canvas shortcuts listen on window: ⌫ would delete the frames
           being moved and typed letters would switch tools, so the picker's
           keys stop here; React bubbles the portalled list's keys through this
           div too, before the native event reaches window */
        <div className="flex-none px-2 pb-2" onKeyDown={(e) => e.stopPropagation()}>
          <Select value="" disabled={busy || !canMove} onValueChange={(id) => void moveSelection(id)}>
            <SelectTrigger size="sm" className="w-full" aria-label={t('panels.pagesMoveSelection')}>
              <SelectValue placeholder={t('panels.pagesMoveSelectionPlaceholder')} />
            </SelectTrigger>
            <SelectContent>
              {pages
                .filter((page) => page.id !== activePageId)
                .map((page) => (
                  <SelectItem key={page.id} value={page.id}>
                    {page.name}
                  </SelectItem>
                ))}
            </SelectContent>
          </Select>
        </div>
      )}
      <PagesSplitHandle minPx={minPx} onChange={setPagesPct} />
    </div>
  )
}

function PageRow({
  page,
  active,
  children,
  onSectionFocus,
}: {
  page: CanvasPageInfo
  active: boolean
  children: ReactElement
  onSectionFocus?: () => void
}) {
  const [open, setOpen] = useState<boolean>()
  const [folded, setFolded] = useState(() => new Set<string>())
  const [lastPath, setLastPath] = useState<string[]>([])
  const selected = useStore((s) => (s.activePageId === page.id ? s.selectedSectionIds : null))
  const expanded = open ?? active
  const sections = expanded || selected?.length ? page.sections : undefined
  const { roots, parentById, childrenById } = useMemo(() => sectionHierarchy(sections ?? []), [sections])

  const parents = new Set<string>()
  for (const id of selected ?? []) {
    for (let parent = parentById.get(id); parent && !parents.has(parent.id); parent = parentById.get(parent.id)) {
      parents.add(parent.id)
    }
  }
  const path = [...(selected ?? []), ...parents]
  if (!shallow(lastPath, path)) {
    setLastPath(path)
    if (selected?.length && open === false) setOpen(undefined)
    if ([...parents].some((id) => folded.has(id))) {
      setFolded(new Set([...folded].filter((id) => !parents.has(id))))
    }
  }

  const row = <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
  if (!page.sections?.length) return row
  function branch(section: CanvasSection, depth: number): ReactElement {
    const nested = childrenById.get(section.id)
    const link = (
      <SectionLink
        key={section.id}
        pageId={page.id}
        section={section}
        selected={!!selected?.includes(section.id)}
        current={selected?.at(-1) === section.id}
        depth={depth}
        count={nested?.length ?? 0}
        onSectionFocus={onSectionFocus}
      />
    )
    if (!nested) return link
    const unfolded = !folded.has(section.id)
    return (
      <Collapsible
        key={section.id}
        open={unfolded}
        onOpenChange={(show) => {
          const next = new Set(folded)
          if (show) next.delete(section.id)
          else next.add(section.id)
          setFolded(next)
        }}
      >
        {link}
        <CollapsibleContent role="group" aria-label={section.name}>
          {unfolded && nested.map((child) => branch(child, depth + 1))}
        </CollapsibleContent>
      </Collapsible>
    )
  }

  return (
    <Collapsible open={expanded} onOpenChange={setOpen}>
      {row}
      <CollapsibleContent role="group" aria-label={page.name}>
        {expanded && roots.map((section) => branch(section, 0))}
      </CollapsibleContent>
    </Collapsible>
  )
}

const SectionLink = memo(function SectionLink({
  pageId,
  section,
  selected,
  current,
  depth,
  count,
  onSectionFocus,
}: {
  pageId: string
  section: CanvasSection
  selected: boolean
  current: boolean
  depth: number
  count: number
  onSectionFocus?: () => void
}) {
  const t = useT()
  const ref = useRef<HTMLButtonElement>(null)
  const editable = useStore(canEditOpenCanvas)
  const [renaming, setRenaming] = useState(false)
  const zoom = useRef(0)
  useEffect(() => () => clearTimeout(zoom.current), [])
  useEffect(() => {
    if (current) ref.current?.scrollIntoView({ block: 'nearest' })
  }, [current])
  if (renaming && (!selected || !editable)) setRenaming(false)

  function rename() {
    clearTimeout(zoom.current)
    if (!editable) return
    const state = useStore.getState()
    state.setActivePage(pageId)
    state.selectSection(section.id)
    setRenaming(true)
  }

  const { requestRename, onOpenChange, onCloseAutoFocus } = useSectionMenuRename(rename)
  const menu = useContextMenu(
    () => (
      <ContextMenuContent
        className="max-h-(--radix-context-menu-content-available-height) max-w-[calc(100vw-16px)] overflow-y-auto"
        onCloseAutoFocus={onCloseAutoFocus}
      >
        {selected && !onSectionFocus ? (
          <SectionActions context section={section} rename={requestRename} />
        ) : (
          <>
            <ContextMenuItem onSelect={() => void copySectionLink(section.id, pageId)}>
              {t('stage.copyLinkToSection')}
            </ContextMenuItem>
            <ContextMenuItem onSelect={() => void copySectionPrototypeLink(section.id, pageId)}>
              {t('stage.copySectionPrototypeLink')}
            </ContextMenuItem>
            <ContextMenuSeparator />
            {editable && <ContextMenuItem onSelect={requestRename}>{t('stage.sectionRename')}</ContextMenuItem>}
            <ContextMenuItem
              onSelect={() => {
                focusSection(pageId, section.id)
                onSectionFocus?.()
              }}
            >
              {t('stage.sectionZoom')}
            </ContextMenuItem>
          </>
        )}
      </ContextMenuContent>
    ),
    { onOpenChange },
  )
  return (
    <div
      className={cn(
        'flex h-[27px] items-center rounded-row pr-2.5 text-label text-ink-soft hover:bg-sub',
        selected && 'bg-paper-deep font-medium text-ink hover:bg-paper-deep',
      )}
      style={{ paddingLeft: 8 + Math.min(depth, 5) * 16 }}
    >
      {count > 0 && (
        <CollapsibleTrigger
          aria-label={t('panels.pagesSections', { name: section.name, count })}
          className="size-5 flex-none cursor-pointer justify-center rounded-tag text-ink-faint hover:bg-ink/10 hover:text-ink"
        />
      )}
      {renaming ? (
        <div className={cn('flex min-w-0 flex-1 items-center gap-1.5', !count && 'pl-5')}>
          <SectionMarker section={section} />
          <SectionName section={section} sidebar done={() => setRenaming(false)} />
        </div>
      ) : (
        <Pressable
          ref={ref}
          data-section-link={section.id}
          aria-current={current ? 'location' : undefined}
          aria-pressed={selected}
          title={section.name}
          className={cn('flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-row', !count && 'pl-5')}
          onBlur={() => clearTimeout(zoom.current)}
          onContextMenu={(e) => {
            clearTimeout(zoom.current)
            const state = useStore.getState()
            if (!onSectionFocus && state.activePageId === pageId && !selected) state.selectSection(section.id)
            menu(e)
          }}
          onKeyDown={(e) => {
            if (e.key === 'F2' && editable) {
              e.preventDefault()
              rename()
            }
          }}
          onDoubleClick={(e) => {
            if (!e.shiftKey) rename()
          }}
          onClick={(e) => {
            clearTimeout(zoom.current)
            const state = useStore.getState()
            if (e.shiftKey) {
              state.setActivePage(pageId)
              state.toggleSection(section.id)
              return
            }
            if (!editable || !e.detail || onSectionFocus) {
              focusSection(pageId, section.id)
              onSectionFocus?.()
              return
            }
            state.setActivePage(pageId)
            state.selectSection(section.id)
            zoom.current = window.setTimeout(() => {
              const s = useStore.getState()
              if (s.activePageId === pageId && s.selectedSectionId === section.id && s.selectedSectionIds.length === 1)
                focusSection(pageId, section.id)
            }, 250)
          }}
        >
          <SectionMarker section={section} />
          <span className="truncate">{section.name}</span>
          <SectionHandoffMark sectionId={section.id} pageId={pageId} />
        </Pressable>
      )}
    </div>
  )
})

/** The Pages section's bottom edge: dragged, or moved with the arrow keys, Home and End. Each step measures the
 *  section and its rail again, so it starts from what is on screen. The separator's value and range are those
 *  measures too: the section also changes height when its content or the window does, not only on a drag. The
 *  browser releases the pointer's capture when the drag ends, which resets the drag. */
function PagesSplitHandle({ minPx, onChange }: { minPx: number; onChange: (pct: number) => void }) {
  const t = useT()
  const handle = useRef<HTMLDivElement>(null)
  const drag = useRef<{ y: number; pagesPx: number; railPx: number } | null>(null)
  const [sizes, setSizes] = useState({ pagesPx: 0, railPx: 0 })
  useEffect(() => {
    const el = handle.current
    if (!el) return
    const measure = () => {
      const next = measurePages(el)
      setSizes((prev) => (prev.pagesPx === next.pagesPx && prev.railPx === next.railPx ? prev : next))
    }
    const observer = new ResizeObserver(measure)
    observer.observe(el.closest('[data-slot="pages-panel"]')!)
    observer.observe(el.closest('[data-slot="panel"]')!)
    return () => observer.disconnect()
  }, [])
  return (
    <div
      ref={handle}
      role="separator"
      tabIndex={0}
      aria-orientation="horizontal"
      aria-label={t('panels.pagesResize')}
      aria-valuemin={minPx}
      aria-valuemax={pagesMaxPx(sizes.railPx, minPx)}
      aria-valuenow={Math.round(sizes.pagesPx)}
      data-slot="pages-split"
      className="absolute inset-x-2 top-full h-1.5 cursor-row-resize touch-none rounded-full focus-visible:bg-ink/20 focus-visible:outline-none"
      onPointerDown={(e) => {
        if (e.button !== 0) return
        e.preventDefault()
        e.stopPropagation()
        drag.current = { y: e.clientY, ...measurePages(e.currentTarget) }
        e.currentTarget.setPointerCapture(e.pointerId)
      }}
      onPointerMove={(e) => {
        const start = drag.current
        if (!start) return
        e.stopPropagation()
        const px = clampPagesPx(start.pagesPx + e.clientY - start.y, start.railPx, minPx)
        onChange(pagesPctOf(px, start.railPx))
      }}
      onLostPointerCapture={() => {
        drag.current = null
      }}
      onKeyDown={(e) => {
        const { pagesPx, railPx } = measurePages(e.currentTarget)
        const px = pagesPxAfterKey(e.key, pagesPx, railPx, minPx)
        if (px === undefined) return
        e.preventDefault()
        e.stopPropagation()
        onChange(pagesPctOf(px, railPx))
      }}
    />
  )
}

/** The Pages section and the rail it sits in, both in px. */
function measurePages(handle: HTMLElement) {
  const pages = handle.closest<HTMLElement>('[data-slot="pages-panel"]')!
  const rail = handle.closest<HTMLElement>('[data-slot="panel"]')!
  return { pagesPx: pages.getBoundingClientRect().height, railPx: rail.getBoundingClientRect().height }
}
