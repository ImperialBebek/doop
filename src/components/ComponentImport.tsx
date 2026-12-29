import { useEffect, useMemo, useState } from 'react'
import type { CommunityComponent, ComponentLibrary } from '../../shared/api/components'
import { api } from '../lib/api'
import { trackComponentInteraction } from '../lib/componentEvents'
import { useT } from '../lib/i18n'
import { useStore } from '../lib/store'
import { tellEditFailed } from '../lib/tellEditFailed'
import { timeAgo } from '../lib/time'
import { cn } from '@/lib/utils'
import { ComponentThumb } from './ComponentThumb'
import { FramePreview, FrameThumb } from './FramePreview'
import { Button } from './ui/button'
import { Checkbox } from './ui/checkbox'
import { ArrowLeftIcon, ComponentIcon } from './ui/icons'
import { Modal, ModalActions, ModalSpacer, ModalTitle } from './ui/modal'
import { Pressable } from './ui/pressable'
import { SearchField } from './ui/search-field'

type Entry = Pick<ComponentLibrary['components'][number], 'id' | 'name' | 'signature' | 'description'> &
  Partial<Pick<CommunityComponent, 'dependencies' | 'localName' | 'conflict'>>
type Source = Pick<ComponentLibrary, 'id' | 'name' | 'previewFrameId' | 'shared' | 'updatedAt'> & {
  authorName?: string
  description?: string
  components: Entry[]
  version?: string
}

export function ImportBrowser({
  canvasId,
  community,
  onBack,
}: {
  canvasId: string
  community: boolean
  onBack: () => void
}) {
  const t = useT()
  const [sources, setSources] = useState<Source[] | null>(null)
  const [picking, setPicking] = useState<Source | null>(null)
  const [loading, setLoading] = useState(false)
  useEffect(() => {
    let closed = false
    const list = community
      ? api.listCommunity().then((items) =>
          items
            .filter((item) => item.id !== canvasId)
            .map(({ id, name, authorName, description, frames }) => ({
              id,
              name,
              authorName,
              description,
              previewFrameId: frames[0]?.id,
              components: [],
            })),
        )
      : api.componentLibraries(canvasId).then((all) => all.filter((library) => !library.library))
    void list
      .then((all) => {
        if (!closed) setSources(all)
      })
      .catch((error: unknown) => {
        if (closed) return
        setSources([])
        tellEditFailed(t('components.importFailed'), { error, canvasId })
      })
    return () => {
      closed = true
    }
  }, [canvasId, community, t])

  async function pick(source: Source) {
    if (!community) return setPicking(source)
    setLoading(true)
    try {
      const details = await api.communityComponents(canvasId, source.id)
      setPicking({ ...source, ...details })
    } catch (error) {
      tellEditFailed(t('components.importFailed'), { error, canvasId })
    } finally {
      setLoading(false)
    }
  }

  return (
    <>
      <ImportCanvasList
        sources={sources}
        community={community}
        loading={loading}
        onBack={onBack}
        onPick={(source) => void pick(source)}
      />
      {picking && (
        <ImportComponentsModal canvasId={canvasId} source={picking} onBack={() => setPicking(null)} onDone={onBack} />
      )}
    </>
  )
}

/** "Edited 5h ago", or "Shared · edited 5h ago" for a canvas someone else owns. */
function useEditedLine() {
  const t = useT()
  return (source: Source) => {
    if (!source.updatedAt) return ''
    const time = timeAgo(source.updatedAt)
    return source.shared ? t('components.importSharedEdited', { time }) : t('components.importEdited', { time })
  }
}

/**
 * The Components panel while importing: every canvas this person can open, one
 * per row with its preview, as Home lists them. "‹ Components" goes back to the
 * overview; a canvas with components opens the picker for it.
 */
export function ImportCanvasList({
  sources,
  community = false,
  loading = false,
  onBack,
  onPick,
}: {
  community?: boolean
  loading?: boolean
  /** null while the list loads */
  sources: Source[] | null
  onBack: () => void
  onPick: (source: Source) => void
}) {
  const t = useT()
  const edited = useEditedLine()
  const search = community ? t('components.searchCommunity') : t('components.importSearchCanvases')
  const [query, setQuery] = useState('')
  const shown = useMemo(() => {
    const wanted = query.trim().toLowerCase()
    return (sources ?? []).filter(
      (source) =>
        !wanted ||
        `${source.name} ${source.description ?? ''} ${source.authorName ?? ''}`.toLowerCase().includes(wanted),
    )
  }, [sources, query])

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-slot="import-canvas-list">
      <div className="flex flex-none flex-col gap-2 px-2.5 pt-2.5 pb-2">
        <Button variant="bare" size="sm" className="self-start bg-paper-deep pl-1 text-ink" onClick={onBack}>
          <ArrowLeftIcon size="rail" aria-hidden />
          {t('components.importBack')}
        </Button>
        <SearchField
          autoFocus
          value={query}
          placeholder={search}
          aria-label={search}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto overscroll-contain px-2.5 pb-3">
        {(loading || !sources) && (
          <p role="status" className="px-0.5 text-caption text-ink-soft">
            {t('common.loading')}
          </p>
        )}
        {sources?.length === 0 && (
          <p className="px-0.5 text-caption text-ink-soft">
            {community ? t('community.emptyTitle') : t('components.noLibraries')}
          </p>
        )}
        {sources && sources.length > 0 && shown.length === 0 && (
          <p className="px-0.5 text-caption text-ink-soft">{t('components.importNoCanvasMatch')}</p>
        )}
        {shown.map((source) => {
          const count = source.components.length
          const empty = !community && count === 0
          return (
            <Pressable
              key={source.id}
              disabled={empty || loading}
              aria-label={community ? source.name : t('components.importCanvasAria', { name: source.name, count })}
              /* flex-none: a clipped flex item may shrink to nothing, and with a long list every
                 card would, leaving only its ring; the list scrolls instead */
              className={cn(
                'flex-none overflow-hidden rounded-card bg-sub shadow-ring transition-shadow hover:shadow-ring-hover',
                empty && 'cursor-default opacity-45 hover:shadow-ring',
              )}
              data-import-canvas={source.name}
              onClick={() => onPick(source)}
            >
              <span className="relative block h-28 overflow-hidden bg-paper-deep">
                <FramePreview frameId={source.previewFrameId} className="text-caption" />
                {count > 0 && (
                  <span className="absolute right-1.5 bottom-1.5 flex items-center gap-1 rounded-tag bg-black/70 px-1.5 py-0.5 font-mono text-micro text-white">
                    <ComponentIcon size={10} aria-hidden />
                    {count}
                  </span>
                )}
              </span>
              <span className="flex flex-col px-2.5 py-2">
                <span className="truncate text-body font-medium text-ink">{source.name}</span>
                <span className="truncate text-caption text-ink-faint">
                  {source.authorName
                    ? t('community.byAuthor', { name: source.authorName })
                    : empty
                      ? t('components.importNoComponents')
                      : edited(source)}
                </span>
              </span>
            </Pressable>
          )
        })}
      </div>
    </div>
  )
}

/**
 * One canvas's components to bring in: a preview each, ticked to pick, the ones
 * already here greyed. Community copies are independent. Imports from other
 * canvases keep their links. Closing returns to the list.
 */
export function ImportComponentsModal({
  canvasId,
  source,
  onBack,
  onDone,
}: {
  canvasId: string
  source: Source
  onBack: () => void
  onDone: () => void
}) {
  const t = useT()
  const components = useStore((s) => s.canvas?.components)
  /* an import keeps the component's id, so one with that id here came from there already */
  const here = useMemo(
    () => new Set((components ?? []).filter((def) => def.status !== 'deleted').map((def) => def.id)),
    [components],
  )
  const [query, setQuery] = useState('')
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const count = source.components.length
  const shown = useMemo(() => {
    const wanted = query.trim().toLowerCase()
    return source.components.filter(
      (entry) => !wanted || `${entry.name} ${entry.description ?? ''}`.toLowerCase().includes(wanted),
    )
  }, [source, query])
  /* For Community the server matches origins. Local ids are deliberately different. */
  const community = !!source.version
  const present = (entry: Entry) => (community ? !!entry.localName : here.has(entry.id))
  const available = shown.filter((entry) => !present(entry) && entry.dependencies !== null)
  /* what Import brings: the ticked ones not here yet. One that arrived in an earlier,
     partly failed run stays ticked in `picked` but is no longer counted or sent */
  const chosen = source.components.filter((entry) => picked.has(entry.id) && !present(entry))
  const included = new Set(chosen.flatMap((entry) => entry.dependencies ?? []).filter((id) => !picked.has(id)))
  const total = chosen.length + included.size

  function cardStatus(entry: Entry) {
    if (included.has(entry.id)) return t('components.included')
    if (entry.conflict) return t('components.incompatibleCopy', { name: entry.conflict })
    if (entry.dependencies === null) return t('components.unavailable')
    return present(entry) ? t('components.importAlreadyHere') : null
  }

  const toggle = (entry: Entry) =>
    setPicked((current) => {
      const next = new Set(current)
      if (next.has(entry.id)) next.delete(entry.id)
      else next.add(entry.id)
      return next
    })

  async function importPicked() {
    if (!chosen.length) return
    trackComponentInteraction('import')
    setBusy(true)
    const notice = useStore.getState().pushNotice
    let done = 0
    try {
      if (source.version) {
        const result = await api.copyCommunityComponents(
          canvasId,
          source.id,
          chosen.map((entry) => entry.id),
          source.version,
        )
        notice(t('components.copiedMany', { count: result.count }))
        onDone()
        return
      }
      /* one at a time: an import can bring the components this one is built from */
      for (const entry of chosen) {
        await api.importComponent(canvasId, source.id, entry.id)
        done++
      }
      notice(
        done === 1
          ? t('components.imported', { name: chosen[0]!.name })
          : t('components.importedMany', { count: done }),
      )
      onDone()
    } catch (error) {
      notice(error instanceof Error ? error.message : t('components.importFailed'))
      setBusy(false)
    }
  }

  return (
    /* not dismissable mid-import: the run would carry on and its onDone close a later picker */
    <Modal
      size="xl"
      onClose={() => {
        if (!busy) onBack()
      }}
      showClose={!busy}
      data-slot="import-components"
    >
      <div className="flex items-center gap-3 pr-8">
        <FrameThumb frameId={source.previewFrameId} empty={null} />
        <ModalTitle className="min-w-0 flex-1 truncate pr-0">{source.name}</ModalTitle>
      </div>
      <div className="mt-4 flex items-center gap-3">
        <SearchField
          className="flex-1"
          value={query}
          placeholder={t('components.importSearchComponents', { count })}
          aria-label={t('components.importSearchComponents', { count })}
          onChange={(event) => setQuery(event.target.value)}
        />
        <Button
          variant="bare"
          size="sm"
          disabled={busy || !available.length}
          onClick={() => setPicked(new Set([...picked, ...available.map((entry) => entry.id)]))}
        >
          {community && query.trim() ? t('components.selectResults') : t('components.importSelectAll')}
        </Button>
      </div>
      {count === 0 && <p className="mt-4 text-body text-ink-soft">{t('components.importNoComponents')}</p>}
      <ul className="mt-4 grid grid-cols-1 gap-x-4 gap-y-5 sm:grid-cols-2 md:grid-cols-3">
        {shown.map((entry) => {
          const disabled = present(entry) || entry.dependencies === null
          const on = picked.has(entry.id) && !disabled
          const status = cardStatus(entry)
          return (
            <li key={entry.id} data-import-component={entry.name}>
              <label className={cn('flex flex-col gap-1.5', status ? 'cursor-default' : 'cursor-pointer')}>
                <span
                  className={cn(
                    'relative block rounded-row',
                    on && 'ring-2 ring-brand ring-offset-0',
                    disabled && 'opacity-45',
                  )}
                >
                  <ComponentThumb
                    title={t('components.previewTitle', { name: entry.name })}
                    sheetKey={`${source.version ?? 'canvas'}:${source.id}:${entry.id}:${entry.signature}`}
                    load={() =>
                      community ? api.communityPreview(source.id, entry.id) : api.componentPreview(source.id, entry.id)
                    }
                    height={176}
                  />
                  {!status && (
                    <span className="absolute top-1.5 left-1.5 flex">
                      <Checkbox
                        checked={on}
                        disabled={busy}
                        onChange={() => toggle(entry)}
                        aria-label={entry.name}
                        boxClassName="text-white peer-checked:border-brand peer-checked:bg-brand"
                      />
                    </span>
                  )}
                </span>
                <span className={cn('truncate text-body', disabled ? 'text-ink-faint' : 'text-ink')}>{entry.name}</span>
                {/* Reserve a line before selection so “Included” never moves the grid. */}
                {(community || status) && (
                  <span className="-mt-1 min-h-[1lh] break-words text-caption text-ink-faint">{status}</span>
                )}
              </label>
            </li>
          )
        })}
      </ul>
      <ModalActions className="items-center border-t border-line-soft pt-4">
        {chosen.length > 0 && (
          <span className="text-body text-ink-soft">
            {t('components.importSelected', { count: chosen.length })}
            {included.size > 0 && ` · ${t('components.includedCount', { count: included.size })}`}
          </span>
        )}
        {community &&
          (chosen.length ? (
            <Button variant="bare" size="sm" disabled={busy} onClick={() => setPicked(new Set())}>
              {t('canvas.clear')}
            </Button>
          ) : (
            <span className="text-body text-ink-soft">{t('components.editableCopies')}</span>
          ))}
        <ModalSpacer />
        <Button onClick={onBack} disabled={busy}>
          {community ? t('components.backToCommunity') : t('components.importBackToCanvases')}
        </Button>
        <Button variant="primary" disabled={!chosen.length || busy} onClick={() => void importPicked()}>
          {community
            ? busy
              ? t('community.copying')
              : total
                ? t('components.copyAction', { count: total })
                : t('common.copy')
            : busy
              ? t('components.importing')
              : chosen.length
                ? t('components.importAction', { count: chosen.length })
                : t('components.importNone')}
        </Button>
      </ModalActions>
    </Modal>
  )
}
